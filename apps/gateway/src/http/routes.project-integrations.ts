import type { FastifyInstance } from 'fastify'
import type { IntegrationKey } from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import type { ProjectStore } from '../projects/store.js'
import type { WebhookPublisher } from '../webhooks/service.js'
import { getIntegrationDefinition } from '../integrations/registry.js'
import type { IntegrationStatusService } from '../integrations/status.js'
import { applyProjectIntegrationUpdate } from '../integrations/update.js'
import { csrfPreHandler } from './csrf.js'
import {
  readProjectId,
  requireProjectAccess,
  requireProjectOwnerOrAdmin,
} from './project-auth.js'

export interface ProjectIntegrationRouteDeps {
  store: ProjectStore
  status: IntegrationStatusService
  audit: AuditLog
  /** 事件通知；测试或未启用 Webhook 时可省略。 */
  webhooks?: WebhookPublisher
}

function integrationKey(request: { params: unknown }): IntegrationKey | null {
  const key = (request.params as { systemKey?: string }).systemKey
  if (key === undefined) return null
  return getIntegrationDefinition(key)?.key ?? null
}

/**
 * 项目级企业系统集成。
 *
 * GET 只读数据库与探测缓存，绝不外呼；PUT 与显式探针要求 owner/admin 且
 * 通过 CSRF。项目配置只接受 registry 声明的非敏感字段，凭据值永不经过这里。
 */
export function registerProjectIntegrationRoutes(
  app: FastifyInstance,
  deps: ProjectIntegrationRouteDeps,
): void {
  const { store, status, audit, webhooks } = deps

  app.get('/api/projects/:projectId/integrations', async (request, reply) => {
    const projectId = readProjectId(request, reply)
    if (projectId === null) return
    const access = requireProjectAccess(store, request, reply, projectId)
    if (access === null) return
    return {
      integrations: status.listFor(projectId, {
        userId: request.user!.id,
        canSeeTeam: access === 'admin' || access === 'owner',
      }),
    }
  })

  app.put(
    '/api/projects/:projectId/integrations/:systemKey',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      const access = requireProjectOwnerOrAdmin(store, request, reply, projectId)
      if (access === null) return
      const key = integrationKey(request)
      if (key === null) return reply.code(404).send({ error: 'not_found' })

      const result = applyProjectIntegrationUpdate(
        { status, audit, ...(webhooks === undefined ? {} : { webhooks }) },
        {
          projectId,
          systemKey: key,
          body: request.body,
          actorId: request.user!.id,
          canSeeTeam: access === 'admin' || access === 'owner',
          actor: { id: request.user!.id, username: request.user!.username },
        },
      )
      if (!result.ok) return reply.code(400).send({ error: result.error })
      return { integration: result.integration }
    },
  )

  app.post(
    '/api/projects/:projectId/integrations/:systemKey/probe',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      const access = requireProjectOwnerOrAdmin(store, request, reply, projectId)
      if (access === null) return
      const key = integrationKey(request)
      if (key === null) return reply.code(404).send({ error: 'not_found' })

      return { probe: await status.probe(key) }
    },
  )
}
