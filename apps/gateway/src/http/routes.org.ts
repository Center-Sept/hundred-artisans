import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Database } from 'better-sqlite3'
import {
  ORG_UNIT_KINDS,
  type OrgMembershipRole,
  type OrgUnitKind,
} from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import { authorize, dbLookups } from '../authz/policy.js'
import { OrgStore, OrgStoreError } from '../org/store.js'
import { csrfPreHandler } from './csrf.js'

export interface OrgRouteDeps {
  db: Database
  audit: AuditLog
  store?: OrgStore
}

const NAME_MAX = 50
const TITLE_MAX = 50
const SORT_MAX = 9999

function controlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value)
}

function normalizeName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > NAME_MAX || controlChars(trimmed)) return null
  return trimmed
}

function normalizeTitle(value: unknown): string | null {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length > TITLE_MAX || controlChars(trimmed)) return null
  return trimmed
}

function isKind(value: unknown): value is OrgUnitKind {
  return typeof value === 'string' && (ORG_UNIT_KINDS as readonly string[]).includes(value)
}

function isRole(value: unknown): value is OrgMembershipRole {
  return value === 'member' || value === 'manager'
}

function normalizeSort(value: unknown): number | null {
  if (value === undefined) return 0
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > SORT_MAX) {
    return null
  }
  return value
}

function parseId(value: string | undefined): number | null {
  if (value === undefined || !/^[1-9]\d{0,9}$/.test(value)) return null
  const id = Number(value)
  return Number.isSafeInteger(id) ? id : null
}

/**
 * 日期归一化：`YYYY-MM-DD` 按 UTC 当天起点/终点展开，完整 ISO 原样规范化。
 * 用户界面的「结束日期」是包含当天的，所以终点取 `23:59:59.999Z`。
 */
function normalizeInstant(value: unknown, boundary: 'start' | 'end'): string | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (raw === '') return null
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw)
  const candidate = dateOnly ? `${raw}${boundary === 'end' ? 'T23:59:59.999Z' : 'T00:00:00.000Z'}` : raw
  const date = new Date(candidate)
  if (Number.isNaN(date.getTime())) return null
  if (dateOnly && date.toISOString().slice(0, 10) !== raw) return null
  return date.toISOString()
}

function orgError(reply: FastifyReply, error: unknown): FastifyReply | null {
  if (!(error instanceof OrgStoreError)) return null
  switch (error.code) {
    case 'unit_not_found':
    case 'parent_not_found':
    case 'membership_not_found':
      return reply.code(404).send({ error: 'not_found' })
    case 'name_taken':
      return reply.code(409).send({ error: 'name_taken' })
    case 'parent_cycle':
      return reply.code(409).send({ error: 'unit_cycle' })
    case 'unit_has_children':
    case 'unit_has_members':
    case 'unit_has_projects':
    case 'unit_archived':
    case 'parent_archived':
      return reply.code(409).send({ error: error.code })
    case 'membership_overlap':
      return reply.code(409).send({ error: 'membership_overlap' })
    case 'membership_ended':
      return reply.code(409).send({ error: 'membership_ended' })
    case 'user_not_found':
      return reply.code(400).send({ error: 'invalid_user' })
    case 'user_disabled':
      return reply.code(400).send({ error: 'user_disabled' })
    case 'invalid_effective_range':
      return reply.code(400).send({ error: 'invalid_effective_range' })
  }
}

interface OrgAccess {
  isAdmin: boolean
  role: 'manager' | 'member'
}

/**
 * 组织读/管理守卫：先确认单元存在且活动，再走统一 PDP。非成员回 403
 * （组织树对所有登录用户可见，单元存在不是秘密；成员名单才受限）。
 */
