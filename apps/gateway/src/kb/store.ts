import type { Database } from 'better-sqlite3'
import {
  KB_BODY_MAX,
  KB_CATEGORY_DESCRIPTION_MAX,
  KB_CATEGORY_NAME_MAX,
  KB_CATEGORY_SLUG_PATTERN,
  KB_SEARCH_QUERY_MAX,
  KB_SUMMARY_MAX,
  KB_TAG_MAX,
  KB_TAGS_MAX,
  KB_TITLE_MAX,
  isKbArticleStatus,
  isKbScope,
  type KbArticleRevisionSummary,
  type KbArticleStatus,
  type KbArticleSummary,
  type KbCategory,
  type KbScope,
} from '@hundred-artisans/shared'
import {
  FTS_MIN_QUERY_LENGTH,
  escapeFtsQuery,
  escapeLike,
  setupKbSearch,
  type KbSearchIndex,
} from './search.js'

/**
 * 知识库存储层。
 *
 * 可见性在 SQL 里收窄（四级范围）：
 * - tenant：所有登录用户；
 * - project：项目成员；
 * - group：组织单元成员——任职单元是文章单元的「后代或同级」时可见，即
 *   上级单元发布的内容向下覆盖；此外文章单元祖先上的 manager 也能看到
 *   （与 OrgStore.orgRole 的祖先覆盖语义一致）；
 * - user：仅 owner_user_id 本人（与全局管理员）。
 * 管理视图另行放行全部状态。版本历史采用「先存旧版、再改正文」的顺序，
 * 回滚 = 以历史版本写入新版本；每篇保留最近 50 个版本。导入器的幂等键是
 * `import_source + import_path`，`content_hash` 相同则跳过。
 */

export type KbStoreErrorCode =
  | 'invalid_title'
  | 'invalid_summary'
  | 'invalid_body'
  | 'invalid_tags'
  | 'invalid_query'
  | 'invalid_category'
  | 'invalid_scope'
  | 'invalid_sort_order'
  | 'article_not_found'
  | 'revision_not_found'
  | 'category_not_found'
  | 'category_exists'
  | 'article_archived'

export class KbStoreError extends Error {
  constructor(readonly code: KbStoreErrorCode) {
    super(code)
    this.name = 'KbStoreError'
  }
}

export interface KbViewer {
  userId: number
  isAdmin: boolean
}

export interface KbListQuery {
  q?: string
  categoryId?: number
  scope?: KbScope
  projectId?: number
  orgUnitId?: number
  ownerUserId?: number
  tag?: string
  /** 单状态过滤；缺省只看已发布。 */
  status?: KbArticleStatus
  /** 管理视图：不过滤状态。 */
  includeAllStatuses?: boolean
  limit?: number
  offset?: number
}

export interface KbArticleRecord extends KbArticleSummary {
  body: string
}

export interface KbCreateInput {
  title: unknown
  summary?: unknown
  body?: unknown
  tags?: unknown
  scope: unknown
  projectId?: unknown
  orgUnitId?: unknown
  ownerUserId?: unknown
  categoryId?: unknown
  createdBy: number | null
  now: Date
  importSource?: string | null
  importPath?: string | null
  contentHash?: string | null
}

export interface KbUpdateInput {
  title?: unknown
  summary?: unknown
  body?: unknown
  tags?: unknown
  categoryId?: unknown
}

export interface KbImportInput {
  source: string
  path: string
  title: string
  summary: string
  body: string
  tags: string[]
  categoryId: number | null
  scope: KbScope
  projectId: number | null
  orgUnitId: number | null
  ownerUserId: number | null
  contentHash: string
  /** true 时导入即发布；false 保持草稿（已有文章保持原状态）。 */
  publish: boolean
  actorId: number | null
  now: Date
}

export interface KbImportResult {
  articleId: number
  action: 'created' | 'updated' | 'skipped'
}

/** 导入器 dry-run / 幂等判定所需的最小引用（不读正文）。 */
export interface KbImportRef {
  articleId: number
  status: KbArticleStatus
  contentHash: string | null
}

