import type { FastifyInstance, FastifyReply } from 'fastify'
import {
  isWebhookEventKind,
  WEBHOOK_EVENT_KINDS,
  type WebhookEventKind,
} from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import type { ProjectStore } from '../projects/store.js'
import { SecretsKeyMissingError } from '../secrets/store.js'
import type { WebhookService } from '../webhooks/service.js'

export interface AdminWebhookRouteDeps {
  webhooks: WebhookService
  projects: ProjectStore
  audit: AuditLog
}

const NAME_MAX = 50
const WEBHOOK_ID_PATTERN = /^[1-9]\d{0,9}$/
/** 测试事件只能手动触发，不能作为订阅条件。 */
const SUBSCRIBABLE_EVENTS = WEBHOOK_EVENT_KINDS.filter((kind) => kind !== 'webhook.test')

function controlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value)
}

function normalizeName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > NAME_MAX || controlChars(trimmed)) return null
  return trimmed
}

function normalizeEvents(value: unknown): WebhookEventKind[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  const requested = new Set<unknown>(value)
  if (requested.size !== value.length) return null
  for (const item of requested) {
    if (!isWebhookEventKind(item) || item === 'webhook.test') return null
  }
  return SUBSCRIBABLE_EVENTS.filter((kind) => requested.has(kind))
}

function readWebhookId(value: string | undefined): number | null {
  if (value === undefined || !WEBHOOK_ID_PATTERN.test(value)) return null
  const id = Number(value)
  return Number.isSafeInteger(id) ? id : null
}

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host
  } catch {
    return 'invalid'
  }
}

function sendInvalid(reply: FastifyReply, error: string): FastifyReply {
  return reply.code(400).send({ error })
}

function sendKeyMissing(reply: FastifyReply): FastifyReply {
  return reply.code(503).send({ error: 'secrets_key_missing' })
}

/**
 * Webhook 订阅管理（仅全局管理员）。
 *
 * `/api/admin/**` 已由全局钩子强制管理员身份与双提交 CSRF。签名密钥只在
 * 创建与轮换响应里出现一次；列表、详情、审计与投递记录都不含密钥。
 */
