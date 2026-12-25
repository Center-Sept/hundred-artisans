import type { FastifyReply, FastifyRequest } from 'fastify'
import type { ProjectAccessRole, ProjectRole } from '@hundred-artisans/shared'
import { authorize, type PolicyLookups } from '../authz/policy.js'
import type { ProjectStore } from '../projects/store.js'

/** 项目路由把 ProjectStore 直接作为 PDP 的查询能力来源。 */
function storeLookups(store: ProjectStore): PolicyLookups {
  return {
    isGlobalAdmin: (userId) => store.isAdmin(userId),
    projectRole: (userId, projectId) => store.accessFor(userId, projectId),
    // 项目路由只判断项目资源，不会查询组织层；显式返回 null 避免误放大范围。
    orgRole: () => null,
  }
}

/**
 * 解析请求用户在项目里的最高身份，并交给统一 PDP 判断动作是否允许。
 *
 * 非成员（或项目不存在）拿到 `null`，调用方必须回 404（而不是 403），
 * 让陌生人无法枚举项目 id；成员但权限不足时 PDP 给出 insufficient_role，
 * 回 403。全局管理员在 PDP 第一层放行，并保持原有的 `admin` 身份返回值。
 */
export function requireProjectAccess(
  store: ProjectStore,
  request: FastifyRequest,
  reply: FastifyReply,
  projectId: number,
  minRole: ProjectRole = 'member',
): ProjectAccessRole | null {
  const user = request.user
  if (user === null) {
    reply.code(401).send({ error: 'unauthorized' })
    return null
  }
  const access = store.accessFor(user.id, projectId)
  if (access === null) {
    reply.code(404).send({ error: 'not_found' })
    return null
  }

  const decision = authorize(
    storeLookups(store),
    { id: user.id, roleId: user.roleId },
    minRole === 'owner' ? 'manage' : 'read',
    { type: 'project', projectId },
  )
  if (!decision.allowed) {
    reply.code(403).send({ error: 'forbidden' })
    return null
  }
  return access
}

/** 项目成员管理 / 集成配置 / 显式探针 / 供给检查：admin 或 owner。 */
export function requireProjectOwnerOrAdmin(
  store: ProjectStore,
  request: FastifyRequest,
  reply: FastifyReply,
  projectId: number,
): ProjectAccessRole | null {
  return requireProjectAccess(store, request, reply, projectId, 'owner')
}

/**
 * 创建、改名、删除项目只允许全局管理员。项目 owner 不能绕过这一层。
 * Returns false after sending 401/403.
 */
export function requireGlobalAdmin(
  store: ProjectStore,
  request: FastifyRequest,
  reply: FastifyReply,
): boolean {
  const user = request.user
  if (user === null) {
    reply.code(401).send({ error: 'unauthorized' })
    return false
  }
  const decision = authorize(
    storeLookups(store),
    { id: user.id, roleId: user.roleId },
    'manage',
    { type: 'global' },
  )
  if (!decision.allowed) {
    reply.code(403).send({ error: 'forbidden' })
    return false
  }
  return true
}

/** 项目 URL 只接受正安全整数；其它输入按不存在处理，不回显解析细节。 */
export function parseProjectId(value: string | undefined): number | null {
  if (value === undefined || !/^[1-9]\d{0,9}$/.test(value)) return null
  const projectId = Number(value)
  return Number.isSafeInteger(projectId) ? projectId : null
}

/** 读取 `:projectId` 参数；非法时发送 404 并返回 null。 */
export function readProjectId(
  request: FastifyRequest,
  reply: FastifyReply,
): number | null {
  const projectId = parseProjectId((request.params as { projectId?: string }).projectId)
  if (projectId === null) {
    reply.code(404).send({ error: 'not_found' })
    return null
  }
  return projectId
}