function requireOrgAccess(
  deps: OrgRouteDeps,
  store: OrgStore,
  request: FastifyRequest,
  reply: FastifyReply,
  unitId: number,
  action: 'read' | 'manage',
): OrgAccess | null {
  const user = request.user
  if (user === null) {
    reply.code(401).send({ error: 'unauthorized' })
    return null
  }
  const unit = store.getUnit(unitId)
  if (unit === undefined || unit.status !== 'active') {
    reply.code(404).send({ error: 'not_found' })
    return null
  }
  const decision = authorize(
    dbLookups(deps.db),
    { id: user.id, roleId: user.roleId },
    action,
    { type: 'org', unitId },
  )
  if (!decision.allowed) {
    reply.code(403).send({ error: 'forbidden' })
    return null
  }
  const isAdmin = decision.layer === 'global'
  return {
    isAdmin,
    role: isAdmin ? 'manager' : (store.orgRole(user.id, unitId) ?? 'member'),
  }
}

function requireOrgManager(
  deps: OrgRouteDeps,
  store: OrgStore,
  request: FastifyRequest,
  reply: FastifyReply,
  unitId: number,
): OrgAccess | null {
  return requireOrgAccess(deps, store, request, reply, unitId, 'manage')
}

function requireGlobalAdmin(
  deps: OrgRouteDeps,
  request: FastifyRequest,
  reply: FastifyReply,
): boolean {
  const user = request.user
  if (user === null) {
    reply.code(401).send({ error: 'unauthorized' })
    return false
  }
  const decision = authorize(
    dbLookups(deps.db),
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

/**
 * 组织模型 API。
 *
 * - 组织树：所有登录用户可读（只含单元名与计数）；
 * - 单元详情（成员名单）：本单元/祖先单元成员或负责人可读，全局管理员始终可读；
 * - 单元建/改/移动/归档：仅全局管理员；
 * - 任职增改结束：负责人（含祖先单元负责人）可管普通成员；涉及 manager 角色
 *   或主岗调整时必须全局管理员，避免负责人给自己/同僚扩权；
 * - 所有写操作要求双提交 CSRF，并写审计（不含敏感字段）。
 */
export function registerOrgRoutes(app: FastifyInstance, deps: OrgRouteDeps): void {
  const store = deps.store ?? new OrgStore(deps.db)
  const { audit } = deps

  app.get('/api/org/tree', async (request, reply) => {
    if (request.user === null) return reply.code(401).send({ error: 'unauthorized' })
    return { tree: store.tree() }
  })

  app.get('/api/me/org', async (request, reply) => {
    if (request.user === null) return reply.code(401).send({ error: 'unauthorized' })
    return { memberships: store.listMyMemberships(request.user.id) }
  })

  app.get('/api/org/units/:id', async (request, reply) => {
    const unitId = parseId((request.params as { id?: string }).id)
    if (unitId === null) return reply.code(404).send({ error: 'not_found' })
    const access = requireOrgAccess(deps, store, request, reply, unitId, 'read')
    if (access === null) return

    const summary = store.unitSummary(unitId)
    if (summary === null) return reply.code(404).send({ error: 'not_found' })
    const members = store.listMembers(unitId)
    const projects = store.listProjects(unitId)

    return {
      unit: {
        unit: summary,
        members,
        projects,
        canManageMembers: access.isAdmin || access.role === 'manager',
        canManageUnit: access.isAdmin,
      },
    }
  })

  app.get('/api/org/units/:id/member-candidates', async (request, reply) => {
    const unitId = parseId((request.params as { id?: string }).id)
    if (unitId === null) return reply.code(404).send({ error: 'not_found' })
    if (requireOrgManager(deps, store, request, reply, unitId) === null) return
    const rawQuery = (request.query as { q?: unknown } | undefined)?.q
    const query = typeof rawQuery === 'string' ? rawQuery : ''
    return { candidates: store.searchCandidates(unitId, query) }
  })

  app.post('/api/org/units', { preHandler: csrfPreHandler }, async (request, reply) => {
    if (!requireGlobalAdmin(deps, request, reply)) return
    const body = request.body as {
      parentId?: unknown
      name?: unknown
      kind?: unknown
      sort?: unknown
    } | undefined
    const name = normalizeName(body?.name)
    if (name === null) return reply.code(400).send({ error: 'invalid_name' })
    const kind: OrgUnitKind = isKind(body?.kind) ? body.kind : 'department'
    const sort = normalizeSort(body?.sort)
    if (sort === null) return reply.code(400).send({ error: 'invalid_request' })
    let parentId: number | null = null
    if (body?.parentId !== undefined && body.parentId !== null) {
      if (
        typeof body.parentId !== 'number' ||
        !Number.isSafeInteger(body.parentId) ||
        body.parentId <= 0
      ) {
        return reply.code(400).send({ error: 'invalid_request' })
      }
      parentId = body.parentId
    }

    try {
      const unit = store.createUnit({ parentId, name, kind, sort })
      audit.record({
        kind: 'org.unit.create',
        actorId: request.user!.id,
        target: unit.name,
        detail: { unitId: unit.id, parentId: unit.parentId, kind: unit.kind },
        after: { name: unit.name, kind: unit.kind, parentId: unit.parentId },
      })
      return reply.code(201).send({ unit })
    } catch (error) {
      const mapped = orgError(reply, error)
      if (mapped !== null) return mapped
      throw error
    }
  })

  app.patch('/api/org/units/:id', { preHandler: csrfPreHandler }, async (request, reply) => {
    if (!requireGlobalAdmin(deps, request, reply)) return
    const unitId = parseId((request.params as { id?: string }).id)
    if (unitId === null) return reply.code(404).send({ error: 'not_found' })
    const before = store.getUnit(unitId)
    if (before === undefined) return reply.code(404).send({ error: 'not_found' })

    const body = request.body as { name?: unknown; kind?: unknown; sort?: unknown } | undefined
    const input: { name?: string; kind?: OrgUnitKind; sort?: number } = {}
    const changed: string[] = []
    if (body?.name !== undefined) {
      const name = normalizeName(body.name)
      if (name === null) return reply.code(400).send({ error: 'invalid_name' })
      input.name = name
      changed.push('name')
    }
    if (body?.kind !== undefined) {
      if (!isKind(body.kind)) return reply.code(400).send({ error: 'invalid_request' })
      input.kind = body.kind
      changed.push('kind')
    }
    if (body?.sort !== undefined) {
      const sort = normalizeSort(body.sort)
      if (sort === null) return reply.code(400).send({ error: 'invalid_request' })
      input.sort = sort
      changed.push('sort')
    }
    if (changed.length === 0) return reply.code(400).send({ error: 'invalid_request' })

    try {
      const unit = store.updateUnit(unitId, input)
      audit.record({
        kind: 'org.unit.update',
        actorId: request.user!.id,
        target: unit.name,
        detail: { unitId, changed },
        before: { name: before.name, kind: before.kind, sort: before.sort },
        after: { name: unit.name, kind: unit.kind, sort: unit.sort },
      })
      return { unit }
    } catch (error) {
      const mapped = orgError(reply, error)
      if (mapped !== null) return mapped
      throw error
    }
  })

  app.post('/api/org/units/:id/move', { preHandler: csrfPreHandler }, async (request, reply) => {
    if (!requireGlobalAdmin(deps, request, reply)) return
    const unitId = parseId((request.params as { id?: string }).id)
    if (unitId === null) return reply.code(404).send({ error: 'not_found' })
    const before = store.getUnit(unitId)
    if (before === undefined) return reply.code(404).send({ error: 'not_found' })

    const body = request.body as { parentId?: unknown } | undefined
    if (!body || (!('parentId' in body))) return reply.code(400).send({ error: 'invalid_request' })
    let parentId: number | null = null
    if (body.parentId !== null) {
      if (
        typeof body.parentId !== 'number' ||
        !Number.isSafeInteger(body.parentId) ||
        body.parentId <= 0
      ) {
        return reply.code(400).send({ error: 'invalid_request' })
      }
      parentId = body.parentId
    }

    try {
      const unit = store.moveUnit(unitId, parentId)
      audit.record({
        kind: 'org.unit.move',
        actorId: request.user!.id,
        target: unit.name,
        detail: { unitId },
        before: { parentId: before.parent_id },
        after: { parentId: unit.parentId },
      })
      return { unit }
    } catch (error) {
      const mapped = orgError(reply, error)
      if (mapped !== null) return mapped
      throw error
    }
  })

  app.post('/api/org/units/:id/archive', { preHandler: csrfPreHandler }, async (request, reply) => {
    if (!requireGlobalAdmin(deps, request, reply)) return
    const unitId = parseId((request.params as { id?: string }).id)
    if (unitId === null) return reply.code(404).send({ error: 'not_found' })
    const before = store.getUnit(unitId)
    if (before === undefined) return reply.code(404).send({ error: 'not_found' })

    try {
      store.archiveUnit(unitId)
      audit.record({
        kind: 'org.unit.archive',
        actorId: request.user!.id,
        target: before.name,
        detail: { unitId },
        before: { name: before.name, status: before.status },
        after: { status: 'archived' },
      })
      return reply.code(204).send()
    } catch (error) {
      const mapped = orgError(reply, error)
      if (mapped !== null) return mapped
      throw error
    }
  })

  app.post(
    '/api/org/units/:id/members',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const unitId = parseId((request.params as { id?: string }).id)
      if (unitId === null) return reply.code(404).send({ error: 'not_found' })
      const access = requireOrgManager(deps, store, request, reply, unitId)
      if (access === null) return

      const body = request.body as {
        userId?: unknown
        title?: unknown
        role?: unknown
        isPrimary?: unknown
        effectiveFrom?: unknown
        effectiveTo?: unknown
      } | undefined
      if (
        typeof body?.userId !== 'number' ||
        !Number.isSafeInteger(body.userId) ||
        body.userId <= 0
      ) {
        return reply.code(400).send({ error: 'invalid_request' })
      }
      const title = normalizeTitle(body?.title)
      if (title === null) return reply.code(400).send({ error: 'invalid_request' })
      let role: OrgMembershipRole = 'member'
      if (body?.role !== undefined) {
        if (!isRole(body.role)) return reply.code(400).send({ error: 'invalid_role' })
        role = body.role
      }
      const isPrimary = body?.isPrimary === true
      if (!access.isAdmin && (role === 'manager' || isPrimary)) {
        return reply.code(403).send({ error: 'forbidden' })
      }
      const effectiveFrom =
        body?.effectiveFrom === undefined
          ? new Date().toISOString()
          : normalizeInstant(body.effectiveFrom, 'start')
      if (effectiveFrom === null) return reply.code(400).send({ error: 'invalid_effective_range' })
      let effectiveTo: string | null = null
      if (body?.effectiveTo !== undefined && body.effectiveTo !== null && body.effectiveTo !== '') {
        effectiveTo = normalizeInstant(body.effectiveTo, 'end')
        if (effectiveTo === null) return reply.code(400).send({ error: 'invalid_effective_range' })
      }

      try {
        const membership = store.assignMembership({
          userId: body.userId,
          unitId,
          title,
          role,
          isPrimary,
          effectiveFrom,
          effectiveTo,
        })
        audit.record({
          kind: 'org.membership.assign',
          actorId: request.user!.id,
          target: membership.username,
          detail: {
            unitId,
            membershipId: membership.id,
            userId: membership.userId,
            role: membership.role,
            isPrimary: membership.isPrimary,
          },
          after: {
            title: membership.title,
            role: membership.role,
            isPrimary: membership.isPrimary,
            effectiveFrom: membership.effectiveFrom,
            effectiveTo: membership.effectiveTo,
          },
        })
        return reply.code(201).send({ membership })
      } catch (error) {
        const mapped = orgError(reply, error)
        if (mapped !== null) return mapped
        throw error
      }
    },
  )

  app.patch(
    '/api/org/memberships/:id',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const membershipId = parseId((request.params as { id?: string }).id)
      if (membershipId === null) return reply.code(404).send({ error: 'not_found' })
      const row = store.getMembershipRow(membershipId)
      if (row === undefined) return reply.code(404).send({ error: 'not_found' })
      const access = requireOrgManager(deps, store, request, reply, row.org_unit_id)
      if (access === null) return

      const before = store.getMembership(membershipId)
      const body = request.body as {
        title?: unknown
        role?: unknown
        isPrimary?: unknown
      } | undefined
      if (!body) return reply.code(400).send({ error: 'invalid_request' })
      const input: { title?: string; role?: OrgMembershipRole; isPrimary?: boolean } = {}
      const changed: string[] = []
      if (body.title !== undefined) {
        const title = normalizeTitle(body.title)
        if (title === null) return reply.code(400).send({ error: 'invalid_request' })
        input.title = title
        changed.push('title')
      }
      if (body.role !== undefined) {
        if (!isRole(body.role)) return reply.code(400).send({ error: 'invalid_role' })
        input.role = body.role
        changed.push('role')
      }
      if (body.isPrimary !== undefined) {
        if (typeof body.isPrimary !== 'boolean') {
          return reply.code(400).send({ error: 'invalid_request' })
        }
        input.isPrimary = body.isPrimary
        changed.push('isPrimary')
      }
      if (changed.length === 0) return reply.code(400).send({ error: 'invalid_request' })
      if (
        !access.isAdmin &&
        (input.role === 'manager' ||
          input.isPrimary === true ||
          (before !== null && before.role === 'manager'))
      ) {
        return reply.code(403).send({ error: 'forbidden' })
      }

      try {
        const membership = store.updateMembership(membershipId, input)
        audit.record({
          kind: 'org.membership.update',
          actorId: request.user!.id,
          target: membership.username,
          detail: { unitId: row.org_unit_id, membershipId, changed },
          ...(before === null
            ? {}
            : {
                before: {
                  title: before.title,
                  role: before.role,
                  isPrimary: before.isPrimary,
                },
              }),
          after: {
            title: membership.title,
            role: membership.role,
            isPrimary: membership.isPrimary,
          },
        })
        return { membership }
      } catch (error) {
        const mapped = orgError(reply, error)
        if (mapped !== null) return mapped
        throw error
      }
    },
  )

  app.post(
    '/api/org/memberships/:id/end',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const membershipId = parseId((request.params as { id?: string }).id)
      if (membershipId === null) return reply.code(404).send({ error: 'not_found' })
      const row = store.getMembershipRow(membershipId)
      if (row === undefined) return reply.code(404).send({ error: 'not_found' })
      const access = requireOrgManager(deps, store, request, reply, row.org_unit_id)
      if (access === null) return
      if (row.role === 'manager' && !access.isAdmin) {
        return reply.code(403).send({ error: 'forbidden' })
      }

      const before = store.getMembership(membershipId)
      try {
        store.endMembership(membershipId)
        audit.record({
          kind: 'org.membership.end',
          actorId: request.user!.id,
          target: before?.username,
          detail: { unitId: row.org_unit_id, membershipId, userId: row.user_id },
          ...(before === null
            ? {}
            : {
                before: {
                  role: before.role,
                  isPrimary: before.isPrimary,
                  effectiveTo: before.effectiveTo,
                },
              }),
        })
        return reply.code(204).send()
      } catch (error) {
        const mapped = orgError(reply, error)
        if (mapped !== null) return mapped
        throw error
      }
    },
  )
}
