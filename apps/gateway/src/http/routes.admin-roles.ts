import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Database } from 'better-sqlite3'
import { resolveCapabilities } from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import { RoleStore, RoleStoreError, type RoleStoreErrorCode } from '../roles/store.js'

export interface AdminRoleRouteDeps {
  db: Database
  audit: AuditLog
}

const STATUS_BY_CODE: Record<RoleStoreErrorCode, number> = {
  invalid_role_kind: 400,
  invalid_name: 400,
  invalid_parent: 400,
  invalid_approver: 400,
  invalid_capability: 400,
  not_found: 404,
  role_in_use: 409,
}

function paramId(request: FastifyRequest): number {
  const params = request.params as { id?: unknown } | undefined
  return Number(params?.id)
}

/** Maps a {@link RoleStoreError} onto its HTTP status; returns false for other errors. */
function replyRoleError(reply: FastifyReply, error: unknown): boolean {
  if (!(error instanceof RoleStoreError)) return false
  reply.code(STATUS_BY_CODE[error.code]).send({ error: error.code })
  return true
}

/**
 * Registers the role-tree and capability-template endpoints under /api/admin.
 * The global preHandler already enforces the admin guard and CSRF for writes;
 * these handlers only validate the payload, map domain errors and audit.
 */
export function registerAdminRoleRoutes(app: FastifyInstance, deps: AdminRoleRouteDeps): void {
  const store = new RoleStore(deps.db)
  const { audit } = deps

  app.get('/api/admin/roles', async () => ({ roles: store.list() }))

  app.post('/api/admin/roles', async (request, reply) => {
    const body = request.body as { parentId?: unknown; name?: unknown; kind?: unknown } | undefined

    if (typeof body?.name !== 'string') {
      return reply.code(400).send({ error: 'invalid_name' })
    }
    const kind = typeof body.kind === 'string' ? body.kind : ''

    let parentId: number | null = null
    if (body.parentId !== undefined && body.parentId !== null) {
      if (typeof body.parentId !== 'number' || !Number.isInteger(body.parentId)) {
        return reply.code(400).send({ error: 'invalid_parent' })
      }
      parentId = body.parentId
    }

    try {
      const role = store.create({ parentId, name: body.name, kind })
      audit.record({
        kind: 'role.create',
        actorId: request.user?.id ?? null,
        target: role.name,
        detail: { roleId: role.id, parentId: role.parentId, kind: role.kind },
        after: {
          name: role.name,
          parentId: role.parentId,
          kind: role.kind,
          approverRoleId: role.approverRoleId,
        },
      })
      return reply.code(201).send({ role })
    } catch (error) {
      if (replyRoleError(reply, error)) return
      throw error
    }
  })

  app.patch('/api/admin/roles/:id', async (request, reply) => {
    const id = paramId(request)
    const body = request.body as { name?: unknown; approverRoleId?: unknown } | undefined
    const input: { name?: string; approverRoleId?: number | null } = {}

    if (body?.name !== undefined) {
      if (typeof body.name !== 'string') {
        return reply.code(400).send({ error: 'invalid_name' })
      }
      input.name = body.name
    }
    if (body?.approverRoleId !== undefined) {
      const approver = body.approverRoleId
      if (approver !== null && (typeof approver !== 'number' || !Number.isInteger(approver))) {
        return reply.code(400).send({ error: 'invalid_approver' })
      }
      input.approverRoleId = approver
    }

    try {
      const before = store.get(id)
      const role = store.update(id, input)
      audit.record({
        kind: 'role.update',
        actorId: request.user?.id ?? null,
        target: role.name,
        detail: { roleId: role.id, name: role.name, approverRoleId: role.approverRoleId },
        ...(before === null
          ? {}
          : { before: { name: before.name, approverRoleId: before.approverRoleId } }),
        after: { name: role.name, approverRoleId: role.approverRoleId },
      })
      return { role }
    } catch (error) {
      if (replyRoleError(reply, error)) return
      throw error
    }
  })

  app.delete('/api/admin/roles/:id', async (request, reply) => {
    const id = paramId(request)
    const role = store.get(id)
    if (role === null) {
      return reply.code(404).send({ error: 'not_found' })
    }

    try {
      store.remove(id)
    } catch (error) {
      if (replyRoleError(reply, error)) return
      throw error
    }

    audit.record({
      kind: 'role.remove',
      actorId: request.user?.id ?? null,
      target: role.name,
      detail: { roleId: role.id },
      before: {
        name: role.name,
        parentId: role.parentId,
        kind: role.kind,
        approverRoleId: role.approverRoleId,
      },
    })
    return reply.code(204).send()
  })

  app.put('/api/admin/roles/:id/capabilities', async (request, reply) => {
    const id = paramId(request)
    const body = request.body as { capabilities?: unknown } | undefined
    if (store.get(id) === null) {
      return reply.code(404).send({ error: 'not_found' })
    }

    try {
      const before = store.list().find((entry) => entry.id === id)
      const capabilities = store.setCapabilities(id, body?.capabilities)
      const role = store.get(id)
      audit.record({
        kind: 'role.capabilities',
        actorId: request.user?.id ?? null,
        target: role?.name,
        detail: { roleId: id, capabilities },
        ...(before === undefined ? {} : { before: { capabilities: before.capabilities } }),
        after: { capabilities },
      })
      return reply.code(204).send()
    } catch (error) {
      if (replyRoleError(reply, error)) return
      throw error
    }
  })

  app.get('/api/admin/roles/:id/effective-capabilities', async (request, reply) => {
    const id = paramId(request)
    if (store.get(id) === null) {
      return reply.code(404).send({ error: 'not_found' })
    }
    return { capabilities: resolveCapabilities(store.list(), id) }
  })
}