export function registerAdminWebhookRoutes(
  app: FastifyInstance,
  deps: AdminWebhookRouteDeps,
): void {
  const { webhooks, projects, audit } = deps

  app.get('/api/admin/webhooks', async () => ({ webhooks: webhooks.list() }))

  app.get('/api/admin/webhooks/:webhookId/deliveries', async (request, reply) => {
    const id = readWebhookId((request.params as { webhookId?: string }).webhookId)
    if (id === null) return reply.code(404).send({ error: 'not_found' })
    if (webhooks.get(id) === undefined) return reply.code(404).send({ error: 'not_found' })
    return { deliveries: webhooks.listDeliveries(id) }
  })

  app.post('/api/admin/webhooks', async (request, reply) => {
    const body = request.body as
      | { name?: unknown; url?: unknown; events?: unknown; projectId?: unknown }
      | undefined
    const name = normalizeName(body?.name)
    if (name === null) return sendInvalid(reply, 'invalid_name')
    const events = normalizeEvents(body?.events)
    if (events === null) return sendInvalid(reply, 'invalid_events')
    if (typeof body?.url !== 'string') return sendInvalid(reply, 'invalid_url')
    const urlCheck = webhooks.checkUrl(body.url)
    if (!urlCheck.ok) return sendInvalid(reply, urlCheck.reason)

    let projectId: number | null = null
    if (body?.projectId !== undefined && body.projectId !== null) {
      if (
        typeof body.projectId !== 'number' ||
        !Number.isSafeInteger(body.projectId) ||
        body.projectId <= 0 ||
        projects.getProject(body.projectId) === undefined
      ) {
        return sendInvalid(reply, 'invalid_project')
      }
      projectId = body.projectId
    }

    try {
      const created = webhooks.create({
        name,
        url: urlCheck.url.toString(),
        events,
        projectId,
        createdBy: request.user!.id,
      })
      audit.record({
        kind: 'webhook.create',
        actorId: request.user!.id,
        target: name,
        detail: {
          webhookId: created.subscription.id,
          projectId,
          events,
          urlHost: hostOf(created.subscription.url),
        },
      })
      return reply.code(201).send(created)
    } catch (error) {
      if (error instanceof SecretsKeyMissingError) return sendKeyMissing(reply)
      throw error
    }
  })

  app.patch('/api/admin/webhooks/:webhookId', async (request, reply) => {
    const id = readWebhookId((request.params as { webhookId?: string }).webhookId)
    if (id === null) return reply.code(404).send({ error: 'not_found' })
    if (webhooks.get(id) === undefined) return reply.code(404).send({ error: 'not_found' })

    const body = request.body as
      | { name?: unknown; url?: unknown; events?: unknown; enabled?: unknown }
      | undefined
    const patch: { name?: string; url?: string; events?: WebhookEventKind[]; enabled?: boolean } = {}
    if (body?.name !== undefined) {
      const name = normalizeName(body.name)
      if (name === null) return sendInvalid(reply, 'invalid_name')
      patch.name = name
    }
    if (body?.url !== undefined) {
      if (typeof body.url !== 'string') return sendInvalid(reply, 'invalid_url')
      const urlCheck = webhooks.checkUrl(body.url)
      if (!urlCheck.ok) return sendInvalid(reply, urlCheck.reason)
      patch.url = urlCheck.url.toString()
    }
    if (body?.events !== undefined) {
      const events = normalizeEvents(body.events)
      if (events === null) return sendInvalid(reply, 'invalid_events')
      patch.events = events
    }
    if (body?.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') return sendInvalid(reply, 'invalid_request')
      patch.enabled = body.enabled
    }
    if (Object.keys(patch).length === 0) return sendInvalid(reply, 'invalid_request')

    const updated = webhooks.update(id, patch)
    if (updated === undefined) return reply.code(404).send({ error: 'not_found' })
    audit.record({
      kind: 'webhook.update',
      actorId: request.user!.id,
      target: updated.name,
      detail: {
        webhookId: id,
        changed: Object.keys(patch),
        enabled: updated.enabled,
        ...(patch.url === undefined ? {} : { urlHost: hostOf(patch.url) }),
      },
    })
    return { webhook: updated }
  })

  app.post('/api/admin/webhooks/:webhookId/disable', async (request, reply) => {
    const id = readWebhookId((request.params as { webhookId?: string }).webhookId)
    if (id === null) return reply.code(404).send({ error: 'not_found' })
    const body = request.body as { reason?: unknown } | undefined
    const reason =
      typeof body?.reason === 'string' ? body.reason.trim().slice(0, 200) : 'manual'
    const disabled = webhooks.disable(id, reason === '' ? 'manual' : reason)
    if (disabled === undefined) return reply.code(404).send({ error: 'not_found' })
    audit.record({
      kind: 'webhook.disable',
      actorId: request.user!.id,
      target: disabled.name,
      detail: { webhookId: id, reason: disabled.disabledReason },
    })
    return { webhook: disabled }
  })

  app.post('/api/admin/webhooks/:webhookId/rotate-secret', async (request, reply) => {
    const id = readWebhookId((request.params as { webhookId?: string }).webhookId)
    if (id === null) return reply.code(404).send({ error: 'not_found' })
    try {
      const rotated = webhooks.rotateSecret(id)
      if (rotated === undefined) return reply.code(404).send({ error: 'not_found' })
      audit.record({
        kind: 'webhook.secret.rotate',
        actorId: request.user!.id,
        target: rotated.subscription.name,
        detail: { webhookId: id },
      })
      return rotated
    } catch (error) {
      if (error instanceof SecretsKeyMissingError) return sendKeyMissing(reply)
      throw error
    }
  })

  app.post('/api/admin/webhooks/:webhookId/test', async (request, reply) => {
    const id = readWebhookId((request.params as { webhookId?: string }).webhookId)
    if (id === null) return reply.code(404).send({ error: 'not_found' })
    const result = await webhooks.sendTest(id)
    if (result === undefined) return reply.code(404).send({ error: 'not_found' })
    audit.record({
      kind: 'webhook.test',
      actorId: request.user!.id,
      detail: {
        webhookId: id,
        deliveryId: result.deliveryId,
        ok: result.ok,
        ...(result.status === undefined ? {} : { responseStatus: result.status }),
        ...(result.error === undefined ? {} : { error: result.error }),
      },
    })
    return { result }
  })
}
