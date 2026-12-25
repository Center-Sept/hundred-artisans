import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { AuditLog } from '../audit.js'

export interface MeAuditRouteDeps {
  audit: AuditLog
}

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

function queryInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined
}

/**
 * 个人审计自助视图：`GET /api/me/audit`。
 *
 * 默认是 PDP 数据范围 `self`（`actor_id = 当前用户`）；带 `?scope=org` 时
 * 按组织负责人范围返回「本人 + 所管理单元子树成员」的事件。两种模式都返回
 * 与全局审计列表一致的结构（详情已脱敏），且没有任何全量入口。
 */
export function registerMeAuditRoutes(app: FastifyInstance, deps: MeAuditRouteDeps): void {
  app.get('/api/me/audit', async (request: FastifyRequest, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })

    const query = request.query as {
      limit?: unknown
      offset?: unknown
      scope?: unknown
    } | undefined
    const limit = Math.min(Math.max(queryInteger(query?.limit) ?? DEFAULT_LIMIT, 1), MAX_LIMIT)
    const offset = Math.max(queryInteger(query?.offset) ?? 0, 0)
    const scope = query?.scope === 'org' ? 'org' : 'self'

    return deps.audit.listPage(limit, offset, {
      scope: { scope, subjectId: user.id },
    })
  })
}
