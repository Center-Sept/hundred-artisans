import type { FastifyInstance, FastifyReply } from 'fastify'
import type { AuditLog } from '../audit.js'
import type { WebhookPublisher } from '../webhooks/service.js'
import { ProjectStore, ProjectStoreError } from '../projects/store.js'
import { csrfPreHandler } from './csrf.js'
import {
  readProjectId,
  requireGlobalAdmin,
  requireProjectAccess,
} from './project-auth.js'

export interface ProjectRouteDeps {
  store: ProjectStore
  audit: AuditLog
  /** 事件通知；测试或未启用 Webhook 时可省略。 */
  webhooks?: WebhookPublisher
}

const NAME_MAX = 50
const DESCRIPTION_MAX = 200

function controlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value)
}

function normalizeName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > NAME_MAX || controlChars(trimmed)) return null
  return trimmed
}

function normalizeDescription(value: unknown): string | null {
  if (typeof value !== 'string' || controlChars(value)) return null
  // 与名称一致：先 trim 再判长度，避免首尾空白把合法内容挤到上限之外。
  const trimmed = value.trim()
  if (trimmed.length > DESCRIPTION_MAX) return null
  return trimmed
}

function projectError(reply: FastifyReply, error: unknown): FastifyReply | null {
  if (error instanceof ProjectStoreError) {
    if (error.code === 'name_taken') return reply.code(409).send({ error: 'name_taken' })
    if (error.code === 'org_unit_invalid') {
      return reply.code(400).send({ error: 'invalid_org_unit' })
    }
  }
  return null
}

/** `undefined` = 不修改；`null` = 解绑；正整数 = 绑定到该单元。 */
function readOrgUnitId(value: unknown): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined
  return value
}

/**
 * 项目 CRUD。
 *
 * 列表与详情向所有登录用户开放（非成员由 store 过滤）；创建、改名、删除
 * 只允许全局管理员。项目删除只影响分组/成员/集成配置，不触碰用户与工作区。
 */
export function registerProjectRoutes(app: FastifyInstance, deps: ProjectRouteDeps): void {
  const { store, audit, webhooks } = deps

  app.get('/api/projects', async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })
    return { projects: store.listFor(user.id) }
  })

  app.get('/api/projects/:projectId', async (request, reply) => {
    const projectId = readProjectId(request, reply)
    if (projectId === null) return
    const access = requireProjectAccess(store, request, reply, projectId)
    if (access === null) return
    const project = store.detailFor(request.user!.id, projectId)
    if (project === null) return reply.code(404).send({ error: 'not_found' })
    return { project }
  })

  app.post('/api/projects', { preHandler: csrfPreHandler }, async (request, reply) => {
    if (!requireGlobalAdmin(store, request, reply)) return
    const user = request.user!
    const body = request.body as {
      name?: unknown
      description?: unknown
      orgUnitId?: unknown
    } | undefined
    const name = normalizeName(body?.name)
    if (name === null) return reply.code(400).send({ error: 'invalid_name' })
    let description = ''
    if (body?.description !== undefined) {
      const normalized = normalizeDescription(body.description)
      if (normalized === null) return reply.code(400).send({ error: 'invalid_request' })
      description = normalized
    }
    let orgUnitId: number | null = null
    if (body?.orgUnitId !== undefined && body.orgUnitId !== null) {
      const parsed = readOrgUnitId(body.orgUnitId)
      if (parsed === undefined || parsed === null) {
        return reply.code(400).send({ error: 'invalid_org_unit' })
      }
      orgUnitId = parsed
    }

    try {
      const projectId = store.create({
        name,
        description,
        createdBy: user.id,
        ...(orgUnitId === null ? {} : { orgUnitId }),
      })
      audit.record({
        kind: 'project.create',
        actorId: user.id,
        detail: { projectId, orgUnitId },
        after: { name, description, orgUnitId },
      })
      webhooks?.publish({
        kind: 'project.created',
        projectId,
        actor: { id: user.id, username: user.username },
        data: { projectId, name, orgUnitId },
      })
      return reply.code(201).send({ project: store.detailFor(user.id, projectId) })
    } catch (error) {
      const mapped = projectError(reply, error)
      if (mapped !== null) return mapped
      throw error
    }
  })

  app.patch('/api/projects/:projectId', { preHandler: csrfPreHandler }, async (request, reply) => {
    if (!requireGlobalAdmin(store, request, reply)) return
    const projectId = readProjectId(request, reply)
    if (projectId === null) return
    if (store.getProject(projectId) === undefined) {
      return reply.code(404).send({ error: 'not_found' })
    }

    const body = request.body as {
      name?: unknown
      description?: unknown
      orgUnitId?: unknown
    } | undefined
    const input: { name?: string; description?: string; orgUnitId?: number | null } = {}
    const changed: string[] = []
    if (body?.name !== undefined) {
      const name = normalizeName(body.name)
      if (name === null) return reply.code(400).send({ error: 'invalid_name' })
      input.name = name
      changed.push('name')
    }
    if (body?.description !== undefined) {
      const description = normalizeDescription(body.description)
      if (description === null) return reply.code(400).send({ error: 'invalid_request' })
      input.description = description
      changed.push('description')
    }
    if (body?.orgUnitId !== undefined) {
      const orgUnitId = readOrgUnitId(body.orgUnitId)
      if (orgUnitId === undefined) return reply.code(400).send({ error: 'invalid_org_unit' })
      input.orgUnitId = orgUnitId
      changed.push('orgUnitId')
    }
    if (changed.length === 0) return reply.code(400).send({ error: 'invalid_request' })

    const before = store.getProject(projectId)!
    try {
      store.update(projectId, input)
      const user = request.user!
      audit.record({
        kind: 'project.update',
        actorId: user.id,
        detail: { projectId, changed },
        before: {
          name: before.name,
          description: before.description,
          orgUnitId: before.org_unit_id,
        },
        after: {
          name: input.name ?? before.name,
          description: input.description ?? before.description,
          orgUnitId: input.orgUnitId === undefined ? before.org_unit_id : input.orgUnitId,
        },
      })
      webhooks?.publish({
        kind: 'project.updated',
        projectId,
        actor: { id: user.id, username: user.username },
        data: { projectId, changed },
      })
      return { project: store.detailFor(user.id, projectId) }
    } catch (error) {
      const mapped = projectError(reply, error)
      if (mapped !== null) return mapped
      throw error
    }
  })

  app.delete('/api/projects/:projectId', { preHandler: csrfPreHandler }, async (request, reply) => {
    if (!requireGlobalAdmin(store, request, reply)) return
    const projectId = readProjectId(request, reply)
    if (projectId === null) return
    const project = store.getProject(projectId)
    if (project === undefined) return reply.code(404).send({ error: 'not_found' })
    if (project.is_system === 1) return reply.code(409).send({ error: 'system_project' })

    const body = request.body as { confirm?: unknown } | undefined
    if (typeof body?.confirm !== 'string' || body.confirm !== project.name) {
      return reply.code(400).send({ error: 'confirm_mismatch' })
    }

    store.delete(projectId)
    const user = request.user!
    audit.record({
      kind: 'project.delete',
      actorId: user.id,
      detail: { projectId },
      before: { name: project.name, description: project.description },
    })
    // 订阅/投递记录随项目级联删除，但事件仍要发给全局订阅者（传 projectId 供其过滤）。
    webhooks?.publish({
      kind: 'project.deleted',
      projectId,
      actor: { id: user.id, username: user.username },
      data: { projectId, name: project.name },
    })
    return reply.code(204).send()
  })
}