export interface KbCategoryInput {
  slug?: unknown
  name?: unknown
  description?: unknown
  sortOrder?: unknown
}

interface CategoryRow {
  id: number
  slug: string
  name: string
  description: string
  sort_order: number
  created_at: string
  updated_at: string
  article_count?: number
}

interface ArticleRow {
  id: number
  category_id: number | null
  title: string
  summary: string
  body: string
  tags_json: string
  scope: string
  project_id: number | null
  org_unit_id: number | null
  owner_user_id: number | null
  status: string
  version: number
  import_source: string | null
  import_path: string | null
  content_hash: string | null
  created_by: number | null
  updated_by: number | null
  created_at: string
  updated_at: string
  published_at: string | null
  project_name: string | null
  org_unit_name: string | null
  owner_username: string | null
  category_name: string | null
  created_by_username: string | null
  snippet?: string | null
}

interface RevisionRow {
  id: number
  article_id: number
  version: number
  title: string
  summary: string
  status: string
  changed_by: number | null
  changed_by_username: string | null
  created_at: string
}

const CONTROL_RE = /[\u0000-\u001f\u007f]/
const CATEGORY_NAME_RE = /[\u0000-\u001f\u007f]/
const DEFAULT_LIMIT = 20
const MAX_LIMIT = 50
const REVISION_KEEP = 50

const ARTICLE_COLUMNS =
  'a.*, p.name as project_name, o.name as org_unit_name, ou.username as owner_username, c.name as category_name, u.username as created_by_username'
const ARTICLE_FROM = `
  from kb_articles a
  left join projects p on p.id = a.project_id
  left join org_units o on o.id = a.org_unit_id
  left join users ou on ou.id = a.owner_user_id
  left join kb_categories c on c.id = a.category_id
  left join users u on u.id = a.created_by
`

function normalizeText(value: unknown, field: KbStoreErrorCode, max: number): string {
  if (typeof value !== 'string') throw new KbStoreError(field)
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > max || CONTROL_RE.test(trimmed)) {
    throw new KbStoreError(field)
  }
  return trimmed
}

function normalizeBody(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string' || value.length > KB_BODY_MAX) {
    throw new KbStoreError('invalid_body')
  }
  return value
}

function normalizeSummary(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new KbStoreError('invalid_summary')
  const trimmed = value.trim()
  if (trimmed.length > KB_SUMMARY_MAX || CONTROL_RE.test(trimmed)) {
    throw new KbStoreError('invalid_summary')
  }
  return trimmed
}

/** 标签：去重保序，每个 1–20 字符，最多 10 个。 */
function normalizeTags(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > KB_TAGS_MAX) {
    throw new KbStoreError('invalid_tags')
  }
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') throw new KbStoreError('invalid_tags')
    const tag = item.trim()
    if (tag.length === 0 || tag.length > KB_TAG_MAX || CONTROL_RE.test(tag)) {
      throw new KbStoreError('invalid_tags')
    }
    if (!result.includes(tag)) result.push(tag)
  }
  return result
}

function parseTags(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return []
  }
}

function normalizeIdentifier(value: unknown, field: KbStoreErrorCode): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new KbStoreError(field)
  }
  return value
}

function toSummary(row: ArticleRow): KbArticleSummary {
  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    tags: parseTags(row.tags_json),
    scope: (isKbScope(row.scope) ? row.scope : 'tenant') as KbScope,
    projectId: row.project_id,
    projectName: row.project_name,
    orgUnitId: row.org_unit_id,
    orgUnitName: row.org_unit_name,
    ownerUserId: row.owner_user_id,
    ownerUsername: row.owner_username,
    categoryId: row.category_id,
    categoryName: row.category_name,
    status: (isKbArticleStatus(row.status) ? row.status : 'draft') as KbArticleStatus,
    version: row.version,
    importSource: row.import_source,
    createdBy: row.created_by,
    createdByUsername: row.created_by_username,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedAt: row.published_at,
    ...(row.snippet === undefined || row.snippet === null ? {} : { snippet: row.snippet }),
  }
}

function toRecord(row: ArticleRow): KbArticleRecord {
  return { ...toSummary(row), body: row.body }
}

