import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  isKbArticleStatus,
  isKbScope,
  type KbArticleStatus,
} from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import { renderMarkdown } from '../kb/render.js'
import { KbStore, KbStoreError, type KbArticleRecord, type KbListQuery } from '../kb/store.js'
import { OrgStore } from '../org/store.js'
import type { ProjectStore } from '../projects/store.js'
import { csrfPreHandler } from './csrf.js'
import { requireGlobalAdmin, requireProjectAccess } from './project-auth.js'

export interface KbRouteDeps {
  store: KbStore
  projects: ProjectStore
  org: OrgStore
  audit: AuditLog
  now?: () => Date
}

const ARTICLE_ID_RE = /^[1-9]\d{0,9}$/

/** 把域错误映射成稳定的 HTTP 响应；不是域错误时返回 false 交给框架。 */
function sendKbError(reply: FastifyReply, error: unknown): boolean {
  if (!(error instanceof KbStoreError)) return false
  switch (error.code) {
    case 'article_not_found':
    case 'revision_not_found':
    case 'category_not_found':
      reply.code(404).send({ error: error.code })
      return true
    case 'category_exists':
    case 'article_archived':
      reply.code(409).send({ error: error.code })
      return true
    default:
      reply.code(400).send({ error: error.code })
      return true
  }
}

function readArticleId(reply: FastifyReply, raw: string | undefined): number | null {
  if (raw === undefined || !ARTICLE_ID_RE.test(raw)) {
    reply.code(404).send({ error: 'article_not_found' })
    return null
  }
  return Number(raw)
}

function readIdParam(reply: FastifyReply, raw: string | undefined, code: string): number | null {
  if (raw === undefined || !ARTICLE_ID_RE.test(raw)) {
    reply.code(404).send({ error: code })
    return null
  }
  return Number(raw)
}

function parseOptionalPositiveInt(value: unknown): number | undefined | null {
  if (value === undefined || value === '') return undefined
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null
  return parsed
}

function parseLimitOffset(query: Record<string, string | undefined>): {
  limit?: number
  offset?: number
} {
  const result: { limit?: number; offset?: number } = {}
  const limit = parseOptionalPositiveInt(query.limit)
  if (limit !== undefined && limit !== null) result.limit = limit
  const offset = parseOptionalPositiveInt(query.offset)
  if (offset !== undefined && offset !== null) result.offset = offset
  return result
}

interface KbUser {
  id: number
  roleId: number
}

/** 项目成员（含 owner/admin）；非成员返回 null——调用方一律回 404 防枚举。 */
function projectAccessOf(
  projects: ProjectStore,
  user: KbUser,
  projectId: number | null,
): 'admin' | 'owner' | 'member' | null {
  if (projectId === null) return null
  return projects.accessFor(user.id, projectId)
}

/**
 * 文章级管理权（编辑/发布/归档/看历史）。读权限另有口径：
 * 群组文章的读是「上级单元向下广播」，管理是「manager 向下覆盖」，
 * 两者方向相反，因此管理权只认本人角色，不认广播可见性。
 */
function canManageArticle(
  projects: ProjectStore,
  org: OrgStore,
  user: KbUser,
  article: KbArticleRecord,
): boolean {
  if (projects.isAdmin(user.id)) return true
  switch (article.scope) {
    case 'tenant':
      return false
    case 'project': {
      const access = projectAccessOf(projects, user, article.projectId)
      return access === 'owner' || access === 'admin'
    }
    case 'group':
      return article.orgUnitId !== null && org.orgRole(user.id, article.orgUnitId) === 'manager'
    case 'user':
      return article.ownerUserId === user.id
  }
}

/**
 * 写操作前的文章级授权：
 * - tenant：仅全局管理员（403）；
 * - project：owner/admin 可写；非成员按不存在处理（404），成员但角色不足 403；
 * - group：单元 manager 或全局管理员；能读但管不了的 403，读不到的 404；
 * - user：仅本人（与全局管理员），其他人一律 404。
 */
