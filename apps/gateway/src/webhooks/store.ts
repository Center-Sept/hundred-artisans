import type { Database } from 'better-sqlite3'
import {
  isWebhookEventKind,
  type WebhookDeliveryStatus,
  type WebhookDeliverySummary,
  type WebhookEventKind,
  type WebhookSubscription,
} from '@hundred-artisans/shared'
import type { SecretRecord } from '../secrets/crypto.js'

interface SubscriptionRow {
  id: number
  name: string
  url: string
  events_json: string
  project_id: number | null
  enabled: number
  created_by: number | null
  created_at: string
  updated_at: string
  disabled_reason: string | null
  created_by_username: string | null
  project_name: string | null
  last_delivery_at: string | null
  last_success_at: string | null
}

interface SecretRow extends SecretRecord {
  id: number
}

export interface WebhookSubscriptionInput {
  name: string
  url: string
  events: WebhookEventKind[]
  projectId: number | null
  createdBy: number
  nowIso: string
}

export interface WebhookSubscriptionPatch {
  name?: string
  url?: string
  events?: WebhookEventKind[]
  enabled?: boolean
}

export interface WebhookDeliveryRow {
  id: number
  subscription_id: number
  event_id: string
  event_kind: string
  payload_json: string
  status: WebhookDeliveryStatus
  attempts: number
  next_attempt_at: string
  locked_at: string | null
  response_status: number | null
  last_error: string | null
  created_at: string
  updated_at: string
  delivered_at: string | null
}

export interface WebhookDeliveryFinish {
  status: 'success' | 'dead' | 'pending'
  responseStatus: number | null
  lastError: string | null
  nextAttemptAt: string
  deliveredAt: string | null
  nowIso: string
}

function parseEvents(raw: string): WebhookEventKind[] {
  try {
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value)) return []
    return value.filter(isWebhookEventKind)
  } catch {
    return []
  }
}

function toSubscription(row: SubscriptionRow): WebhookSubscription {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    events: parseEvents(row.events_json),
    projectId: row.project_id,
    projectName: row.project_name,
    enabled: row.enabled === 1,
    createdBy: row.created_by,
    createdByUsername: row.created_by_username,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    disabledReason: row.disabled_reason,
    lastDeliveryAt: row.last_delivery_at,
    lastSuccessAt: row.last_success_at,
  }
}

function toDelivery(row: WebhookDeliveryRow): WebhookDeliverySummary {
  return {
    id: row.id,
    subscriptionId: row.subscription_id,
    eventId: row.event_id,
    eventKind: row.event_kind as WebhookEventKind,
    status: row.status,
    attempts: row.attempts,
    responseStatus: row.response_status,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    nextAttemptAt: row.next_attempt_at,
    deliveredAt: row.delivered_at,
  }
}

const SUBSCRIPTION_SELECT = `
  select s.*, u.username as created_by_username, p.name as project_name,
    (select max(d.created_at) from webhook_deliveries d where d.subscription_id = s.id) as last_delivery_at,
    (select max(d.delivered_at) from webhook_deliveries d
       where d.subscription_id = s.id and d.status = 'success') as last_success_at
  from webhook_subscriptions s
  left join users u on u.id = s.created_by
  left join projects p on p.id = s.project_id
`

/** Webhook 订阅与投递的持久化；加密/签名在 security.ts，编排在 service.ts。 */
export class WebhookStore {
  constructor(private readonly db: Database) {}

  list(): WebhookSubscription[] {
    const rows = this.db
      .prepare(`${SUBSCRIPTION_SELECT} order by s.id`)
      .all() as SubscriptionRow[]
    return rows.map(toSubscription)
  }

  get(id: number): WebhookSubscription | undefined {
    const row = this.db
      .prepare(`${SUBSCRIPTION_SELECT} where s.id = ?`)
      .get(id) as SubscriptionRow | undefined
    return row === undefined ? undefined : toSubscription(row)
  }

