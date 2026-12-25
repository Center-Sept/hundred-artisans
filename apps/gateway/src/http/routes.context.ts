import type { FastifyInstance, FastifyReply } from 'fastify'
import { contextNoteId, isContextScope, type ContextScope } from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import { composeForUser, lintContext } from '../context/compose.js'
import { exportContext } from '../context/export.js'
import { ContextStore, ContextStoreError } from '../context/store.js'
import { csrfPreHandler } from './csrf.js'
import { readProjectId, requireProjectAccess, requireProjectOwnerOrAdmin } from './project-auth.js'
import type { ProjectStore } from '../projects/store.js'
import type { ConcurrencyGate } from '../limits/gate.js'
import { withGate } from '../limits/http.js'

export interface ContextRouteDeps {
  store: ContextStore
  projects: ProjectStore
  audit: AuditLog
  budget?: number
  exportDir?: string
  now?: () => Date
  /** 导出是全量落盘重活：并发闸门满员时返回 503 + Retry-After。 */
  exportGate?: ConcurrencyGate
}

const DEFAULT_EXPORT_DIR = '/data/context-export'

/** 把域错误映射成稳定的 HTTP 响应；不是域错误时返回 false 交给框架。 */
function sendContextError(reply: FastifyReply, error: unknown): boolean {
  if (!(error instanceof ContextStoreError)) return false
  switch (error.code) {
    case 'note_exists':
    case 'proposal_decided':
      reply.code(409).send({ error: error.code })
      return true
    case 'note_not_found':
    case 'revision_not_found':
    case 'proposal_not_found':
    case 'scope_not_found':
      reply.code(404).send({ error: error.code })
      return true
    default:
      reply.code(400).send({ error: error.code })
      return true
  }
}

