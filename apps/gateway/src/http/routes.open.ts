import type { FastifyInstance } from 'fastify'
import type { DataScope } from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import type { ProjectStore } from '../projects/store.js'
import type { ReadinessService } from '../projects/readiness.js'
import type { IntegrationStatusService } from '../integrations/status.js'
import type { WebhookPublisher } from '../webhooks/service.js'
import { getIntegrationDefinition } from '../integrations/registry.js'
import { applyProjectIntegrationUpdate } from '../integrations/update.js'
import { requireApiScope } from '../openapi/auth.js'
import { openApiDocument } from '../openapi/spec.js'
import {
  parseProjectId,
  readProjectId,
  requireProjectAccess,
  requireProjectOwnerOrAdmin,
} from './project-auth.js'

export interface OpenApiRouteDeps {
  projects: ProjectStore
  integrations: IntegrationStatusService
  readiness: ReadinessService
  audit: AuditLog
  /** 事件通知；测试或未启用 Webhook 时可省略。 */
  webhooks?: WebhookPublisher
}

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

function queryInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined
}

function queryString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** ISO-8601 时间；非法输入返回 undefined（由调用方回 400）。 */
function queryIso(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  const text = queryString(value)
  if (text === undefined) return undefined
  return Number.isNaN(Date.parse(text)) ? null : text
}

function canSeeTeam(access: string): boolean {
  return access === 'admin' || access === 'owner'
}

/**
 * 对外 Open API v1（`/api/open/v1`）。
 *
 * 身份在全局 preHandler 中由 Bearer key 解析（会话 Cookie 无效），这里只做
 * scope 守卫与业务读取。每个端点都以 key 所有者的既有权限为前提，再被
 * scope 收窄；项目非成员仍按 404 处理，保持不可枚举。
 */
export function registerOpenApiRoutes(app: FastifyInstance, deps: OpenApiRouteDeps): void {
  const { projects, integrations, readiness, audit, webhooks } = deps

  // 契约本身不含秘密，允许匿名拉取，便于对接方先读文档再申请 key。
  app.get('/api/open/v1/openapi.json', async () => openApiDocument())

  app.get('/api/open/v1/whoami', async (request) => {
    const key = request.apiKey!
    return {
      user: {
        id: request.user!.id,
        username: request.user!.username,
        displayName: request.user!.displayName,
      },
      key: {
        id: key.id,
        name: key.name,
        prefix: key.prefix,
        scopes: key.scopes,
        expiresAt: key.expiresAt,
      },
    }
  })

  app.get(
    '/api/open/v1/projects',
    { preHandler: requireApiScope('project:read') },
    async (request) => ({ projects: projects.listFor(request.user!.id) }),
  )

  app.get(
    '/api/open/v1/projects/:projectId',
    { preHandler: requireApiScope('project:read') },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      const access = requireProjectAccess(projects, request, reply, projectId)
      if (access === null) return
      const project = projects.detailFor(request.user!.id, projectId)
      if (project === null) return reply.code(404).send({ error: 'not_found' })
      return { project }
    },
  )

  app.get(
    '/api/open/v1/projects/:projectId/members',
    { preHandler: requireApiScope('project:read') },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      const access = requireProjectAccess(projects, request, reply, projectId)
      if (access === null) return
      return { members: projects.listMembers(projectId) }
    },
  )

  app.get(
    '/api/open/v1/projects/:projectId/integrations',
    { preHandler: requireApiScope('integration:read') },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      const access = requireProjectAccess(projects, request, reply, projectId)
      if (access === null) return
      return {
        integrations: integrations.listFor(projectId, {
          userId: request.user!.id,
          canSeeTeam: canSeeTeam(access),
        }),
      }
    },
  )

  app.put(
    '/api/open/v1/projects/:projectId/integrations/:systemKey',
    { preHandler: requireApiScope('integration:write') },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      const access = requireProjectOwnerOrAdmin(projects, request, reply, projectId)
      if (access === null) return
      const systemKey = (request.params as { systemKey?: string }).systemKey
      const key = systemKey === undefined ? undefined : getIntegrationDefinition(systemKey)
      if (key === undefined) return reply.code(404).send({ error: 'not_found' })

      const result = applyProjectIntegrationUpdate(
        { status: integrations, audit, ...(webhooks === undefined ? {} : { webhooks }) },
        {
          projectId,
          systemKey: key.key,
          body: request.body,
          actorId: request.user!.id,
          canSeeTeam: canSeeTeam(access),
          viaApiKey: { id: request.apiKey!.id, prefix: request.apiKey!.prefix },
          actor: { id: request.user!.id, username: request.user!.username },
        },
      )
      if (!result.ok) return reply.code(400).send({ error: result.error })
      return { integration: result.integration }
    },
  )

  app.get(
    '/api/open/v1/projects/:projectId/readiness',
    { preHandler: requireApiScope('readiness:read') },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      const access = requireProjectAccess(projects, request, reply, projectId)
      if (access === null) return
      return { readiness: readiness.overview(projectId) }
    },
  )

  app.get(
    '/api/open/v1/audit',
    { preHandler: requireApiScope('audit:read') },
    async (request, reply) => {
      const query = request.query as
        | {
            scope?: unknown
            projectId?: unknown
            kind?: unknown
            from?: unknown
            to?: unknown
            limit?: unknown
            offset?: unknown
          }
        | undefined

      const scope: DataScope =
        query?.scope === 'project' ? 'project' : query?.scope === 'org' ? 'org' : 'self'

      let projectId: number | undefined
      if (scope === 'project') {
        const raw = queryString(query?.projectId)
        const parsed = raw === undefined ? null : parseProjectId(raw)
        if (parsed === null) return reply.code(400).send({ error: 'invalid_project_id' })
        const access = requireProjectAccess(projects, request, reply, parsed)
        if (access === null) return
        projectId = parsed
      }

      const from = queryIso(query?.from)
      if (from === null) return reply.code(400).send({ error: 'invalid_time' })
      const to = queryIso(query?.to)
      if (to === null) return reply.code(400).send({ error: 'invalid_time' })
      const kind = queryString(query?.kind)
      const limit = Math.min(Math.max(queryInteger(query?.limit) ?? DEFAULT_LIMIT, 1), MAX_LIMIT)
      const offset = Math.max(queryInteger(query?.offset) ?? 0, 0)

      const page = audit.listPage(limit, offset, {
        ...(kind === undefined ? {} : { kind }),
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
        ...(projectId === undefined ? {} : { projectId }),
        scope: { scope, subjectId: request.user!.id },
      })
      return { events: page.events, total: page.total, limit, offset }
    },
  )
}

/** 契约本体的路径：唯一允许匿名访问的开放路由。 */
export const OPEN_API_DOCUMENT_PATH = '/api/open/v1/openapi.json'
