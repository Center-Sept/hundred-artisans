import { randomUUID } from 'node:crypto'
import type { Database } from 'better-sqlite3'
import {
  maskDeep,
  type WebhookDeliverySummary,
  type WebhookEventKind,
  type WebhookSubscription,
  type WebhookSubscriptionCreated,
} from '@hundred-artisans/shared'
import { SecretsKeyMissingError } from '../secrets/store.js'
import { postWebhook, type WebhookPostResult } from './client.js'
import {
  checkWebhookUrl,
  decryptWebhookSecret,
  encryptWebhookSecret,
  generateWebhookSecret,
  signWebhookPayload,
  type WebhookUrlPolicy,
} from './security.js'
import {
  WebhookStore,
  type WebhookDeliveryRow,
  type WebhookSubscriptionInput,
  type WebhookSubscriptionPatch,
} from './store.js'

export interface WebhookEventInput {
  kind: WebhookEventKind
  projectId?: number
  actor?: { id: number; username: string }
  data?: Record<string, unknown>
}

/** 业务路由只依赖这一个小接口，便于测试注入空实现。 */
export interface WebhookPublisher {
  publish(event: WebhookEventInput): void
}

export interface WebhookServiceOptions {
  db: Database
  now: () => Date
  secretsKey: Buffer | null
  policy: WebhookUrlPolicy
  timeoutMs?: number
  maxAttempts?: number
  batchSize?: number
  /** 测试注入点：默认走真实 HTTP 客户端。 */
  deliver?: (input: Parameters<typeof postWebhook>[0]) => Promise<WebhookPostResult>
}

const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_MAX_ATTEMPTS = 8
const DEFAULT_BATCH_SIZE = 20
/** 第 1..7 次失败后的等待；第 8 次失败进入 dead（DLQ）。 */
const DEFAULT_BACKOFF_MS = [
  30_000, 120_000, 600_000, 1_800_000, 7_200_000, 21_600_000, 86_400_000,
]
const MAX_PAYLOAD_BYTES = 16 * 1024
const DELIVERY_LIST_LIMIT = 50

interface Envelope {
  id: string
  kind: WebhookEventKind
  occurredAt: string
  projectId?: number
  actor?: { id: number; username: string }
  data: Record<string, unknown>
}

export interface WebhookTestResult {
  ok: boolean
  deliveryId: number
  status?: number
  error?: string
}

/**
 * Webhook 编排：业务动作调用 `publish()` 入队，网关后台定时器调用 `tick()`
 * 投递。`publish` 永不抛错——通知失败不能回滚业务动作。
 */
export class WebhookService {
  private readonly store: WebhookStore
  private readonly now: () => Date
  private readonly secretsKey: Buffer | null
  private readonly policy: WebhookUrlPolicy
  private readonly timeoutMs: number
  private readonly maxAttempts: number
  private readonly batchSize: number
  private readonly backoffMs: number[]
  private readonly deliver: NonNullable<WebhookServiceOptions['deliver']>

  constructor(options: WebhookServiceOptions) {
    this.store = new WebhookStore(options.db)
    this.now = options.now
    this.secretsKey = options.secretsKey
    this.policy = options.policy
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE
    this.backoffMs = DEFAULT_BACKOFF_MS
    this.deliver = options.deliver ?? postWebhook
  }

  list(): WebhookSubscription[] {
    return this.store.list()
  }

  /** 路由层创建/更新前的 URL 语法检查（DNS 解析留到每次投递）。 */
  checkUrl(raw: string) {
    return checkWebhookUrl(raw, this.policy)
  }

  get(id: number): WebhookSubscription | undefined {
    return this.store.get(id)
  }

  listDeliveries(subscriptionId: number): WebhookDeliverySummary[] {
    return this.store.listDeliveries(subscriptionId, DELIVERY_LIST_LIMIT)
  }

  create(input: {
    name: string
    url: string
    events: WebhookEventKind[]
    projectId: number | null
    createdBy: number
  }): WebhookSubscriptionCreated {
    const key = this.requireKey()
    const secret = generateWebhookSecret()
    const nowIso = this.now().toISOString()
    const payload: WebhookSubscriptionInput = { ...input, nowIso }
    const subscription = this.store.create(payload, (id) =>
      encryptWebhookSecret(key, id, secret),
    )
    return { subscription, secret }
  }

  update(id: number, patch: WebhookSubscriptionPatch): WebhookSubscription | undefined {
    return this.store.update(id, patch, this.now().toISOString())
  }

  disable(id: number, reason: string): WebhookSubscription | undefined {
    return this.store.disable(id, reason, this.now().toISOString())
  }

  rotateSecret(id: number): WebhookSubscriptionCreated | undefined {
    const key = this.requireKey()
    const secret = generateWebhookSecret()
    const subscription = this.store.rotateSecret(
      id,
      (subscriptionId) => encryptWebhookSecret(key, subscriptionId, secret),
      this.now().toISOString(),
    )
    return subscription === undefined ? undefined : { subscription, secret }
  }

