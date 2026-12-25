import type { FastifyInstance, FastifyReply } from 'fastify'
import {
  API_KEY_SCOPES,
  isApiKeyScope,
  type ApiKeyScope,
} from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import type { ApiKeyStore } from '../openapi/store.js'
import type { WebhookPublisher } from '../webhooks/service.js'

export interface AdminApiKeyRouteDeps {
  store: ApiKeyStore
  audit: AuditLog
  now: () => Date
  /** 事件通知；测试或未启用 Webhook 时可省略。 */
  webhooks?: WebhookPublisher
}

const NAME_MAX = 50
const KEY_ID_PATTERN = /^[1-9]\d{0,9}$/

function controlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value)
}

function normalizeName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > NAME_MAX || controlChars(trimmed)) return null
  return trimmed
}

/** 去重并按目录顺序归一化，保证存储/展示顺序稳定。 */
function normalizeScopes(value: unknown): ApiKeyScope[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  const requested = new Set<unknown>(value)
  if (requested.size !== value.length) return null
  for (const item of requested) {
    if (!isApiKeyScope(item)) return null
  }
  return API_KEY_SCOPES.filter((scope) => requested.has(scope))
}

/** ISO-8601 且晚于当前时间；null/缺省 = 不过期。 */
function normalizeExpiry(value: unknown, now: Date): string | null | undefined {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const text = value.trim()
  const parsed = Date.parse(text)
  if (Number.isNaN(parsed) || parsed <= now.getTime()) return undefined
  return new Date(parsed).toISOString()
}

function readKeyId(value: string | undefined): number | null {
  if (value === undefined || !KEY_ID_PATTERN.test(value)) return null
  const id = Number(value)
  return Number.isSafeInteger(id) ? id : null
}

function sendInvalid(reply: FastifyReply, error: string): FastifyReply {
  return reply.code(400).send({ error })
}

/**
 * API Key 生命周期（仅全局管理员）。
 *
 * `/api/admin/**` 已由全局钩子强制管理员身份与双提交 CSRF；创建响应里的
 * 完整令牌只出现这一次，列表永远只返回前缀与元数据。撤销保留行以便审计。
 */
export function registerAdminApiKeyRoutes(
  app: FastifyInstance,
  deps: AdminApiKeyRouteDeps,
): void {
  const { store, audit, now, webhooks } = deps

  app.get('/api/admin/api-keys', async () => ({ keys: store.list() }))

  app.post('/api/admin/api-keys', async (request, reply) => {
    const body = request.body as
      | { name?: unknown; scopes?: unknown; expiresAt?: unknown }
      | undefined
    const name = normalizeName(body?.name)
    if (name === null) return sendInvalid(reply, 'invalid_name')
    const scopes = normalizeScopes(body?.scopes)
    if (scopes === null) return sendInvalid(reply, 'invalid_scopes')
    const expiresAt = normalizeExpiry(body?.expiresAt, now())
    if (expiresAt === undefined) return sendInvalid(reply, 'invalid_expires_at')

    const created = store.create({
      name,
      scopes,
      createdBy: request.user!.id,
      expiresAt,
      now: now(),
    })
    audit.record({
      kind: 'api_key.create',
      actorId: request.user!.id,
      detail: {
        keyId: created.key.id,
        prefix: created.key.prefix,
        scopes,
        expiresAt,
      },
      // 令牌与摘要都不进审计；after 只留可复核的元数据。
      after: { name, scopes, expiresAt },
    })
    // 事件只带前缀与元数据，完整令牌绝不进入 Webhook 载荷。
    webhooks?.publish({
      kind: 'api_key.created',
      actor: { id: request.user!.id, username: request.user!.username },
      data: {
        keyId: created.key.id,
        name: created.key.name,
        prefix: created.key.prefix,
        scopes,
        expiresAt,
      },
    })
    return reply.code(201).send(created)
  })

  app.post('/api/admin/api-keys/:keyId/revoke', async (request, reply) => {
    const keyId = readKeyId((request.params as { keyId?: string }).keyId)
    if (keyId === null) return reply.code(404).send({ error: 'not_found' })
    const key = store.revoke(keyId, request.user!.id, now())
    if (key === null) return reply.code(404).send({ error: 'not_found' })
    audit.record({
      kind: 'api_key.revoke',
      actorId: request.user!.id,
      detail: { keyId: key.id, prefix: key.prefix },
    })
    webhooks?.publish({
      kind: 'api_key.revoked',
      actor: { id: request.user!.id, username: request.user!.username },
      data: { keyId: key.id, name: key.name, prefix: key.prefix },
    })
    return { key }
  })
}