  getSecret(id: number): SecretRecord | undefined {
    const row = this.db
      .prepare(`
        select secret_nonce as nonce, secret_ciphertext as ciphertext, secret_tag as tag
        from webhook_subscriptions
        where id = ?
      `)
      .get(id) as SecretRow | undefined
    return row === undefined
      ? undefined
      : { nonce: row.nonce, ciphertext: row.ciphertext, tag: row.tag }
  }

  /**
   * 先插入占位密文拿到自增 id，再用该 id 作为 AAD 加密签名密钥并回写；
   * 整个过程在一个事务里，失败不会留下半个订阅。
   */
  create(
    input: WebhookSubscriptionInput,
    seal: (subscriptionId: number) => SecretRecord,
  ): WebhookSubscription {
    const insert = this.db.prepare(`
      insert into webhook_subscriptions
        (name, url, events_json, project_id, enabled, secret_nonce, secret_ciphertext,
         secret_tag, created_by, created_at, updated_at)
      values
        (@name, @url, @eventsJson, @projectId, 1, @empty, @empty, @empty, @createdBy,
         @nowIso, @nowIso)
    `)
    const updateSecret = this.db.prepare(`
      update webhook_subscriptions
      set secret_nonce = @nonce, secret_ciphertext = @ciphertext, secret_tag = @tag
      where id = @id
    `)
    const tx = this.db.transaction((): number => {
      const info = insert.run({
        name: input.name,
        url: input.url,
        eventsJson: JSON.stringify(input.events),
        projectId: input.projectId,
        createdBy: input.createdBy,
        nowIso: input.nowIso,
        empty: Buffer.alloc(0),
      })
      const id = Number(info.lastInsertRowid)
      const record = seal(id)
      updateSecret.run({
        id,
        nonce: record.nonce,
        ciphertext: record.ciphertext,
        tag: record.tag,
      })
      return id
    })
    const id = tx()
    return this.get(id)!
  }

  update(
    id: number,
    patch: WebhookSubscriptionPatch,
    nowIso: string,
  ): WebhookSubscription | undefined {
    const current = this.db
      .prepare('select name, url, events_json, enabled from webhook_subscriptions where id = ?')
      .get(id) as { name: string; url: string; events_json: string; enabled: number } | undefined
    if (current === undefined) return undefined
    const nextName = patch.name ?? current.name
    const nextUrl = patch.url ?? current.url
    const nextEvents = patch.events === undefined ? current.events_json : JSON.stringify(patch.events)
    const nextEnabled = patch.enabled === undefined ? current.enabled : patch.enabled ? 1 : 0
    this.db
      .prepare(`
        update webhook_subscriptions
        set name = ?, url = ?, events_json = ?, enabled = ?,
            updated_at = ?, disabled_reason = case when ? = 1 then null else disabled_reason end
        where id = ?
      `)
      .run(nextName, nextUrl, nextEvents, nextEnabled, nowIso, nextEnabled, id)
    return this.get(id)
  }

  disable(id: number, reason: string, nowIso: string): WebhookSubscription | undefined {
    this.db
      .prepare(`
        update webhook_subscriptions
        set enabled = 0, disabled_reason = ?, updated_at = ?
        where id = ?
      `)
      .run(reason, nowIso, id)
    return this.get(id)
  }

  rotateSecret(
    id: number,
    seal: (subscriptionId: number) => SecretRecord,
    nowIso: string,
  ): WebhookSubscription | undefined {
    if (this.get(id) === undefined) return undefined
    const record = seal(id)
    this.db
      .prepare(`
        update webhook_subscriptions
        set secret_nonce = ?, secret_ciphertext = ?, secret_tag = ?, updated_at = ?
        where id = ?
      `)
      .run(record.nonce, record.ciphertext, record.tag, nowIso, id)
    return this.get(id)
  }