function authorizeArticleWrite(
  store: KbStore,
  projects: ProjectStore,
  org: OrgStore,
  request: FastifyRequest,
  reply: FastifyReply,
  article: KbArticleRecord,
): boolean {
  const user = request.user!
  if (projects.isAdmin(user.id)) return true
  switch (article.scope) {
    case 'tenant':
      reply.code(403).send({ error: 'forbidden' })
      return false
    case 'project': {
      const access = projectAccessOf(projects, user, article.projectId)
      if (access === null) {
        reply.code(404).send({ error: 'article_not_found' })
        return false
      }
      if (access !== 'owner' && access !== 'admin') {
        reply.code(403).send({ error: 'forbidden' })
        return false
      }
      return true
    }
    case 'group': {
      const role =
        article.orgUnitId === null ? null : org.orgRole(user.id, article.orgUnitId)
      if (role === 'manager') return true
      const visible = store.visibleTo({ userId: user.id, isAdmin: false }, article)
      if (visible) {
        reply.code(403).send({ error: 'forbidden' })
        return false
      }
      reply.code(404).send({ error: 'article_not_found' })
      return false
    }
    case 'user':
      if (article.ownerUserId === user.id) return true
      reply.code(404).send({ error: 'article_not_found' })
      return false
  }
}

function readBodyFields(body: unknown): {
  title?: unknown
  summary?: unknown
  body?: unknown
  tags?: unknown
  categoryId?: unknown
} {
  const source = (body ?? {}) as Record<string, unknown>
  const result: {
    title?: unknown
    summary?: unknown
    body?: unknown
    tags?: unknown
    categoryId?: unknown
  } = {}
  if ('title' in source) result.title = source.title
  if ('summary' in source) result.summary = source.summary
  if ('body' in source) result.body = source.body
  if ('tags' in source) result.tags = source.tags
  if ('categoryId' in source) result.categoryId = source.categoryId
  return result
}

/**
 * 知识库路由：
 *   /api/kb/*            登录用户（浏览、搜索、阅读；写操作按四级 scope 授权 + CSRF）
 *   /api/admin/kb/*      全局管理员（管理视图与分类维护；全局守卫已含 admin + CSRF）
 *
 * 可见性四条铁律：tenant 所有登录用户可读；项目文章仅成员可读、非成员 404；
 * 群组文章对任职单元位于文章单元之下（含同级）的成员可见，祖先 manager 另可管理；
 * 用户文章仅本人（与全局管理员）。草稿/归档只有管理者能看见。审计只记
 * id/scope/归属键/标题/长度/变更字段，绝不记正文。
 */
