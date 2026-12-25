import type { FastifyInstance } from 'fastify'
import type { ProjectStore } from '../projects/store.js'
import type { ReadinessService } from '../projects/readiness.js'
import { csrfPreHandler } from './csrf.js'
import { readProjectId, requireProjectAccess, requireProjectOwnerOrAdmin } from './project-auth.js'
import type { ConcurrencyGate } from '../limits/gate.js'
import { withGate } from '../limits/http.js'

export interface ProjectReadinessRouteDeps {
  store: ProjectStore
  readiness: ReadinessService
  /** 供给检查会批量 inspect 容器：闸门满员时返回 503 + Retry-After。 */
  checkGate?: ConcurrencyGate
}

/**
 * 能力就绪：概览对所有成员开放且不访问 Docker；显式供给检查只给
 * owner/admin，只读容器标签，不重建、不写状态。
 */
export function registerProjectReadinessRoutes(
  app: FastifyInstance,
  deps: ProjectReadinessRouteDeps,
): void {
  const { store, readiness } = deps

  app.get('/api/projects/:projectId/capability-readiness', async (request, reply) => {
    const projectId = readProjectId(request, reply)
    if (projectId === null) return
    const access = requireProjectAccess(store, request, reply, projectId)
    if (access === null) return
    return { readiness: readiness.overview(projectId) }
  })

  app.post(
    '/api/projects/:projectId/capability-readiness/check',
    { preHandler: csrfPreHandler },
    withGate(deps.checkGate, 3, async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      const access = requireProjectOwnerOrAdmin(store, request, reply, projectId)
      if (access === null) return
      return { check: await readiness.checkSupplies(projectId) }
    }),
  )
}
