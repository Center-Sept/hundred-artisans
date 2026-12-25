import type { FastifyReply, FastifyRequest } from 'fastify'
import { authorize, dbLookups } from '../authz/policy.js'

/** Root path of the administrator API. */
export const ADMIN_PREFIX = '/api/admin'

/** True for the admin root itself and everything below it. */
export function isAdminRoute(route: string): boolean {
  return route === ADMIN_PREFIX || route.startsWith(`${ADMIN_PREFIX}/`)
}

/**
 * `/api/admin/**` 的守卫：通过统一 PDP（{@link authorize}）判断主体的全局
 * 角色。角色每次请求都按库里的 `roles.kind` 求值（不在会话里缓存），因此
 * 角色变更/回收在下一个请求立即生效。匿名 401，非管理员 403
 * `{ error: 'forbidden' }`。
 *
 * 同一请求内重复调用安全：已经发出的响应不会被覆盖。
 */
export async function requireAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (reply.sent) return

  const user = request.user
  if (user === null) {
    reply.code(401).send({ error: 'unauthorized' })
    return
  }

  const decision = authorize(
    dbLookups(request.server.db),
    { id: user.id, roleId: user.roleId },
    'manage',
    { type: 'global' },
  )

  if (!decision.allowed) {
    reply.code(403).send({ error: 'forbidden' })
  }
}