export function registerKbRoutes(app: FastifyInstance, deps: KbRouteDeps): void {
  const { store, projects, org, audit } = deps
  const now = deps.now ?? (() => new Date())

  const viewerOf = (request: FastifyRequest): { userId: number; isAdmin: boolean } => ({
    userId: request.user!.id,
    isAdmin: projects.isAdmin(request.user!.id),
  })

  // ---- 浏览 -------------------------------------------------------------------

  app.get('/api/kb/categories', async (request) => ({
    categories: store.listCategories(viewerOf(request)),
  }))

  app.get('/api/kb/articles', async (request, reply) => {
    const user = request.user!
    const query = request.query as Record<string, string | undefined>
    const listQuery: KbListQuery = { ...parseLimitOffset(query) }

    if (query.q !== undefined && query.q !== '') listQuery.q = query.q
    if (query.tag !== undefined && query.tag !== '') listQuery.tag = query.tag
    const categoryId = parseOptionalPositiveInt(query.categoryId)
    if (categoryId === null) return reply.code(400).send({ error: 'invalid_category' })
    if (categoryId !== undefined) listQuery.categoryId = categoryId

    if (query.scope !== undefined && query.scope !== '') {
      if (!isKbScope(query.scope)) return reply.code(400).send({ error: 'invalid_scope' })
      listQuery.scope = query.scope
    }
    // 组织单元本身对所有登录用户可见（/api/org/tree），按单元过滤无需额外授权；
    // 行级可见性仍由 store 的 scope 条件收窄。
    const orgUnitId = parseOptionalPositiveInt(query.orgUnitId)
    if (orgUnitId === null) return reply.code(400).send({ error: 'invalid_request' })
    if (orgUnitId !== undefined) listQuery.orgUnitId = orgUnitId

    // 管理视图（含草稿/归档）只对「该项目 owner/admin」或「该单元 manager」开放。
    const wantsAllStatuses =
      query.includeAllStatuses === '1' || query.includeAllStatuses === 'true'

    const projectId = parseOptionalPositiveInt(query.projectId)
    if (projectId === null) return reply.code(404).send({ error: 'not_found' })
    if (projectId !== undefined) {
      const minRole = wantsAllStatuses ? 'owner' : 'member'
      if (requireProjectAccess(projects, request, reply, projectId, minRole) === null) return
      listQuery.projectId = projectId
    }
    if (wantsAllStatuses) {
      if (orgUnitId !== undefined && !projects.isAdmin(user.id)) {
        if (org.orgRole(user.id, orgUnitId) !== 'manager') {
          return reply.code(403).send({ error: 'forbidden' })
        }
      }
      if (orgUnitId === undefined && projectId === undefined) {
        return reply.code(400).send({ error: 'invalid_request' })
      }
      listQuery.includeAllStatuses = true
    }

    try {
      const result = store.list({ userId: user.id, isAdmin: projects.isAdmin(user.id) }, listQuery)
      return result
    } catch (error) {
      if (sendKbError(reply, error)) return
      throw error
    }
  })

  /** 「我的」：本人用户级文章，含草稿与归档（仅本人可见）。 */
  app.get('/api/kb/mine', async (request, reply) => {
    const user = request.user!
    const query = request.query as Record<string, string | undefined>
    const listQuery: KbListQuery = {
      scope: 'user',
      ownerUserId: user.id,
      includeAllStatuses: true,
      ...parseLimitOffset(query),
    }
    if (query.q !== undefined && query.q !== '') listQuery.q = query.q
    if (query.tag !== undefined && query.tag !== '') listQuery.tag = query.tag
    const categoryId = parseOptionalPositiveInt(query.categoryId)
    if (categoryId === null) return reply.code(400).send({ error: 'invalid_category' })
    if (categoryId !== undefined) listQuery.categoryId = categoryId
    try {
      return store.list(viewerOf(request), listQuery)
    } catch (error) {
      if (sendKbError(reply, error)) return
      throw error
    }
  })

  app.get('/api/kb/articles/:id', async (request, reply) => {
    const user = request.user!
    const id = readArticleId(reply, (request.params as { id?: string }).id)
    if (id === null) return
    const article = store.getArticle(id)
    if (article === null) return reply.code(404).send({ error: 'article_not_found' })

    const visible = store.visibleTo({ userId: user.id, isAdmin: projects.isAdmin(user.id) }, article)
    if (!visible) return reply.code(404).send({ error: 'article_not_found' })

    const canManage = canManageArticle(projects, org, user, article)
    if (article.status !== 'published' && !canManage) {
      return reply.code(404).send({ error: 'article_not_found' })
    }

    const detail = {
      ...article,
      bodyHtml: renderMarkdown(article.body),
      canManage,
    }
    return { article: detail }
  })

  // ---- 写（scope 授权 + CSRF） --------------------------------------------------

  app.post('/api/kb/articles', { preHandler: csrfPreHandler }, async (request, reply) => {
    const user = request.user!
    const body = (request.body ?? {}) as Record<string, unknown>
    const scope = body.scope
    if (!isKbScope(scope)) return reply.code(400).send({ error: 'invalid_scope' })

    let projectId: number | null = null
    let orgUnitId: number | null = null
    let ownerUserId: number | null = null
    if (scope === 'tenant') {
      if (!requireGlobalAdmin(projects, request, reply)) return
    } else if (scope === 'project') {
      const parsed = parseOptionalPositiveInt(body.projectId)
      if (parsed === null || parsed === undefined) {
        return reply.code(400).send({ error: 'invalid_scope' })
      }
      if (requireProjectAccess(projects, request, reply, parsed, 'owner') === null) return
      projectId = parsed
    } else if (scope === 'group') {
      const parsed = parseOptionalPositiveInt(body.orgUnitId)
      if (parsed === null || parsed === undefined) {
        return reply.code(400).send({ error: 'invalid_scope' })
      }
      if (!projects.isAdmin(user.id)) {
        const role = org.orgRole(user.id, parsed)
        if (role !== 'manager') {
          // 能读到该单元（下级成员）但管不了 → 403；毫无关系 → 404。
          const readable = store.canReadGroupUnit({ userId: user.id, isAdmin: false }, parsed)
          return readable
            ? reply.code(403).send({ error: 'forbidden' })
            : reply.code(404).send({ error: 'unit_not_found' })
        }
      }
      orgUnitId = parsed
    } else {
      // user：归属人只能是本人；管理员可显式代建（不传则也归本人）。
      const requested = parseOptionalPositiveInt(body.ownerUserId)
      if (requested === null) return reply.code(400).send({ error: 'invalid_scope' })
      if (requested !== undefined && requested !== user.id) {
        if (!projects.isAdmin(user.id)) return reply.code(403).send({ error: 'forbidden' })
        ownerUserId = requested
      } else {
        ownerUserId = user.id
      }
    }

    try {
      const article = store.create({
        title: body.title,
        summary: body.summary,
        body: body.body,
        tags: body.tags,
        scope,
        projectId,
        orgUnitId,
        ownerUserId,
        categoryId: body.categoryId,
        createdBy: user.id,
        now: now(),
      })
      audit.record({
        kind: 'kb.article.create',
        actorId: user.id,
        target: article.title,
        detail: {
          articleId: article.id,
          scope,
          projectId,
          orgUnitId,
          ownerUserId,
          title: article.title,
          bodyLength: article.body.length,
        },
      })
      return reply.code(201).send({ article })
    } catch (error) {
      if (sendKbError(reply, error)) return
      throw error
    }
  })

  app.patch(
    '/api/kb/articles/:id',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const user = request.user!
      const id = readArticleId(reply, (request.params as { id?: string }).id)
      if (id === null) return
      const article = store.getArticle(id)
      if (article === null) return reply.code(404).send({ error: 'article_not_found' })
      if (!authorizeArticleWrite(store, projects, org, request, reply, article)) return
      const fields = readBodyFields(request.body)
      try {
        const updated = store.update(id, fields, user.id, now())
        audit.record({
          kind: 'kb.article.update',
          actorId: user.id,
          target: updated.title,
          detail: {
            articleId: id,
            scope: updated.scope,
            projectId: updated.projectId,
            changedFields: Object.keys(fields),
            bodyLength: updated.body.length,
            version: updated.version,
          },
        })
        return { article: updated }
      } catch (error) {
        if (sendKbError(reply, error)) return
        throw error
      }
    },
  )

  app.get('/api/kb/articles/:id/revisions', async (request, reply) => {
    const id = readArticleId(reply, (request.params as { id?: string }).id)
    if (id === null) return
    const article = store.getArticle(id)
    if (article === null) return reply.code(404).send({ error: 'article_not_found' })
    if (!authorizeArticleWrite(store, projects, org, request, reply, article)) return
    return { revisions: store.revisions(id) }
  })

  const transition = (
    path: string,
    kind: string,
    action: (id: number, actorId: number, at: Date) => KbArticleRecord,
  ): void => {
    app.post(path, { preHandler: csrfPreHandler }, async (request, reply) => {
      const user = request.user!
      const id = readArticleId(reply, (request.params as { id?: string }).id)
      if (id === null) return
      const article = store.getArticle(id)
      if (article === null) return reply.code(404).send({ error: 'article_not_found' })
      if (!authorizeArticleWrite(store, projects, org, request, reply, article)) return
      try {
        const updated = action(id, user.id, now())
        audit.record({
          kind,
          actorId: user.id,
          target: updated.title,
          detail: {
            articleId: id,
            scope: updated.scope,
            projectId: updated.projectId,
            status: updated.status,
          },
        })
        return { article: updated }
      } catch (error) {
        if (sendKbError(reply, error)) return
        throw error
      }
    })
  }

  transition('/api/kb/articles/:id/publish', 'kb.article.publish', (id, actorId, at) =>
    store.publish(id, actorId, at),
  )
  transition('/api/kb/articles/:id/archive', 'kb.article.archive', (id, actorId, at) =>
    store.archive(id, actorId, at),
  )
  transition('/api/kb/articles/:id/restore', 'kb.article.restore', (id, actorId, at) =>
    store.restore(id, actorId, at),
  )

  app.post(
    '/api/kb/articles/:id/revert',
    { preHandler: csrfPreHandler },
    async (request, reply) => {
      const user = request.user!
      const id = readArticleId(reply, (request.params as { id?: string }).id)
      if (id === null) return
      const article = store.getArticle(id)
      if (article === null) return reply.code(404).send({ error: 'article_not_found' })
      if (!authorizeArticleWrite(store, projects, org, request, reply, article)) return
      const body = (request.body ?? {}) as { version?: unknown }
      const version = typeof body.version === 'number' ? body.version : Number(body.version)
      try {
        const updated = store.revert(id, version, user.id, now())
        audit.record({
          kind: 'kb.article.revert',
          actorId: user.id,
          target: updated.title,
          detail: {
            articleId: id,
            scope: updated.scope,
            projectId: updated.projectId,
            fromVersion: version,
            version: updated.version,
          },
        })
        return { article: updated }
      } catch (error) {
        if (sendKbError(reply, error)) return
        throw error
      }
    },
  )

  // ---- 管理台（/api/admin 由全局守卫做 admin + CSRF） ----------------------------

  app.get('/api/admin/kb/articles', async (request, reply) => {
    const query = request.query as Record<string, string | undefined>
    const listQuery: KbListQuery = {
      includeAllStatuses: true,
      ...parseLimitOffset(query),
    }
    if (query.q !== undefined && query.q !== '') listQuery.q = query.q
    if (query.tag !== undefined && query.tag !== '') listQuery.tag = query.tag
    const categoryId = parseOptionalPositiveInt(query.categoryId)
    if (categoryId === null) return reply.code(400).send({ error: 'invalid_category' })
    if (categoryId !== undefined) listQuery.categoryId = categoryId
    if (query.scope !== undefined && query.scope !== '') {
      if (!isKbScope(query.scope)) return reply.code(400).send({ error: 'invalid_scope' })
      listQuery.scope = query.scope
    }
    const orgUnitId = parseOptionalPositiveInt(query.orgUnitId)
    if (orgUnitId === null) return reply.code(400).send({ error: 'invalid_request' })
    if (orgUnitId !== undefined) listQuery.orgUnitId = orgUnitId
    const projectId = parseOptionalPositiveInt(query.projectId)
    if (projectId === null) return reply.code(400).send({ error: 'invalid_request' })
    if (projectId !== undefined) listQuery.projectId = projectId
    if (query.status !== undefined && query.status !== '') {
      if (!isKbArticleStatus(query.status)) {
        return reply.code(400).send({ error: 'invalid_status' })
      }
      listQuery.status = query.status as KbArticleStatus
    }
    try {
      return store.list({ userId: request.user!.id, isAdmin: true }, listQuery)
    } catch (error) {
      if (sendKbError(reply, error)) return
      throw error
    }
  })

  app.post('/api/admin/kb/categories', async (request, reply) => {
    const user = request.user!
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      const category = store.createCategory(
        {
          slug: body.slug,
          name: body.name,
          description: body.description,
          sortOrder: body.sortOrder,
        },
        now(),
      )
      audit.record({
        kind: 'kb.category.create',
        actorId: user.id,
        target: category.slug,
        detail: { categoryId: category.id, slug: category.slug, name: category.name },
      })
      return reply.code(201).send({ category })
    } catch (error) {
      if (sendKbError(reply, error)) return
      throw error
    }
  })

  app.patch('/api/admin/kb/categories/:id', async (request, reply) => {
    const user = request.user!
    const id = readIdParam(reply, (request.params as { id?: string }).id, 'category_not_found')
    if (id === null) return
    const body = (request.body ?? {}) as Record<string, unknown>
    const patch: {
      slug?: unknown
      name?: unknown
      description?: unknown
      sortOrder?: unknown
    } = {}
    for (const key of ['slug', 'name', 'description', 'sortOrder'] as const) {
      if (key in body) patch[key] = body[key]
    }
    try {
      const category = store.updateCategory(id, patch, now())
      audit.record({
        kind: 'kb.category.update',
        actorId: user.id,
        target: category.slug,
        detail: {
          categoryId: id,
          changedFields: Object.keys(patch),
          slug: category.slug,
        },
      })
      return { category }
    } catch (error) {
      if (sendKbError(reply, error)) return
      throw error
    }
  })
}