function readScopeId(value: unknown, scope: ContextScope): number | null {
  if (scope === 'system') return 0
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function readNoteId(reply: FastifyReply, raw: string | undefined): number | null {
  if (raw === undefined || !/^[1-9]\d{0,9}$/.test(raw)) {
    reply.code(404).send({ error: 'note_not_found' })
    return null
  }
  return Number(raw)
}

function auditLength(body: string): number {
  return body.length
}

/**
 * 分层上下文的路由：
 *   /api/context/*          登录用户（生效预览、可见笔记详情）
 *   /api/admin/context/*    全局 admin（全部作用域、提议审批、导出、lint）
 *   /api/me/context         本人（自己的笔记与提议）
 *   /api/projects/:id/context 项目成员（成员只读，owner/admin 可写）
 *
 * 写方法一律要求 CSRF：admin 路由由全局守卫覆盖；me/project 路由显式挂
 * csrfPreHandler。审计只记 scope/slug/长度，绝不记正文。
 */
export function registerContextRoutes(app: FastifyInstance, deps: ContextRouteDeps): void {
  const { store, projects, audit } = deps
  const budget = deps.budget
  const now = deps.now ?? (() => new Date())

  // ---- 登录用户 -----------------------------------------------------------------

  app.get('/api/context/effective', async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })
    const effective = composeForUser(store, user.id, user.roleId, { budget, now: now() })
    return { effective }
  })

  app.get('/api/context/notes/:id', async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })
    const id = readNoteId(reply, (request.params as { id?: string }).id)
    if (id === null) return
    const note = store.get(id)
    if (note === null) return reply.code(404).send({ error: 'note_not_found' })
    if (!projects.isAdmin(user.id)) {
      const visible = new Set(
        store
          .layersForUser(user.id, user.roleId)
          .flatMap((layer) =>
            layer.notes.map((item) => contextNoteId(item.scope, item.scopeId, item.slug)),
          ),
      )
      if (!visible.has(contextNoteId(note.scope, note.scopeId, note.slug))) {
        return reply.code(404).send({ error: 'note_not_found' })
      }
    }
    return { note }
  })

  // ---- 我的上下文 ----------------------------------------------------------------

  app.get('/api/me/context', async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })
    const effective = composeForUser(store, user.id, user.roleId, { budget, now: now() })
    return {
      effective,
      notes: store.list('user', user.id),
      proposals: store.listProposals({ scope: 'user', scopeId: user.id }),
    }
  })

  app.post('/api/me/context/notes', { preHandler: csrfPreHandler }, async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })
    const body = request.body as { slug?: unknown; title?: unknown; body?: unknown } | undefined
    try {
      const note = store.create({
        scope: 'user',
        scopeId: user.id,
        slug: body?.slug as string,
        title: body?.title as string,
        body: (body?.body ?? '') as string,
        source: 'manual',
      })
      audit.record({
        kind: 'context.note.create',
        actorId: user.id,
        target: note.slug,
        detail: { scope: 'user', scopeId: user.id, slug: note.slug, length: auditLength(note.body) },
      })
      return reply.code(201).send({ note })
    } catch (error) {
      if (sendContextError(reply, error)) return
      throw error
    }
  })

  app.put('/api/me/context/notes/:id', { preHandler: csrfPreHandler }, async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })
    const id = readNoteId(reply, (request.params as { id?: string }).id)
    if (id === null) return
    const current = store.get(id)
    if (current === null || current.scope !== 'user' || current.scopeId !== user.id) {
      return reply.code(404).send({ error: 'note_not_found' })
    }
    const body = request.body as { title?: unknown; body?: unknown } | undefined
    try {
      const note = store.update(id, {
        ...(body?.title === undefined ? {} : { title: body.title as string }),
        ...(body?.body === undefined ? {} : { body: body.body as string }),
      })
      audit.record({
        kind: 'context.note.update',
        actorId: user.id,
        target: note.slug,
        detail: { noteId: id, scope: 'user', scopeId: user.id, slug: note.slug, version: note.version, length: auditLength(note.body) },
      })
      return { note }
    } catch (error) {
      if (sendContextError(reply, error)) return
      throw error
    }
  })

  app.delete('/api/me/context/notes/:id', { preHandler: csrfPreHandler }, async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })
    const id = readNoteId(reply, (request.params as { id?: string }).id)
    if (id === null) return
    const current = store.get(id)
    if (current === null || current.scope !== 'user' || current.scopeId !== user.id) {
      return reply.code(404).send({ error: 'note_not_found' })
    }
    const note = store.archive(id)
    audit.record({
      kind: 'context.note.delete',
      actorId: user.id,
      target: note.slug,
      detail: { noteId: id, scope: 'user', scopeId: user.id, slug: note.slug },
    })
    return reply.code(204).send()
  })

  app.post(
    '/api/me/context/proposals/:id/apply',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const user = request.user
      if (user === null) return reply.code(401).send({ error: 'unauthorized' })
      const id = readNoteId(reply, (request.params as { id?: string }).id)
      if (id === null) return
      const proposal = store.getProposal(id)
      if (proposal === null || proposal.scope !== 'user' || proposal.scopeId !== user.id) {
        return reply.code(404).send({ error: 'proposal_not_found' })
      }
      try {
        const result = store.applyProposal(id, user.id)
        audit.record({
          kind: 'context.proposal.apply',
          actorId: user.id,
          target: proposal.slug,
          detail: { proposalId: id, scope: 'user', scopeId: user.id, slug: proposal.slug },
        })
        return result
      } catch (error) {
        if (sendContextError(reply, error)) return
        throw error
      }
    },
  )

  app.post(
    '/api/me/context/proposals/:id/reject',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const user = request.user
      if (user === null) return reply.code(401).send({ error: 'unauthorized' })
      const id = readNoteId(reply, (request.params as { id?: string }).id)
      if (id === null) return
      const proposal = store.getProposal(id)
      if (proposal === null || proposal.scope !== 'user' || proposal.scopeId !== user.id) {
        return reply.code(404).send({ error: 'proposal_not_found' })
      }
      try {
        const decided = store.rejectProposal(id, user.id)
        audit.record({
          kind: 'context.proposal.reject',
          actorId: user.id,
          target: proposal.slug,
          detail: { proposalId: id, scope: 'user', scopeId: user.id, slug: proposal.slug },
        })
        return { proposal: decided }
      } catch (error) {
        if (sendContextError(reply, error)) return
        throw error
      }
    },
  )

  // ---- 项目上下文 ----------------------------------------------------------------

  app.get('/api/projects/:projectId/context', async (request, reply) => {
    const projectId = readProjectId(request, reply)
    if (projectId === null) return
    const access = requireProjectAccess(projects, request, reply, projectId)
    if (access === null) return
    return {
      notes: store.list('project', projectId),
      proposals: store.listProposals({ scope: 'project', scopeId: projectId }),
      canEdit: access !== 'member',
    }
  })

  app.post(
    '/api/projects/:projectId/context/notes',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      if (requireProjectOwnerOrAdmin(projects, request, reply, projectId) === null) return
      const body = request.body as { slug?: unknown; title?: unknown; body?: unknown } | undefined
      try {
        const note = store.create({
          scope: 'project',
          scopeId: projectId,
          slug: body?.slug as string,
          title: body?.title as string,
          body: (body?.body ?? '') as string,
          source: 'manual',
        })
        audit.record({
          kind: 'context.note.create',
          actorId: request.user!.id,
          target: note.slug,
          detail: { scope: 'project', scopeId: projectId, slug: note.slug, length: auditLength(note.body) },
        })
        return reply.code(201).send({ note })
      } catch (error) {
        if (sendContextError(reply, error)) return
        throw error
      }
    },
  )

  app.put(
    '/api/projects/:projectId/context/notes/:id',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      if (requireProjectOwnerOrAdmin(projects, request, reply, projectId) === null) return
      const id = readNoteId(reply, (request.params as { id?: string }).id)
      if (id === null) return
      const current = store.get(id)
      if (current === null || current.scope !== 'project' || current.scopeId !== projectId) {
        return reply.code(404).send({ error: 'note_not_found' })
      }
      const body = request.body as { title?: unknown; body?: unknown } | undefined
      try {
        const note = store.update(id, {
          ...(body?.title === undefined ? {} : { title: body.title as string }),
          ...(body?.body === undefined ? {} : { body: body.body as string }),
        })
        audit.record({
          kind: 'context.note.update',
          actorId: request.user!.id,
          target: note.slug,
          detail: { noteId: id, scope: 'project', scopeId: projectId, slug: note.slug, version: note.version, length: auditLength(note.body) },
        })
        return { note }
      } catch (error) {
        if (sendContextError(reply, error)) return
        throw error
      }
    },
  )

  app.delete(
    '/api/projects/:projectId/context/notes/:id',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      if (requireProjectOwnerOrAdmin(projects, request, reply, projectId) === null) return
      const id = readNoteId(reply, (request.params as { id?: string }).id)
      if (id === null) return
      const current = store.get(id)
      if (current === null || current.scope !== 'project' || current.scopeId !== projectId) {
        return reply.code(404).send({ error: 'note_not_found' })
      }
      const note = store.archive(id)
      audit.record({
        kind: 'context.note.delete',
        actorId: request.user!.id,
        target: note.slug,
        detail: { noteId: id, scope: 'project', scopeId: projectId, slug: note.slug },
      })
      return reply.code(204).send()
    },
  )

  app.post(
    '/api/projects/:projectId/context/proposals/:id/apply',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      if (requireProjectOwnerOrAdmin(projects, request, reply, projectId) === null) return
      const id = readNoteId(reply, (request.params as { id?: string }).id)
      if (id === null) return
      const proposal = store.getProposal(id)
      if (proposal === null || proposal.scope !== 'project' || proposal.scopeId !== projectId) {
        return reply.code(404).send({ error: 'proposal_not_found' })
      }
      try {
        const result = store.applyProposal(id, request.user!.id)
        audit.record({
          kind: 'context.proposal.apply',
          actorId: request.user!.id,
          target: proposal.slug,
          detail: { proposalId: id, scope: 'project', scopeId: projectId, slug: proposal.slug },
        })
        return result
      } catch (error) {
        if (sendContextError(reply, error)) return
        throw error
      }
    },
  )

  app.post(
    '/api/projects/:projectId/context/proposals/:id/reject',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const projectId = readProjectId(request, reply)
      if (projectId === null) return
      if (requireProjectOwnerOrAdmin(projects, request, reply, projectId) === null) return
      const id = readNoteId(reply, (request.params as { id?: string }).id)
      if (id === null) return
      const proposal = store.getProposal(id)
      if (proposal === null || proposal.scope !== 'project' || proposal.scopeId !== projectId) {
        return reply.code(404).send({ error: 'proposal_not_found' })
      }
      try {
        const decided = store.rejectProposal(id, request.user!.id)
        audit.record({
          kind: 'context.proposal.reject',
          actorId: request.user!.id,
          target: proposal.slug,
          detail: { proposalId: id, scope: 'project', scopeId: projectId, slug: proposal.slug },
        })
        return { proposal: decided }
      } catch (error) {
        if (sendContextError(reply, error)) return
        throw error
      }
    },
  )

  // ---- 管理台（/api/admin 由全局守卫做 admin + CSRF） ----------------------------

  app.get('/api/admin/context/notes', async (request, reply) => {
    const query = request.query as
      | { scope?: string; scopeId?: string; includeArchived?: string }
      | undefined
    const includeArchived = query?.includeArchived === '1' || query?.includeArchived === 'true'
    if (query?.scope === undefined || query.scope === '') {
      return { notes: store.listAll({ includeArchived }) }
    }
    if (!isContextScope(query.scope)) return reply.code(400).send({ error: 'invalid_scope' })
    const scopeId = readScopeId(query.scopeId, query.scope)
    if (scopeId === null) return reply.code(400).send({ error: 'invalid_scope_id' })
    return { notes: store.list(query.scope, scopeId, { includeArchived }) }
  })

  app.get('/api/admin/context/notes/:id/revisions', async (request, reply) => {
    const id = readNoteId(reply, (request.params as { id?: string }).id)
    if (id === null) return
    try {
      return { revisions: store.revisions(id) }
    } catch (error) {
      if (sendContextError(reply, error)) return
      throw error
    }
  })

  app.post('/api/admin/context/notes', async (request, reply) => {
    const user = request.user!
    const body = request.body as
      | { scope?: unknown; scopeId?: unknown; slug?: unknown; title?: unknown; body?: unknown; source?: unknown }
      | undefined
    if (!isContextScope(body?.scope)) return reply.code(400).send({ error: 'invalid_scope' })
    const scope = body.scope
    const scopeId = readScopeId(body?.scopeId, scope)
    if (scopeId === null) return reply.code(400).send({ error: 'invalid_scope_id' })
    try {
      const note = store.create({
        scope,
        scopeId,
        slug: body?.slug as string,
        title: body?.title as string,
        body: (body?.body ?? '') as string,
        source: body?.source === 'seed' ? 'seed' : 'manual',
      })
      audit.record({
        kind: 'context.note.create',
        actorId: user.id,
        target: note.slug,
        detail: { scope, scopeId, slug: note.slug, length: auditLength(note.body) },
      })
      return reply.code(201).send({ note })
    } catch (error) {
      if (sendContextError(reply, error)) return
      throw error
    }
  })

  app.put('/api/admin/context/notes/:id', async (request, reply) => {
    const user = request.user!
    const id = readNoteId(reply, (request.params as { id?: string }).id)
    if (id === null) return
    const body = request.body as { title?: unknown; body?: unknown } | undefined
    try {
      const note = store.update(id, {
        ...(body?.title === undefined ? {} : { title: body.title as string }),
        ...(body?.body === undefined ? {} : { body: body.body as string }),
      })
      audit.record({
        kind: 'context.note.update',
        actorId: user.id,
        target: note.slug,
        detail: {
          noteId: id,
          scope: note.scope,
          scopeId: note.scopeId,
          slug: note.slug,
          version: note.version,
          length: auditLength(note.body),
        },
      })
      return { note }
    } catch (error) {
      if (sendContextError(reply, error)) return
      throw error
    }
  })

  app.delete('/api/admin/context/notes/:id', async (request, reply) => {
    const user = request.user!
    const id = readNoteId(reply, (request.params as { id?: string }).id)
    if (id === null) return
    try {
      const note = store.archive(id)
      audit.record({
        kind: 'context.note.delete',
        actorId: user.id,
        target: note.slug,
        detail: { noteId: id, scope: note.scope, scopeId: note.scopeId, slug: note.slug },
      })
      return reply.code(204).send()
    } catch (error) {
      if (sendContextError(reply, error)) return
      throw error
    }
  })

  app.post('/api/admin/context/notes/:id/revert', async (request, reply) => {
    const user = request.user!
    const id = readNoteId(reply, (request.params as { id?: string }).id)
    if (id === null) return
    const body = request.body as { version?: unknown } | undefined
    try {
      const note = store.revert(id, Number(body?.version))
      audit.record({
        kind: 'context.note.revert',
        actorId: user.id,
        target: note.slug,
        detail: {
          noteId: id,
          scope: note.scope,
          scopeId: note.scopeId,
          slug: note.slug,
          fromVersion: Number(body?.version),
          version: note.version,
        },
      })
      return { note }
    } catch (error) {
      if (sendContextError(reply, error)) return
      throw error
    }
  })

  app.get('/api/admin/context/proposals', async (request, reply) => {
    const query = request.query as
      | { scope?: string; scopeId?: string; status?: string }
      | undefined
    try {
      const filter: { scope?: 'user' | 'project'; scopeId?: number; status?: 'pending' | 'applied' | 'rejected' } = {}
      if (query?.scope === 'user' || query?.scope === 'project') filter.scope = query.scope
      else if (query?.scope !== undefined && query.scope !== '') {
        return reply.code(400).send({ error: 'invalid_scope' })
      }
      if (query?.scopeId !== undefined && query.scopeId !== '') {
        const parsed = Number(query.scopeId)
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          return reply.code(400).send({ error: 'invalid_scope_id' })
        }
        filter.scopeId = parsed
      }
      if (query?.status === 'pending' || query?.status === 'applied' || query?.status === 'rejected') {
        filter.status = query.status
      }
      return { proposals: store.listProposals(filter) }
    } catch (error) {
      if (sendContextError(reply, error)) return
      throw error
    }
  })

  app.post('/api/admin/context/proposals/:id/apply', async (request, reply) => {
    const user = request.user!
    const id = readNoteId(reply, (request.params as { id?: string }).id)
    if (id === null) return
    try {
      const result = store.applyProposal(id, user.id)
      audit.record({
        kind: 'context.proposal.apply',
        actorId: user.id,
        target: result.proposal.slug,
        detail: {
          proposalId: id,
          scope: result.proposal.scope,
          scopeId: result.proposal.scopeId,
          slug: result.proposal.slug,
        },
      })
      return result
    } catch (error) {
      if (sendContextError(reply, error)) return
      throw error
    }
  })

  app.post('/api/admin/context/proposals/:id/reject', async (request, reply) => {
    const user = request.user!
    const id = readNoteId(reply, (request.params as { id?: string }).id)
    if (id === null) return
    try {
      const decided = store.rejectProposal(id, user.id)
      audit.record({
        kind: 'context.proposal.reject',
        actorId: user.id,
        target: decided.slug,
        detail: {
          proposalId: id,
          scope: decided.scope,
          scopeId: decided.scopeId,
          slug: decided.slug,
        },
      })
      return { proposal: decided }
    } catch (error) {
      if (sendContextError(reply, error)) return
      throw error
    }
  })

  app.get('/api/admin/context/lint', async () => ({
    findings: lintContext(store, { budget }),
  }))

  app.post(
    '/api/admin/context/export',
    withGate(deps.exportGate, 5, async (request) => {
      const user = request.user!
      const dir = deps.exportDir ?? DEFAULT_EXPORT_DIR
      const result = exportContext(store, dir, now)
      audit.record({
        kind: 'context.export',
        actorId: user.id,
        detail: { dir, notes: result.notes, files: result.files },
      })
      return result
    }),
  )
}
