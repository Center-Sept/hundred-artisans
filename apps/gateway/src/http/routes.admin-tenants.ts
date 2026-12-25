import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Database } from 'better-sqlite3'
import type { TenantService } from '../runtime/tenant-service.js'
import type { ConcurrencyGate } from '../limits/gate.js'
import { withGate } from '../limits/http.js'

export interface AdminTenantRouteDeps {
  db: Database
  /**
   * Absent when tenant containers are not configured for this deployment; the
   * endpoints then answer 503 `tenants_unavailable` instead of a misleading 404.
   */
  tenants?: TenantService
  /** 容器重启/停止是重活：闸门满员时返回 503 + Retry-After。 */
  containerGate?: ConcurrencyGate
}

interface TenantUserRow {
  id: number
  username: string
}

/** Reads only an error's `code`; messages may carry runtime internals and never leak. */
function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

function paramUserId(request: FastifyRequest): number {
  const params = request.params as { userId?: unknown } | undefined
  return Number(params?.userId)
}

/** Unknown and malformed ids both read as "no such user" (404 not_found). */
function loadUser(db: Database, userId: number): TenantUserRow | undefined {
  if (!Number.isInteger(userId) || userId <= 0) return undefined
  return db.prepare('select id, username from users where id = ?').get(userId) as
    | TenantUserRow
    | undefined
}

/** Unexpected internal failure: a stable code, never Fastify's default message body. */
function replyInternalError(reply: FastifyReply): FastifyReply {
  return reply.code(500).send({ error: 'internal_error' })
}

/**
 * Maps a failed runtime operation to a stable code. The runtime's own message is
 * never echoed: only `code` is passed through, when the driver set one.
 */
function replyOperationFailed(reply: FastifyReply, error: unknown): FastifyReply {
  const code = errorCode(error)
  if (code === undefined) {
    return reply.code(502).send({ error: 'tenant_operation_failed' })
  }
  return reply.code(502).send({ error: 'tenant_operation_failed', code })
}

/**
 * Registers the administrator tenant status/lifecycle endpoints under /api/admin.
 *
 * The global preHandler already enforces the admin guard and CSRF for writes.
 * `restartForUser` / `stopForUser` write the `tenant.restart` / `tenant.stop`
 * audit events themselves (with the actorId passed here), so this route must not
 * record them again.
 */
export function registerAdminTenantRoutes(
  app: FastifyInstance,
  deps: AdminTenantRouteDeps,
): void {
  const { db, tenants } = deps

  app.get('/api/admin/tenants', async (_request, reply) => {
    if (tenants === undefined) {
      return reply.code(503).send({ error: 'tenants_unavailable' })
    }

    try {
      const rows = db.prepare('select id, username from users order by id').all() as TenantUserRow[]

      // State and lastActiveAt only: no container id, no IP, no other runtime detail.
      return {
        tenants: rows.map((row) => {
          const status = tenants.statusFor(row.id)
          return {
            userId: row.id,
            username: row.username,
            state: status.state,
            lastActiveAt: status.lastActiveAt,
          }
        }),
      }
    } catch {
      return replyInternalError(reply)
    }
  })

  app.post(
    '/api/admin/tenants/:userId/restart',
    withGate(deps.containerGate, 5, async (request, reply) => {
      if (tenants === undefined) {
        return reply.code(503).send({ error: 'tenants_unavailable' })
      }

      let user: TenantUserRow | undefined
      try {
        user = loadUser(db, paramUserId(request))
      } catch {
        return replyInternalError(reply)
      }
      if (user === undefined) {
        return reply.code(404).send({ error: 'not_found' })
      }

      try {
        await tenants.restartForUser(user, request.user?.id ?? null)
      } catch (error) {
        return replyOperationFailed(reply, error)
      }

      try {
        return { state: tenants.statusFor(user.id).state }
      } catch {
        return replyInternalError(reply)
      }
    }),
  )

  app.post(
    '/api/admin/tenants/:userId/stop',
    withGate(deps.containerGate, 5, async (request, reply) => {
      if (tenants === undefined) {
        return reply.code(503).send({ error: 'tenants_unavailable' })
      }

      let user: TenantUserRow | undefined
      try {
        user = loadUser(db, paramUserId(request))
      } catch {
        return replyInternalError(reply)
      }
      if (user === undefined) {
        return reply.code(404).send({ error: 'not_found' })
      }

      try {
        await tenants.stopForUser(user.id, user.username, {
          reason: 'manual',
          actorId: request.user?.id ?? null,
        })
      } catch (error) {
        return replyOperationFailed(reply, error)
      }

      try {
        return { state: tenants.statusFor(user.id).state }
      } catch {
        return replyInternalError(reply)
      }
    }),
  )
}
