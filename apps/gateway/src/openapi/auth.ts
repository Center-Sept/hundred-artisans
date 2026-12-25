import type { FastifyReply, FastifyRequest } from 'fastify'
import type { ApiKeyScope } from '@hundred-artisans/shared'
import type { SlidingWindowLimiter } from '../limits/window.js'
import type { ApiKeyPrincipal, ApiKeyStore } from './store.js'

declare module 'fastify' {
  interface FastifyRequest {
    /** 由 `/api/open/v1/**` 的 Bearer 鉴权挂载；其余路由为 undefined。 */
    apiKey?: ApiKeyPrincipal | null
  }
}

export interface OpenApiAuthDeps {
  store: ApiKeyStore
  limiter: SlidingWindowLimiter
  now: () => Date
}

/** 从 `Authorization: Bearer <token>` 取出令牌；其它形式一律视为匿名。 */
export function bearerToken(header: string | undefined): string | null {
  if (typeof header !== 'string') return null
  const match = /^Bearer[ \t]+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

/**
 * Open API 的唯一身份来源是 Bearer key；会话 Cookie 在这里完全无效。
 * 鉴权成功时把 key 所有者写成 `request.user`（与既有项目/审计代码共用），
 * 并把 key 元数据挂到 `request.apiKey` 供 scope 守卫使用。
 *
 * 顺序：解析令牌 → 查库校验（撤销/过期/所有者停用）→ 每 key 限流 →
 * 挂载身份。失败已发送响应并返回 false。
 */
export function authenticateOpenApi(
  deps: OpenApiAuthDeps,
  request: FastifyRequest,
  reply: FastifyReply,
): boolean {
  const token = bearerToken(request.headers.authorization)
  if (token === null) {
    void reply.header('www-authenticate', 'Bearer')
    reply.code(401).send({ error: 'unauthorized' })
    return false
  }
  const principal = deps.store.authenticate(token, deps.now())
  if (principal === null) {
    void reply.header('www-authenticate', 'Bearer error="invalid_token"')
    reply.code(401).send({ error: 'unauthorized' })
    return false
  }

  const decision = deps.limiter.hit(`key:${principal.id}`)
  if (!decision.allowed) {
    reply
      .header('retry-after', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))))
      .code(429)
      .send({ error: 'rate_limited' })
    return false
  }

  request.apiKey = principal
  request.user = {
    id: principal.userId,
    username: principal.username,
    displayName: principal.displayName,
    roleId: principal.roleId,
    mustChangePassword: false,
    sessionId: '',
    mfaPending: false,
  }
  return true
}

/** 路由级 scope 守卫：全局钩子完成 Bearer 鉴权后运行。 */
export function requireApiScope(scope: ApiKeyScope) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const key = request.apiKey
    if (key === undefined || key === null) {
      reply.code(401).send({ error: 'unauthorized' })
      return
    }
    if (!key.scopes.includes(scope)) {
      reply.code(403).send({ error: 'insufficient_scope', required: scope })
    }
  }
}