  /** 返回命中的订阅 id；事件种类与项目过滤都在进程内做（订阅数量可控）。 */
  matchingIds(kind: WebhookEventKind, projectId: number | undefined): number[] {
    const rows = this.db
      .prepare('select id, events_json, project_id from webhook_subscriptions where enabled = 1')
      .all() as { id: number; events_json: string; project_id: number | null }[]
    return rows
      .filter((row) => {
        const events = parseEvents(row.events_json)
        if (!events.includes(kind)) return false
        if (row.project_id === null) return true
        return projectId !== undefined && row.project_id === projectId
      })
      .map((row) => row.id)
  }

  enqueue(
    subscriptionId: number,
    eventId: string,
    eventKind: WebhookEventKind,
    payloadJson: string,
    nowIso: string,
  ): number {
    const info = this.db
      .prepare(`
        insert into webhook_deliveries
          (subscription_id, event_id, event_kind, payload_json, status, attempts,
           next_attempt_at, created_at, updated_at)
        values (?, ?, ?, ?, 'pending', 0, ?, ?, ?)
        on conflict (subscription_id, event_id) do nothing
      `)
      .run(subscriptionId, eventId, eventKind, payloadJson, nowIso, nowIso, nowIso)
    if (info.changes === 1) return Number(info.lastInsertRowid)
    // 冲突（同一订阅的同一事件重复入队）：返回既有记录 id，保证调用方仍能认领它。
    const existing = this.db
      .prepare('select id from webhook_deliveries where subscription_id = ? and event_id = ?')
      .get(subscriptionId, eventId) as { id: number } | undefined
    return existing?.id ?? 0
  }

  listDeliveries(subscriptionId: number, limit: number): WebhookDeliverySummary[] {
    const rows = this.db
      .prepare(`
        select * from webhook_deliveries
        where subscription_id = ?
        order by id desc
        limit ?
      `)
      .all(subscriptionId, limit) as WebhookDeliveryRow[]
    return rows.map(toDelivery)
  }

  claimDue(nowIso: string, limit: number): WebhookDeliveryRow[] {
    const due = this.db
      .prepare(`
        select * from webhook_deliveries
        where status = 'pending' and next_attempt_at <= ?
        order by id
        limit ?
      `)
      .all(nowIso, limit) as WebhookDeliveryRow[]
    const mark = this.db.prepare(`
      update webhook_deliveries
      set status = 'delivering', locked_at = ?, updated_at = ?
      where id = ? and status = 'pending'
    `)
    const claimed: WebhookDeliveryRow[] = []
    for (const row of due) {
      const info = mark.run(nowIso, nowIso, row.id)
      if (info.changes === 1) claimed.push({ ...row, status: 'delivering', locked_at: nowIso })
    }
    return claimed
  }

  claimById(id: number, nowIso: string): WebhookDeliveryRow | undefined {
    const info = this.db
      .prepare(`
        update webhook_deliveries
        set status = 'delivering', locked_at = ?, updated_at = ?
        where id = ? and status = 'pending'
      `)
      .run(nowIso, nowIso, id)
    if (info.changes !== 1) return undefined
    return this.db
      .prepare('select * from webhook_deliveries where id = ?')
      .get(id) as WebhookDeliveryRow
  }

  /** 进程在投递中被杀掉时，过期锁重新入队；attempts 不重置。 */
  resetStale(olderThanIso: string, nowIso: string): number {
    const info = this.db
      .prepare(`
        update webhook_deliveries
        set status = 'pending', locked_at = null, updated_at = ?
        where status = 'delivering' and locked_at < ?
      `)
      .run(nowIso, olderThanIso)
    return info.changes
  }

  finish(id: number, finish: WebhookDeliveryFinish): void {
    this.db
      .prepare(`
        update webhook_deliveries
        set status = ?, attempts = attempts + 1, response_status = ?, last_error = ?,
            next_attempt_at = ?, delivered_at = ?, locked_at = null, updated_at = ?
        where id = ?
      `)
      .run(
        finish.status,
        finish.responseStatus,
        finish.lastError,
        finish.nextAttemptAt,
        finish.deliveredAt,
        finish.nowIso,
        id,
      )
  }
}
