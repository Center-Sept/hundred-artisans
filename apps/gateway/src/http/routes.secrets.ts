import type { FastifyInstance, FastifyReply } from 'fastify'
import type { AuditLog } from '../audit.js'
import { SECRET_KINDS, type SecretKind } from '../secrets/crypto.js'
import {
  InvalidSecretValueError,
  ManagedBlockError,
  validateSecretValue,
} from '../secrets/managed-files.js'
import { SecretsKeyMissingError, type SecretsStore } from '../secrets/store.js'
import { assertWriteCsrf } from './csrf.js'

/** 单条凭据上限：SSH 私钥与部署环境变量文件较大，其余（token/授权码）较小。 */
const LARGE_KINDS = new Set<SecretKind>(['gitlab-ssh-key', 'deploy-env'])
const LARGE_LIMIT_BYTES = 32 * 1024
const DEFAULT_LIMIT_BYTES = 4 * 1024

export interface SecretRouteDeps {
  store: SecretsStore
  /**
   * 构造时读取的主密钥；null 表示未配置，接口 fail closed 返回 503。
   * SecretsStore 每次调用会重新读取环境变量决定是否加密，两条路径都以
   * 「拿不到合法主密钥就拒绝」为准，不会退化成明文存储。
   */
  key: Buffer | null
  /** 写库成功后把凭据热写入用户卷；实现由 Task 6 接入。 */
  applyToTenant: (userId: number) => Promise<void>
  audit: AuditLog
}

function asSecretKind(value: string): SecretKind | null {
  return (SECRET_KINDS as readonly string[]).includes(value) ? (value as SecretKind) : null
}

function limitFor(kind: SecretKind): number {
  return LARGE_KINDS.has(kind) ? LARGE_LIMIT_BYTES : DEFAULT_LIMIT_BYTES
}

function keyMissing(reply: FastifyReply): FastifyReply {
  return reply.code(503).send({ error: 'secrets_unavailable' })
}

/**
 * Registers the per-user secrets self-service API:
 *   GET    /api/me/secrets          metadata only, never values
 *   PUT    /api/me/secrets/:kind    write + hot-apply to the user's volume
 *   DELETE /api/me/secrets/:kind    remove + hot-apply
 *
 * Values never appear in responses, logs or audit records: only `{ kind }` is
 * audited. Responses are `cache-control: no-store` via the app-wide onSend hook.
 */
export function registerSecretRoutes(app: FastifyInstance, deps: SecretRouteDeps): void {
  const { store, key, applyToTenant, audit } = deps

  app.get('/api/me/secrets', async (request, reply) => {
    if (key === null) return keyMissing(reply)
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })

    const stored = new Map(store.list(user.id).map((meta) => [meta.kind, meta.updatedAt]))
    return {
      secrets: SECRET_KINDS.map((kind) => ({
        kind,
        configured: stored.has(kind),
        updatedAt: stored.get(kind) ?? null,
      })),
    }
  })

  app.put('/api/me/secrets/:kind', async (request, reply) => {
    if (!assertWriteCsrf(request, reply)) return
    if (key === null) return keyMissing(reply)
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })

    const kind = asSecretKind((request.params as { kind?: string }).kind ?? '')
    if (kind === null) return reply.code(400).send({ error: 'invalid_kind' })

    const body = request.body as { value?: unknown } | undefined
    if (typeof body?.value !== 'string') {
      return reply.code(400).send({ error: 'invalid_value' })
    }
    // 先校验再落库：非法值（如含内部空白的 PAT）不能持久化，否则之后每次 apply
    // 都会失败，并把所有其它凭据的热应用一起挡住。
    try {
      validateSecretValue(kind, body.value)
    } catch (error) {
      if (error instanceof InvalidSecretValueError) {
        return reply.code(400).send({ error: 'invalid_value' })
      }
      throw error
    }
    if (Buffer.byteLength(body.value, 'utf8') > limitFor(kind)) {
      return reply.code(413).send({ error: 'payload_too_large' })
    }

    try {
      store.set(user.id, kind, body.value)
    } catch (error) {
      if (error instanceof SecretsKeyMissingError) return keyMissing(reply)
      throw error
    }

    try {
      await applyToTenant(user.id)
    } catch (error) {
      // .gitconfig/.ssh/config 托管标记损坏按设计 §6.3 返回 409，需要用户先修复。
      if (error instanceof ManagedBlockError) {
        return reply.code(409).send({ error: 'corrupt_managed_block' })
      }
      // 库内密文保留，客户端可重试；不打印错误详情，避免凭据经异常信息泄漏。
      return reply.code(502).send({ error: 'apply_failed' })
    }

    // 只有确实写入用户卷后才记账；apply 失败不留下成功审计。
    audit.record({ kind: 'secret.set', actorId: user.id, detail: { kind } })
    return reply.code(204).send()
  })

  app.delete('/api/me/secrets/:kind', async (request, reply) => {
    if (!assertWriteCsrf(request, reply)) return
    if (key === null) return keyMissing(reply)
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })

    const kind = asSecretKind((request.params as { kind?: string }).kind ?? '')
    if (kind === null) return reply.code(400).send({ error: 'invalid_kind' })

    // 先取快照再删：apply 失败时把同一行原样写回，库与用户卷不会长期不一致。
    const snapshot = store.getRecord(user.id, kind)
    if (snapshot === undefined) return reply.code(204).send()

    store.delete(user.id, kind)
    try {
      await applyToTenant(user.id)
    } catch (error) {
      store.restoreRecord(user.id, kind, snapshot)
      if (error instanceof ManagedBlockError) {
        return reply.code(409).send({ error: 'corrupt_managed_block' })
      }
      return reply.code(502).send({ error: 'apply_failed' })
    }

    // 只有确实从用户卷移除后才记账；apply 失败不留下删除审计。
    audit.record({ kind: 'secret.delete', actorId: user.id, detail: { kind } })
    return reply.code(204).send()
  })
}
