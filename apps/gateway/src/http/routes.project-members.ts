import type { FastifyInstance, FastifyReply } from 'fastify'
import type { ProjectRole } from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import type { WebhookPublisher } from '../webhooks/service.js'
import { ProjectStore, ProjectStoreError } from '../projects/store.js'
import { csrfPreHandler } from './csrf.js'
import {
  readProjectId,
  requireProjectAccess,
  requireProjectOwnerOrAdmin,
} from './project-auth.js'

export interface ProjectMemberRouteDeps {
  store: ProjectStore
  audit: AuditLog
  /** 成员变化后让能力供给缓存失效；未接入时是空操作。 */
  onMembersChanged?: (projectId: number) => void
  /** 事件通知；测试或未启用 Webhook 时可省略。 */
  webhooks?: WebhookPublisher
}

function parseUserId(value: string | undefined): number | null {
  if (value === undefined || !/^[1-9]\d{0,9}$/.test(value)) return null
  const id = Number(value)
  return Number.isSafeInteger(id) ? id : null
}

function isProjectRole(value: unknown): value is ProjectRole {
  return value === 'owner' || value === 'member'
}

function memberError(reply: FastifyReply, error: unknown): FastifyReply | null {
  if (error instanceof ProjectStoreError) {
    if (error.code === 'member_exists') return reply.code(409).send({ error: 'member_exists' })
    if (error.code === 'member_not_found') return reply.code(404).send({ error: 'not_found' })
    if (error.code === 'last_owner') return reply.code(409).send({ error: 'last_owner' })
    if (error.code === 'user_not_found') return reply.code(400).send({ error: 'invalid_user' })
    if (error.code === 'user_disabled') return reply.code(400).send({ error: 'user_disabled' })
  }
  return null
}

/**
 * 项目成员管理。owner/admin 可增删改，member 只读；最后一名 owner 不能被
 * 降级或移除（全局管理员同样受约束）。所有写路由显式双提交 CSRF。
 */
export function registerProjectMemberRoutes(
  app: FastifyInstance,
  deps: ProjectMemberRouteDeps,
): void {
  const { store, audit, webhooks } = deps
  const changed = (projectId: number): void => {
    deps.onMembersChanged?.(projectId)
  }

  app.get('/api/projects/:projectId/members', async (request, reply) => {
    const projectId = readProjectId(request, reply)
    if (projectId === null) return
    const access = requireProjectAccess(store, request, reply, projectId)
    if (access === null) return
    return { members: store.listMembers(projectId) }
  })

  app.get('/api/projects/:projectId/member-candidates', async (request, reply) => {
    const projectId = readProjectId(request, reply)
    if (projectId === null) return
    const access = requireProjectOwnerOrAdmin(store, request, reply, projectId)
    if (access === null) return
    // Fastify turns a repeated `?q=a&q=b` into an array; anything that is not a
    // single string is treated as an empty query (which returns no candidates).
    const rawQuery = (request.query as { q?: unknown } | undefined)?.q
    const query = typeof rawQuery === 'string' ? rawQuery : ''
    return { candidates: store.searchCandidates(projectId, query) }
  })

  app.post(
    '/api/projects/:projectId/members',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      const access = requireProjectOwnerOrAdmin(store, request, reply, projectId)
      if (access === null) return

      const body = request.body as { userId?: unknown; role?: unknown } | undefined
      if (typeof body?.userId !== 'number' || !Number.isSafeInteger(body.userId) || body.userId <= 0) {
        return reply.code(400).send({ error: 'invalid_request' })
      }
      let role: ProjectRole
      if (body.role === undefined) role = 'member'
      else if (isProjectRole(body.role)) role = body.role
      else return reply.code(400).send({ error: 'invalid_role' })

      try {
        const member = store.addMember(projectId, body.userId, role)
        audit.record({
          kind: 'project.member.add',
          actorId: request.user!.id,
          target: member.username,
          detail: { projectId, userId: member.userId, role: member.role },
          after: { userId: member.userId, role: member.role },
        })
        changed(projectId)
        webhooks?.publish({
          kind: 'project.member.added',
          projectId,
          actor: { id: request.user!.id, username: request.user!.username },
          data: { projectId, userId: member.userId, username: member.username, role: member.role },
        })
        return reply.code(201).send({ member })
      } catch (error) {
        const mapped = memberError(reply, error)
        if (mapped !== null) return mapped
        throw error
      }
    },
  )

  app.patch(
    '/api/projects/:projectId/members/:userId',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      const access = requireProjectOwnerOrAdmin(store, request, reply, projectId)
      if (access === null) return
      const userId = parseUserId((request.params as { userId?: string }).userId)
      if (userId === null) return reply.code(400).send({ error: 'invalid_request' })

      const body = request.body as { role?: unknown } | undefined
      if (!isProjectRole(body?.role)) return reply.code(400).send({ error: 'invalid_role' })

      try {
        const before = store.listMembers(projectId).find((member) => member.userId === userId)
        const member = store.setMemberRole(projectId, userId, body.role)
        audit.record({
          kind: 'project.member.update',
          actorId: request.user!.id,
          target: member.username,
          detail: { projectId, userId: member.userId, role: member.role },
          ...(before === undefined ? {} : { before: { role: before.role } }),
          after: { role: member.role },
        })
        changed(projectId)
        webhooks?.publish({
          kind: 'project.member.updated',
          projectId,
          actor: { id: request.user!.id, username: request.user!.username },
          data: { projectId, userId: member.userId, username: member.username, role: member.role },
        })
        return { member }
      } catch (error) {
        const mapped = memberError(reply, error)
        if (mapped !== null) return mapped
        throw error
      }
    },
  )

  app.delete(
    '/api/projects/:projectId/members/:userId',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      const access = requireProjectOwnerOrAdmin(store, request, reply, projectId)
      if (access === null) return
      const userId = parseUserId((request.params as { userId?: string }).userId)
      if (userId === null) return reply.code(400).send({ error: 'invalid_request' })

      const target = store.listMembers(projectId).find((member) => member.userId === userId)
      try {
        store.removeMember(projectId, userId)
        audit.record({
          kind: 'project.member.remove',
          actorId: request.user!.id,
          target: target?.username,
          detail: { projectId, userId },
          ...(target === undefined ? {} : { before: { role: target.role } }),
        })
        changed(projectId)
        webhooks?.publish({
          kind: 'project.member.removed',
          projectId,
          actor: { id: request.user!.id, username: request.user!.username },
          data: {
            projectId,
            userId,
            ...(target === undefined ? {} : { username: target.username, role: target.role }),
          },
        })
        return reply.code(204).send()
      } catch (error) {
        const mapped = memberError(reply, error)
        if (mapped !== null) return mapped
        throw error
      }
    },
  )
}