  /** 业务侧调用；任何失败只告警固定错误码，不影响主流程。 */
  publish(event: WebhookEventInput): void {
    try {
      const ids = this.store.matchingIds(event.kind, event.projectId)
      if (ids.length === 0) return
      const envelope = this.envelope(event)
      const payload = JSON.stringify(envelope)
      if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) {
        console.warn('[webhook] event payload too large, dropped (webhook_payload_too_large)')
        return
      }
      const nowIso = this.now().toISOString()
      for (const id of ids) {
        this.store.enqueue(id, envelope.id, envelope.kind, payload, nowIso)
      }
    } catch {
      console.warn('[webhook] enqueue failed (webhook_enqueue_error)')
    }
  }

  /** 同步测试投递：入队后立即尝试一次，返回结果供管理台展示。 */
  async sendTest(id: number): Promise<WebhookTestResult | undefined> {
    const subscription = this.store.get(id)
    if (subscription === undefined) return undefined
    const envelope = this.envelope({
      kind: 'webhook.test',
      ...(subscription.projectId === null ? {} : { projectId: subscription.projectId }),
      data: { subscriptionId: id, message: 'hundred-artisans webhook test' },
    })
    const payload = JSON.stringify(envelope)
    const nowIso = this.now().toISOString()
    const inserted = this.store.enqueue(id, envelope.id, envelope.kind, payload, nowIso)
    const row = this.store.claimById(inserted, nowIso)
    if (row === undefined) {
      return { ok: false, deliveryId: inserted, error: 'delivery_not_found' }
    }
    const result = await this.attempt(row)
    return { ...result, deliveryId: row.id }
  }

  /** 投递一批到期任务；返回本轮处理数（供日志/测试）。 */
  async tick(): Promise<number> {
    const now = this.now()
    this.store.resetStale(
      new Date(now.getTime() - this.timeoutMs * 2 - 30_000).toISOString(),
      now.toISOString(),
    )
    const due = this.store.claimDue(now.toISOString(), this.batchSize)
    for (const row of due) {
      try {
        await this.attempt(row)
      } catch {
        console.warn('[webhook] delivery bookkeeping failed (webhook_delivery_error)')
      }
    }
    return due.length
  }

  private envelope(event: WebhookEventInput): Envelope {
    const data =
      event.data === undefined
        ? {}
        : (maskDeep(event.data) as Record<string, unknown>)
    return {
      id: randomUUID(),
      kind: event.kind,
      occurredAt: this.now().toISOString(),
      ...(event.projectId === undefined ? {} : { projectId: event.projectId }),
      ...(event.actor === undefined ? {} : { actor: event.actor }),
      data,
    }
  }

  private requireKey(): Buffer {
    if (this.secretsKey === null) throw new SecretsKeyMissingError()
    return this.secretsKey
  }

  /** 投递一条已认领的记录，并写回结果/重试计划。 */
  private async attempt(row: WebhookDeliveryRow): Promise<WebhookPostResult> {
    const subscription = this.store.get(row.subscription_id)
    let result: WebhookPostResult | undefined
    if (subscription === undefined) {
      result = { ok: false, error: 'subscription_missing' }
    } else if (this.secretsKey === null) {
      result = { ok: false, error: 'secrets_key_missing' }
    } else {
      const record = this.store.getSecret(row.subscription_id)
      if (record === undefined) {
        result = { ok: false, error: 'secret_missing' }
      } else {
        let secret: string
        try {
          secret = decryptWebhookSecret(this.secretsKey, row.subscription_id, record)
        } catch {
          secret = ''
          result = { ok: false, error: 'secret_unreadable' }
        }
        if (result === undefined) {
          const checked = checkWebhookUrl(subscription.url, this.policy)
          if (!checked.ok) {
            result = { ok: false, error: checked.reason }
          } else {
            const timestamp = Math.floor(this.now().getTime() / 1000)
            result = await this.deliver({
              url: checked.url,
              body: row.payload_json,
              headers: {
                'content-type': 'application/json',
                'user-agent': 'hundred-artisans-webhook/1',
                'x-hundred-artisans-event': row.event_kind,
                'x-hundred-artisans-delivery': String(row.id),
                'x-hundred-artisans-signature': signWebhookPayload(secret, timestamp, row.payload_json),
              },
              policy: this.policy,
              timeoutMs: this.timeoutMs,
            })
          }
        }
      }
    }

    const finishedAt = this.now()
    const nowIso = finishedAt.toISOString()
    const attempts = row.attempts + 1
    if (result.ok) {
      this.store.finish(row.id, {
        status: 'success',
        responseStatus: result.status ?? null,
        lastError: null,
        nextAttemptAt: nowIso,
        deliveredAt: nowIso,
        nowIso,
      })
    } else if (attempts >= this.maxAttempts) {
      this.store.finish(row.id, {
        status: 'dead',
        responseStatus: result.status ?? null,
        lastError: result.error ?? 'unknown_error',
        nextAttemptAt: nowIso,
        deliveredAt: null,
        nowIso,
      })
    } else {
      const delay = this.backoffMs[Math.min(attempts - 1, this.backoffMs.length - 1)]
      this.store.finish(row.id, {
        status: 'pending',
        responseStatus: result.status ?? null,
        lastError: result.error ?? 'unknown_error',
        nextAttemptAt: new Date(finishedAt.getTime() + delay).toISOString(),
        deliveredAt: null,
        nowIso,
      })
    }
    return result
  }
}