function toCategory(row: CategoryRow): KbCategory {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    sortOrder: row.sort_order,
    articleCount: row.article_count ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export class KbStore {
  readonly #db: Database
  readonly #search: KbSearchIndex

  constructor(db: Database, options: { fts?: boolean } = {}) {
    this.#db = db
    this.#search =
      options.fts === undefined
        ? setupKbSearch(db)
        : setupKbSearch(db, { disable: !options.fts })
  }

  /** 搜索是否走 FTS5；false 时所有查询（含 1–2 字）统一 LIKE。 */
  get searchIndex(): KbSearchIndex {
    return this.#search
  }

  // ---- 分类 -------------------------------------------------------------------

  listCategories(viewer: KbViewer): KbCategory[] {
    const visibility = this.#visibility(viewer)
    const rows = this.#db
      .prepare(
        `select c.*, (
           select count(*) from kb_articles a
           where a.category_id = c.id and a.status = 'published' and ${visibility.sql}
         ) as article_count
         from kb_categories c
         order by c.sort_order, c.name collate nocase, c.id`,
      )
      .all(...visibility.params) as CategoryRow[]
    return rows.map(toCategory)
  }

  getCategory(id: number): KbCategory | null {
    const row = this.#db.prepare('select * from kb_categories where id = ?').get(id) as
      | CategoryRow
      | undefined
    return row === undefined ? null : toCategory(row)
  }

  getCategoryBySlug(slug: string): KbCategory | null {
    const row = this.#db.prepare('select * from kb_categories where slug = ?').get(slug) as
      | CategoryRow
      | undefined
    return row === undefined ? null : toCategory(row)
  }

  createCategory(input: KbCategoryInput, now: Date): KbCategory {
    const slug = this.#normalizeSlug(input.slug)
    const name = normalizeCategoryName(input.name)
    const description = normalizeCategoryDescription(input.description)
    const sortOrder = normalizeSortOrder(input.sortOrder)
    const timestamp = now.toISOString()
    try {
      const result = this.#db
        .prepare(
          `insert into kb_categories (slug, name, description, sort_order, created_at, updated_at)
           values (?, ?, ?, ?, ?, ?)`,
        )
        .run(slug, name, description, sortOrder, timestamp, timestamp)
      const created = this.getCategory(Number(result.lastInsertRowid))
      if (created === null) throw new Error('category insert did not return a row')
      return created
    } catch (error) {
      if (isUniqueViolation(error)) throw new KbStoreError('category_exists')
      throw error
    }
  }

  updateCategory(id: number, input: KbCategoryInput, now: Date): KbCategory {
    const current = this.#db.prepare('select * from kb_categories where id = ?').get(id) as
      | CategoryRow
      | undefined
    if (current === undefined) throw new KbStoreError('category_not_found')
    const slug = input.slug === undefined ? current.slug : this.#normalizeSlug(input.slug)
    const name = input.name === undefined ? current.name : normalizeCategoryName(input.name)
    const description =
      input.description === undefined
        ? current.description
        : normalizeCategoryDescription(input.description)
    const sortOrder =
      input.sortOrder === undefined ? current.sort_order : normalizeSortOrder(input.sortOrder)
    try {
      this.#db
        .prepare(
          `update kb_categories set slug = ?, name = ?, description = ?, sort_order = ?, updated_at = ?
           where id = ?`,
        )
        .run(slug, name, description, sortOrder, now.toISOString(), id)
    } catch (error) {
      if (isUniqueViolation(error)) throw new KbStoreError('category_exists')
      throw error
    }
    const updated = this.getCategory(id)
    if (updated === null) throw new KbStoreError('category_not_found')
    return updated
  }

  // ---- 文章 -------------------------------------------------------------------

  list(viewer: KbViewer, query: KbListQuery = {}): {
    articles: KbArticleSummary[]
    total: number
    limit: number
    offset: number
  } {
    const limit = clampInt(query.limit, DEFAULT_LIMIT, 1, MAX_LIMIT)
    const offset = clampInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER)
    const visibility = this.#visibility(viewer)
    const where: string[] = [visibility.sql]
    const whereParams: Array<string | number> = [...visibility.params]

    if (query.includeAllStatuses !== true) {
      where.push('a.status = ?')
      whereParams.push(query.status ?? 'published')
    } else if (query.status !== undefined) {
      where.push('a.status = ?')
      whereParams.push(query.status)
    }
    if (query.categoryId !== undefined) {
      where.push('a.category_id = ?')
      whereParams.push(query.categoryId)
    }
    if (query.scope !== undefined) {
      where.push('a.scope = ?')
      whereParams.push(query.scope)
    }
    if (query.projectId !== undefined) {
      where.push('a.project_id = ?')
      whereParams.push(query.projectId)
    }
    if (query.orgUnitId !== undefined) {
      where.push('a.org_unit_id = ?')
      whereParams.push(query.orgUnitId)
    }
    if (query.ownerUserId !== undefined) {
      where.push('a.owner_user_id = ?')
      whereParams.push(query.ownerUserId)
    }
    if (query.tag !== undefined && query.tag !== '') {
      where.push("a.tags_json like ? escape '\\'")
      whereParams.push(`%"${escapeLike(query.tag)}"%`)
    }

    const q = typeof query.q === 'string' ? query.q.trim() : ''
    if (q.length > KB_SEARCH_QUERY_MAX) throw new KbStoreError('invalid_query')

    let from = ARTICLE_FROM
    let orderBy = 'a.updated_at desc, a.id desc'
    let snippetColumn = ''

    if (q !== '') {
      if (this.#search.available && q.length >= FTS_MIN_QUERY_LENGTH) {
        from = `
          from kb_articles_fts
          join kb_articles a on a.id = kb_articles_fts.rowid
          left join projects p on p.id = a.project_id
          left join org_units o on o.id = a.org_unit_id
          left join users ou on ou.id = a.owner_user_id
          left join kb_categories c on c.id = a.category_id
          left join users u on u.id = a.created_by
        `
        where.push('kb_articles_fts match ?')
        whereParams.push(escapeFtsQuery(q))
        snippetColumn = ", snippet(kb_articles_fts, -1, '', '', '…', 24) as snippet"
        orderBy = 'bm25(kb_articles_fts), a.updated_at desc, a.id desc'
      } else {
        const pattern = `%${escapeLike(q)}%`
        where.push(
          "(a.title like ? escape '\\' or a.summary like ? escape '\\' or a.body like ? escape '\\' or a.tags_json like ? escape '\\')",
        )
        whereParams.push(pattern, pattern, pattern, pattern)
      }
    }

    const whereSql = where.join(' and ')
    const rows = this.#db
      .prepare(
        `select ${ARTICLE_COLUMNS}${snippetColumn} ${from} where ${whereSql} order by ${orderBy} limit ? offset ?`,
      )
      .all(...whereParams, limit, offset) as ArticleRow[]
    const countRow = this.#db
      .prepare(`select count(*) as count ${from} where ${whereSql}`)
      .get(...whereParams) as { count: number }
    return { articles: rows.map(toSummary), total: countRow.count, limit, offset }
  }

  getArticle(id: number): KbArticleRecord | null {
    const row = this.#db
      .prepare(`select ${ARTICLE_COLUMNS} ${ARTICLE_FROM} where a.id = ?`)
      .get(id) as ArticleRow | undefined
    return row === undefined ? null : toRecord(row)
  }

  /**
   * 与列表 SQL 同口径的单篇可见性判定（详情与写授权用），
   * 避免路由层重新推导四级规则而与列表分叉。
   */
  visibleTo(viewer: KbViewer, article: KbArticleSummary): boolean {
    if (viewer.isAdmin) return true
    switch (article.scope) {
      case 'tenant':
        return true
      case 'project':
        return (
          article.projectId !== null &&
          this.#db
            .prepare('select 1 from project_members where project_id = ? and user_id = ?')
            .get(article.projectId, viewer.userId) !== undefined
        )
      case 'user':
        return article.ownerUserId === viewer.userId
      case 'group':
        return article.orgUnitId !== null && this.canReadGroupUnit(viewer, article.orgUnitId)
    }
  }

  /**
   * 单元层读覆盖：本人任职单元位于该单元之下（含同级，上级内容向下广播），
   * 或本人是该单元或其祖先的 manager（向下覆盖）。与群组可见性 SQL 同口径。
   */
  canReadGroupUnit(viewer: KbViewer, orgUnitId: number): boolean {
    if (viewer.isAdmin) return true
    const now = new Date().toISOString()
    const row = this.#db
      .prepare(
        `select 1
           from org_units target
           join org_units mu on mu.status = 'active'
           join user_org_memberships m on m.org_unit_id = mu.id
          where target.id = ?
            and m.user_id = ?
            and m.effective_from <= ?
            and (m.effective_to is null or m.effective_to > ?)
            and (
              mu.path like target.path || '%'
              or (m.role = 'manager' and target.path like mu.path || '%')
            )
          limit 1`,
      )
      .get(orgUnitId, viewer.userId, now, now)
    return row !== undefined
  }

  create(input: KbCreateInput): KbArticleRecord {
    const scope = this.#normalizeScope(input.scope, input)
    const title = normalizeText(input.title, 'invalid_title', KB_TITLE_MAX)
    const summary = normalizeSummary(input.summary)
    const body = normalizeBody(input.body)
    const tags = normalizeTags(input.tags)
    const categoryId = this.#normalizeCategoryId(input.categoryId)
    const timestamp = input.now.toISOString()
    const result = this.#db
      .prepare(
        `insert into kb_articles
           (category_id, title, summary, body, tags_json, scope, project_id, org_unit_id, owner_user_id,
            status, version, import_source, import_path, content_hash, created_by, updated_by, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        categoryId,
        title,
        summary,
        body,
        JSON.stringify(tags),
        scope.scope,
        scope.projectId,
        scope.orgUnitId,
        scope.ownerUserId,
        input.importSource ?? null,
        input.importPath ?? null,
        input.contentHash ?? null,
        input.createdBy,
        input.createdBy,
        timestamp,
        timestamp,
      )
    const created = this.getArticle(Number(result.lastInsertRowid))
    if (created === null) throw new Error('article insert did not return a row')
    return created
  }

  update(id: number, input: KbUpdateInput, actorId: number | null, now: Date): KbArticleRecord {
    const current = this.#getRow(id)
    if (current === null) throw new KbStoreError('article_not_found')
    if (current.status === 'archived') throw new KbStoreError('article_archived')

    const next = {
      title: input.title === undefined ? current.title : normalizeText(input.title, 'invalid_title', KB_TITLE_MAX),
      summary: input.summary === undefined ? current.summary : normalizeSummary(input.summary),
      body: input.body === undefined ? current.body : normalizeBody(input.body),
      tags: input.tags === undefined ? parseTags(current.tags_json) : normalizeTags(input.tags),
      categoryId:
        input.categoryId === undefined
          ? current.category_id
          : this.#normalizeCategoryId(input.categoryId),
    }
    const tagsChanged = next.tags.join('\u0000') !== parseTags(current.tags_json).join('\u0000')
    const changed =
      next.title !== current.title ||
      next.summary !== current.summary ||
      next.body !== current.body ||
      tagsChanged ||
      next.categoryId !== current.category_id
    if (!changed) return toRecord(current)

    this.#db.transaction(() => {
      this.#insertRevision(current, actorId, now)
      this.#db
        .prepare(
          `update kb_articles
             set title = ?, summary = ?, body = ?, tags_json = ?, category_id = ?,
                 version = version + 1, updated_by = ?, updated_at = ?
           where id = ?`,
        )
        .run(
          next.title,
          next.summary,
          next.body,
          JSON.stringify(next.tags),
          next.categoryId,
          actorId,
          now.toISOString(),
          id,
        )
      this.#pruneRevisions(id)
    })()
    const updated = this.getArticle(id)
    if (updated === null) throw new KbStoreError('article_not_found')
    return updated
  }

  publish(id: number, actorId: number | null, now: Date): KbArticleRecord {
    const current = this.#getRow(id)
    if (current === null) throw new KbStoreError('article_not_found')
    if (current.status === 'archived') throw new KbStoreError('article_archived')
    if (current.status === 'published') return toRecord(current)
    const timestamp = now.toISOString()
    this.#db
      .prepare(
        `update kb_articles
           set status = 'published', published_at = coalesce(published_at, ?), updated_at = ?, updated_by = ?
         where id = ?`,
      )
      .run(timestamp, timestamp, actorId, id)
    const updated = this.getArticle(id)
    if (updated === null) throw new KbStoreError('article_not_found')
    return updated
  }

  archive(id: number, actorId: number | null, now: Date): KbArticleRecord {
    const current = this.#getRow(id)
    if (current === null) throw new KbStoreError('article_not_found')
    if (current.status === 'archived') return toRecord(current)
    this.#db
      .prepare("update kb_articles set status = 'archived', updated_at = ?, updated_by = ? where id = ?")
      .run(now.toISOString(), actorId, id)
    const updated = this.getArticle(id)
    if (updated === null) throw new KbStoreError('article_not_found')
    return updated
  }

  /** 归档 → 草稿。恢复后需重新发布才会重新出现在阅读列表。 */
  restore(id: number, actorId: number | null, now: Date): KbArticleRecord {
    const current = this.#getRow(id)
    if (current === null) throw new KbStoreError('article_not_found')
    if (current.status !== 'archived') return toRecord(current)
    this.#db
      .prepare("update kb_articles set status = 'draft', updated_at = ?, updated_by = ? where id = ?")
      .run(now.toISOString(), actorId, id)
    const updated = this.getArticle(id)
    if (updated === null) throw new KbStoreError('article_not_found')
    return updated
  }

  revisions(id: number): KbArticleRevisionSummary[] {
    const rows = this.#db
      .prepare(
        `select r.id, r.article_id, r.version, r.title, r.summary, r.status,
                r.changed_by, u.username as changed_by_username, r.created_at
           from kb_article_revisions r
           left join users u on u.id = r.changed_by
          where r.article_id = ?
          order by r.version desc`,
      )
      .all(id) as RevisionRow[]
    return rows.map((row) => ({
      id: row.id,
      articleId: row.article_id,
      version: row.version,
      title: row.title,
      summary: row.summary,
      status: (isKbArticleStatus(row.status) ? row.status : 'draft') as KbArticleStatus,
      changedBy: row.changed_by,
      changedByUsername: row.changed_by_username,
      createdAt: row.created_at,
    }))
  }

  /** 回滚到指定版本：以历史内容写一个新版本（历史本身不变）。 */
  revert(id: number, version: number, actorId: number | null, now: Date): KbArticleRecord {
    const current = this.#getRow(id)
    if (current === null) throw new KbStoreError('article_not_found')
    if (current.status === 'archived') throw new KbStoreError('article_archived')
    if (!Number.isSafeInteger(version) || version <= 0) {
      throw new KbStoreError('revision_not_found')
    }
    const revision = this.#db
      .prepare('select * from kb_article_revisions where article_id = ? and version = ?')
      .get(id, version) as
      | {
          title: string
          summary: string
          body: string
          tags_json: string
        }
      | undefined
    if (revision === undefined) throw new KbStoreError('revision_not_found')

    this.#db.transaction(() => {
      this.#insertRevision(current, actorId, now)
      this.#db
        .prepare(
          `update kb_articles
             set title = ?, summary = ?, body = ?, tags_json = ?,
                 version = version + 1, updated_by = ?, updated_at = ?
           where id = ?`,
        )
        .run(
          revision.title,
          revision.summary,
          revision.body,
          revision.tags_json,
          actorId,
          now.toISOString(),
          id,
        )
      this.#pruneRevisions(id)
    })()
    const updated = this.getArticle(id)
    if (updated === null) throw new KbStoreError('article_not_found')
    return updated
  }

  // ---- 导入 -------------------------------------------------------------------

  /** 按幂等键查已有文章：dry-run 预判 created/updated/skipped 用，不返回正文。 */
  findImported(source: string, path: string): KbImportRef | null {
    const row = this.#db
      .prepare('select id, status, content_hash from kb_articles where import_source = ? and import_path = ?')
      .get(source, path) as
      | { id: number; status: string; content_hash: string | null }
      | undefined
    if (row === undefined) return null
    return {
      articleId: row.id,
      status: row.status as KbArticleStatus,
      contentHash: row.content_hash,
    }
  }

  /**
   * 导入器幂等写入：按 import_source + import_path 匹配。
   * - 不存在 → 新建（默认草稿，`publish` 时直接发布）；
   * - 内容哈希相同且状态满足 → 跳过；
   * - 内容变化 → 走版本化更新（归档文章不因重导入复活，跳过）。
   */
  upsertImported(input: KbImportInput): KbImportResult {
    const existing = this.#db
      .prepare('select * from kb_articles where import_source = ? and import_path = ?')
      .get(input.source, input.path) as ArticleRow | undefined

    if (existing === undefined) {
      const created = this.create({
        title: input.title,
        summary: input.summary,
        body: input.body,
        tags: input.tags,
        scope: input.scope,
        projectId: input.projectId,
        orgUnitId: input.orgUnitId,
        ownerUserId: input.ownerUserId,
        categoryId: input.categoryId,
        createdBy: input.actorId,
        now: input.now,
        importSource: input.source,
        importPath: input.path,
        contentHash: input.contentHash,
      })
      if (input.publish) {
        this.publish(created.id, input.actorId, input.now)
      }
      return { articleId: created.id, action: 'created' }
    }

    if (existing.status === 'archived') {
      return { articleId: existing.id, action: 'skipped' }
    }
    const sameContent = existing.content_hash === input.contentHash
    if (sameContent) {
      if (input.publish && existing.status !== 'published') {
        this.publish(existing.id, input.actorId, input.now)
        return { articleId: existing.id, action: 'updated' }
      }
      return { articleId: existing.id, action: 'skipped' }
    }

    // 只更新内容字段；scope / project 归属保持首次导入时的决定，避免
    // 重导入把文章悄悄搬进另一个项目的可见范围。
    this.update(
      existing.id,
      {
        title: input.title,
        summary: input.summary,
        body: input.body,
        tags: input.tags,
        categoryId: input.categoryId === null ? undefined : input.categoryId,
      },
      input.actorId,
      input.now,
    )
    this.#db
      .prepare('update kb_articles set content_hash = ? where id = ?')
      .run(input.contentHash, existing.id)
    if (input.publish && existing.status !== 'published') {
      this.publish(existing.id, input.actorId, input.now)
    }
    return { articleId: existing.id, action: 'updated' }
  }

  // ---- 内部 -------------------------------------------------------------------

  #visibility(viewer: KbViewer): { sql: string; params: Array<string | number> } {
    if (viewer.isAdmin) return { sql: '1 = 1', params: [] }
    const now = new Date().toISOString()
    return {
      sql: `(
        a.scope = 'tenant'
        or (a.scope = 'project' and a.project_id in (
          select project_id from project_members where user_id = ?
        ))
        or (a.scope = 'group' and (
          exists (
            select 1
              from org_units target
              join user_org_memberships m on m.user_id = ?
              join org_units mu on mu.id = m.org_unit_id
             where target.id = a.org_unit_id
               and mu.status = 'active'
               and mu.path like target.path || '%'
               and m.effective_from <= ?
               and (m.effective_to is null or m.effective_to > ?)
          )
          or exists (
            select 1
              from org_units target
              join user_org_memberships m on m.user_id = ?
              join org_units mu on mu.id = m.org_unit_id
             where target.id = a.org_unit_id
               and mu.status = 'active'
               and m.role = 'manager'
               and target.path like mu.path || '%'
               and m.effective_from <= ?
               and (m.effective_to is null or m.effective_to > ?)
          )
        ))
        or (a.scope = 'user' and a.owner_user_id = ?)
      )`,
      params: [viewer.userId, viewer.userId, now, now, viewer.userId, now, now, viewer.userId],
    }
  }

  #getRow(id: number): ArticleRow | null {
    const row = this.#db
      .prepare(`select ${ARTICLE_COLUMNS} ${ARTICLE_FROM} where a.id = ?`)
      .get(id) as ArticleRow | undefined
    return row === undefined ? null : row
  }

  #normalizeScope(
    scope: unknown,
    ids: { projectId?: unknown; orgUnitId?: unknown; ownerUserId?: unknown },
  ): {
    scope: KbScope
    projectId: number | null
    orgUnitId: number | null
    ownerUserId: number | null
  } {
    if (!isKbScope(scope)) throw new KbStoreError('invalid_scope')
    const projectId = normalizeIdentifier(ids.projectId, 'invalid_scope')
    const orgUnitId = normalizeIdentifier(ids.orgUnitId, 'invalid_scope')
    const ownerUserId = normalizeIdentifier(ids.ownerUserId, 'invalid_scope')
    const invalid = (): never => {
      throw new KbStoreError('invalid_scope')
    }
    switch (scope) {
      case 'tenant':
        if (projectId !== null || orgUnitId !== null || ownerUserId !== null) invalid()
        return { scope, projectId: null, orgUnitId: null, ownerUserId: null }
      case 'project':
        if (projectId === null || orgUnitId !== null || ownerUserId !== null) invalid()
        return { scope, projectId, orgUnitId: null, ownerUserId: null }
      case 'group': {
        if (orgUnitId === null || projectId !== null || ownerUserId !== null) invalid()
        const unit = this.#db
          .prepare('select status from org_units where id = ?')
          .get(orgUnitId) as { status: string } | undefined
        if (unit === undefined || unit.status !== 'active') invalid()
        return { scope, projectId: null, orgUnitId, ownerUserId: null }
      }
      case 'user':
        if (ownerUserId === null || projectId !== null || orgUnitId !== null) invalid()
        return { scope, projectId: null, orgUnitId: null, ownerUserId }
    }
  }

  #normalizeCategoryId(value: unknown): number | null {
    const id = normalizeIdentifier(value, 'invalid_category')
    if (id === null) return null
    const exists = this.#db.prepare('select 1 from kb_categories where id = ?').get(id)
    if (exists === undefined) throw new KbStoreError('invalid_category')
    return id
  }

  #normalizeSlug(value: unknown): string {
    if (typeof value !== 'string') throw new KbStoreError('invalid_category')
    const slug = value.trim()
    if (!KB_CATEGORY_SLUG_PATTERN.test(slug)) throw new KbStoreError('invalid_category')
    return slug
  }

  #insertRevision(current: ArticleRow, actorId: number | null, now: Date): void {
    this.#db
      .prepare(
        `insert into kb_article_revisions
           (article_id, version, title, summary, body, tags_json, status, changed_by, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        current.id,
        current.version,
        current.title,
        current.summary,
        current.body,
        current.tags_json,
        current.status,
        actorId,
        now.toISOString(),
      )
  }

  #pruneRevisions(articleId: number): void {
    this.#db
      .prepare(
        `delete from kb_article_revisions
          where article_id = ?
            and version <= (
              select max(version) from kb_article_revisions where article_id = ?
            ) - ?`,
      )
      .run(articleId, articleId, REVISION_KEEP)
  }
}

function normalizeCategoryName(value: unknown): string {
  if (typeof value !== 'string') throw new KbStoreError('invalid_category')
  const name = value.trim()
  if (name.length === 0 || name.length > KB_CATEGORY_NAME_MAX || CATEGORY_NAME_RE.test(name)) {
    throw new KbStoreError('invalid_category')
  }
  return name
}

function normalizeCategoryDescription(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new KbStoreError('invalid_category')
  const text = value.trim()
  if (text.length > KB_CATEGORY_DESCRIPTION_MAX) throw new KbStoreError('invalid_category')
  return text
}

function normalizeSortOrder(value: unknown): number {
  if (value === undefined || value === null) return 0
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new KbStoreError('invalid_sort_order')
  }
  return value
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const parsed = Math.floor(value)
  return Math.min(max, Math.max(min, parsed))
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    String((error as { code: unknown }).code).startsWith('SQLITE_CONSTRAINT')
  )
}
