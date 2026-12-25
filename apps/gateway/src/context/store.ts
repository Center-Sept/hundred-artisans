import type { Database } from 'better-sqlite3'
import {
  CONTEXT_BODY_MAX,
  CONTEXT_MANUAL_ONLY_SLUG,
  CONTEXT_TITLE_MAX,
  contextNoteId,
  isContextScope,
  isContextSlug,
  isValidScopeId,
  type ContextNote,
  type ContextNoteRevision,
  type ContextProposal,
  type ContextProposalStatus,
  type ContextScope,
  type ContextSource,
} from '@hundred-artisans/shared'

/** Stable, route-mappable error codes. */
export type ContextStoreErrorCode =
  | 'invalid_scope'
  | 'invalid_scope_id'
  | 'invalid_slug'
  | 'invalid_title'
  | 'invalid_body'
  | 'invalid_source'
  | 'invalid_rationale'
  | 'invalid_evidence'
  | 'note_exists'
  | 'note_not_found'
  | 'revision_not_found'
  | 'proposal_not_found'
  | 'proposal_decided'
  | 'scope_not_found'

export class ContextStoreError extends Error {
  readonly code: ContextStoreErrorCode

  constructor(code: ContextStoreErrorCode, message: string) {
    super(`${code}: ${message}`)
    this.name = 'ContextStoreError'
    this.code = code
  }
}

export interface ContextLayer {
  scope: ContextScope
  scopeId: number
  /** 合成输出里的分组标题。 */
  label: string
  notes: ContextNote[]
}

export interface CreateContextNoteInput {
  scope: ContextScope
  scopeId: number
  slug: string
  title: string
  body: string
  source?: ContextSource
}

export interface UpdateContextNoteInput {
  title?: string
  body?: string
  source?: ContextSource
}

export interface CreateContextProposalInput {
  scope: 'user' | 'project'
  scopeId: number
  slug: string
  title: string
  body: string
  rationale?: string
  evidence?: Record<string, unknown>
  createdBy?: string
}

export interface ProposalFilter {
  scope?: 'user' | 'project'
  scopeId?: number
  status?: ContextProposalStatus
}

const SOURCES: readonly ContextSource[] = ['manual', 'nightly', 'seed']
const PROPOSAL_STATUSES: readonly ContextProposalStatus[] = ['pending', 'applied', 'rejected']
const RATIONALE_MAX = 2000
const EVIDENCE_MAX_BYTES = 8 * 1024

const NOTE_COLUMNS =
  'id, scope, scope_id, slug, title, body, status, source, version, created_at, updated_at'

interface NoteRow {
  id: number
  scope: ContextScope
  scope_id: number
  slug: string
  title: string
  body: string
  status: ContextNote['status']
  source: ContextSource
  version: number
  created_at: string
  updated_at: string
}

interface RevisionRow {
  id: number
  note_id: number
  version: number
  title: string
  body: string
  source: ContextSource
  created_at: string
}

interface ProposalRow {
  id: number
  scope: 'user' | 'project'
  scope_id: number
  slug: string
  title: string
  body: string
  rationale: string
  evidence_json: string
  status: ContextProposalStatus
  created_by: string
  created_at: string
  reviewed_by: number | null
  reviewed_at: string | null
}

function toNote(row: NoteRow): ContextNote {
  return {
    id: row.id,
    scope: row.scope,
    scopeId: row.scope_id,
    slug: row.slug,
    title: row.title,
    body: row.body,
    status: row.status,
    source: row.source,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toRevision(row: RevisionRow): ContextNoteRevision {
  return {
    id: row.id,
    noteId: row.note_id,
    version: row.version,
    title: row.title,
    body: row.body,
    source: row.source,
    createdAt: row.created_at,
  }
}

function parseEvidence(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function toProposal(row: ProposalRow): ContextProposal {
  return {
    id: row.id,
    scope: row.scope,
    scopeId: row.scope_id,
    slug: row.slug,
    title: row.title,
    body: row.body,
    rationale: row.rationale,
    evidence: parseEvidence(row.evidence_json),
    status: row.status,
    createdBy: row.created_by,
    createdAt: row.created_at,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
  }
}

function normalizeTitle(value: unknown): string {
  if (typeof value !== 'string') throw new ContextStoreError('invalid_title', 'title must be a string')
  const title = value.trim()
  if (title === '' || title.length > CONTEXT_TITLE_MAX || /[\u0000-\u001f\u007f]/.test(title)) {
    throw new ContextStoreError('invalid_title', 'title must be a single-line string within limits')
  }
  return title
}

function normalizeBody(value: unknown): string {
  if (typeof value !== 'string') throw new ContextStoreError('invalid_body', 'body must be a string')
  if (value.length > CONTEXT_BODY_MAX) {
    throw new ContextStoreError('invalid_body', `body exceeds ${CONTEXT_BODY_MAX} characters`)
  }
  return value
}

function normalizeSlug(value: unknown): string {
  if (!isContextSlug(value)) {
    throw new ContextStoreError('invalid_slug', 'slug must match ^[a-z0-9][a-z0-9-]{0,63}$')
  }
  return value
}

/**
 * `safety` 是系统层的人工专属基线：其它作用域不得复用该 slug，
 * 否则更具体层可以用同名笔记遮蔽基线（compose 里另有兜底保护）。
 */
function normalizeScopedSlug(scope: ContextScope, value: unknown): string {
  const slug = normalizeSlug(value)
  if (scope !== 'system' && slug === CONTEXT_MANUAL_ONLY_SLUG) {
    throw new ContextStoreError(
      'invalid_slug',
      `${CONTEXT_MANUAL_ONLY_SLUG} is reserved for the system scope`,
    )
  }
  return slug
}

function normalizeScope(value: unknown): ContextScope {
  if (!isContextScope(value)) throw new ContextStoreError('invalid_scope', 'unknown context scope')
  return value
}

function normalizeSource(value: unknown): ContextSource {
  if (typeof value !== 'string' || !(SOURCES as readonly string[]).includes(value)) {
    throw new ContextStoreError('invalid_source', 'source must be manual, nightly or seed')
  }
  return value as ContextSource
}

/**
 * 分层上下文笔记、版本历史与提议的持久化。
 *
 * 只负责存取与校验；可见性/合成在 compose.ts，链接在 links.ts。
 * 所有写入使用同一个时钟（可注入），时间戳与审计保持一致。
 */
export class ContextStore {
  readonly #db: Database
  readonly #now: () => Date

  constructor(db: Database, now: () => Date = () => new Date()) {
    this.#db = db
    this.#now = now
  }

  #iso(): string {
    return this.#now().toISOString()
  }

  #row(id: number): NoteRow | undefined {
    return this.#db
      .prepare(`select ${NOTE_COLUMNS} from context_notes where id = ?`)
      .get(id) as NoteRow | undefined
  }

  get(id: number): ContextNote | null {
    if (!Number.isSafeInteger(id) || id <= 0) return null
    const row = this.#row(id)
    return row === undefined ? null : toNote(row)
  }

  getOrThrow(id: number): ContextNote {
    const note = this.get(id)
    if (note === null) throw new ContextStoreError('note_not_found', `note ${id} does not exist`)
    return note
  }

  getBySlug(scope: ContextScope, scopeId: number, slug: string): ContextNote | null {
    const row = this.#db
      .prepare(
        `select ${NOTE_COLUMNS} from context_notes where scope = ? and scope_id = ? and slug = ?`,
      )
      .get(scope, scopeId, slug) as NoteRow | undefined
    return row === undefined ? null : toNote(row)
  }

  list(
    scope: ContextScope,
    scopeId: number,
    options: { includeArchived?: boolean } = {},
  ): ContextNote[] {
    const activeOnly = options.includeArchived === true ? '' : " and status = 'active'"
    const rows = this.#db
      .prepare(
        `select ${NOTE_COLUMNS} from context_notes
         where scope = ? and scope_id = ?${activeOnly}
         order by slug`,
      )
      .all(scope, scopeId) as NoteRow[]
    return rows.map(toNote)
  }

  listAll(options: { includeArchived?: boolean } = {}): ContextNote[] {
    const activeOnly = options.includeArchived === true ? '' : " where status = 'active'"
    const rows = this.#db
      .prepare(
        `select ${NOTE_COLUMNS} from context_notes${activeOnly} order by scope, scope_id, slug`,
      )
      .all() as NoteRow[]
    return rows.map(toNote)
  }

  /** True when the target role/project/user still exists (system 固定存在). */
  scopeExists(scope: ContextScope, scopeId: number): boolean {
    if (scope === 'system') return scopeId === 0
    const table = scope === 'role' ? 'roles' : scope === 'project' ? 'projects' : 'users'
    const row = this.#db.prepare(`select 1 as hit from ${table} where id = ?`).get(scopeId)
    return row !== undefined
  }

  create(input: CreateContextNoteInput): ContextNote {
    const scope = normalizeScope(input.scope)
    if (!isValidScopeId(scope, input.scopeId)) {
      throw new ContextStoreError('invalid_scope_id', 'scopeId does not match the scope')
    }
    const slug = normalizeScopedSlug(scope, input.slug)
    const title = normalizeTitle(input.title)
    const body = normalizeBody(input.body)
    const source = input.source === undefined ? 'manual' : normalizeSource(input.source)
    if (this.getBySlug(scope, input.scopeId, slug) !== null) {
      throw new ContextStoreError('note_exists', `${contextNoteId(scope, input.scopeId, slug)} exists`)
    }
    const now = this.#iso()
    const result = this.#db
      .prepare(
        `insert into context_notes
           (scope, scope_id, slug, title, body, status, source, version, created_at, updated_at)
         values (?, ?, ?, ?, ?, 'active', ?, 1, ?, ?)`,
      )
      .run(scope, input.scopeId, slug, title, body, source, now, now)
    const created = this.get(Number(result.lastInsertRowid))
    if (created === null) throw new Error('created context note could not be read back')
    return created
  }

  /** 更新标题/正文：先把当前版本写入 revisions，再递增 version。 */
  update(id: number, input: UpdateContextNoteInput): ContextNote {
    const current = this.getOrThrow(id)
    const title = input.title === undefined ? current.title : normalizeTitle(input.title)
    const body = input.body === undefined ? current.body : normalizeBody(input.body)
    const source = input.source === undefined ? current.source : normalizeSource(input.source)
    if (title === current.title && body === current.body && source === current.source) {
      return current
    }
    const now = this.#iso()
    this.#db.transaction(() => {
      this.#db
        .prepare(
          `insert into context_note_revisions (note_id, version, title, body, source, created_at)
           values (?, ?, ?, ?, ?, ?)`,
        )
        .run(id, current.version, current.title, current.body, current.source, now)
      this.#db
        .prepare(
          `update context_notes
             set title = ?, body = ?, source = ?, version = version + 1, updated_at = ?
           where id = ?`,
        )
        .run(title, body, source, now, id)
    })()
    return this.getOrThrow(id)
  }

  /** 归档（软删除）。已归档时为空操作。 */
  archive(id: number): ContextNote {
    const current = this.getOrThrow(id)
    if (current.status === 'archived') return current
    this.#db
      .prepare("update context_notes set status = 'archived', updated_at = ? where id = ?")
      .run(this.#iso(), id)
    return this.getOrThrow(id)
  }

  /** 归档整个作用域的笔记（角色/项目/用户被删除时调用）。 */
  archiveScope(scope: ContextScope, scopeId: number): number {
    const result = this.#db
      .prepare(
        `update context_notes set status = 'archived', updated_at = ?
         where scope = ? and scope_id = ? and status = 'active'`,
      )
      .run(this.#iso(), scope, scopeId)
    return result.changes
  }

  revisions(noteId: number): ContextNoteRevision[] {
    this.getOrThrow(noteId)
    const rows = this.#db
      .prepare(
        `select id, note_id, version, title, body, source, created_at
         from context_note_revisions where note_id = ? order by version desc, id desc`,
      )
      .all(noteId) as RevisionRow[]
    return rows.map(toRevision)
  }

  /** 回滚 = 以旧版本内容写一个新版本（版本号继续递增，历史不丢）。 */
  revert(noteId: number, version: number): ContextNote {
    this.getOrThrow(noteId)
    if (!Number.isSafeInteger(version) || version <= 0) {
      throw new ContextStoreError('revision_not_found', `revision ${version} does not exist`)
    }
    const row = this.#db
      .prepare(
        `select id, note_id, version, title, body, source, created_at
         from context_note_revisions where note_id = ? and version = ?`,
      )
      .get(noteId, version) as RevisionRow | undefined
    if (row === undefined) {
      throw new ContextStoreError('revision_not_found', `revision ${version} does not exist`)
    }
    return this.update(noteId, { title: row.title, body: row.body, source: row.source })
  }

  /** 按 (scope, scopeId, slug) 创建或更新；刷新已有笔记时保留版本历史。 */
  upsertBySlug(input: CreateContextNoteInput): ContextNote {
    const scope = normalizeScope(input.scope)
    if (!isValidScopeId(scope, input.scopeId)) {
      throw new ContextStoreError('invalid_scope_id', 'scopeId does not match the scope')
    }
    const slug = normalizeScopedSlug(scope, input.slug)
    const existing = this.getBySlug(scope, input.scopeId, slug)
    if (existing === null) return this.create(input)
    const updated = this.update(existing.id, {
      title: input.title,
      body: input.body,
      ...(input.source === undefined ? {} : { source: input.source }),
    })
    if (updated.status === 'archived') {
      this.#db
        .prepare("update context_notes set status = 'active', updated_at = ? where id = ?")
        .run(this.#iso(), updated.id)
    }
    return this.getOrThrow(updated.id)
  }

  /** 角色继承链，根 → 叶；角色不存在时返回空数组。 */
  roleChain(roleId: number): number[] {
    const rows = this.#db.prepare('select id, parent_id from roles').all() as Array<{
      id: number
      parent_id: number | null
    }>
    const byId = new Map(rows.map((row) => [row.id, row.parent_id]))
    if (!byId.has(roleId)) return []
    const chain: number[] = []
    const seen = new Set<number>()
    let cursor: number | null = roleId
    while (cursor !== null && byId.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor)
      chain.push(cursor)
      cursor = byId.get(cursor) ?? null
    }
    return chain.reverse()
  }

  /** 用户所属全部项目 id，升序。 */
  projectIdsFor(userId: number): number[] {
    const rows = this.#db
      .prepare('select project_id from project_members where user_id = ? order by project_id')
      .all(userId) as Array<{ project_id: number }>
    return rows.map((row) => row.project_id)
  }

  /**
   * 某个用户的全部可见层（按合成顺序）。合成与 UI 预览共用这一处，
   * 避免两个地方对「哪些笔记可见」产生不同答案。
   */
  layersForUser(userId: number, roleId: number): ContextLayer[] {
    const layers: ContextLayer[] = [
      { scope: 'system', scopeId: 0, label: '系统', notes: this.list('system', 0) },
    ]
    for (const id of this.roleChain(roleId)) {
      layers.push({ scope: 'role', scopeId: id, label: `角色 ${id}`, notes: this.list('role', id) })
    }
    for (const id of this.projectIdsFor(userId)) {
      layers.push({
        scope: 'project',
        scopeId: id,
        label: `项目 ${id}`,
        notes: this.list('project', id),
      })
    }
    layers.push({ scope: 'user', scopeId: userId, label: '我的笔记', notes: this.list('user', userId) })
    return layers.filter((layer) => layer.notes.length > 0 || layer.scope === 'system')
  }

  // ---- proposals ----------------------------------------------------------

  createProposal(input: CreateContextProposalInput): ContextProposal {
    if (input.scope !== 'user' && input.scope !== 'project') {
      throw new ContextStoreError('invalid_scope', 'proposals only target user or project')
    }
    if (!isValidScopeId(input.scope, input.scopeId)) {
      throw new ContextStoreError('invalid_scope_id', 'scopeId does not match the scope')
    }
    const slug = normalizeScopedSlug(input.scope, input.slug)
    const title = normalizeTitle(input.title)
    const body = normalizeBody(input.body)
    if (!this.scopeExists(input.scope, input.scopeId)) {
      throw new ContextStoreError('scope_not_found', 'proposal target does not exist')
    }
    const rationale = input.rationale ?? ''
    if (typeof rationale !== 'string' || rationale.length > RATIONALE_MAX) {
      throw new ContextStoreError('invalid_rationale', `rationale exceeds ${RATIONALE_MAX} characters`)
    }
    const evidenceJson = JSON.stringify(input.evidence ?? {})
    if (Buffer.byteLength(evidenceJson, 'utf8') > EVIDENCE_MAX_BYTES) {
      throw new ContextStoreError('invalid_evidence', 'evidence payload is too large')
    }
    const createdBy = input.createdBy ?? 'nightly'
    if (typeof createdBy !== 'string' || createdBy === '' || createdBy.length > 64) {
      throw new ContextStoreError('invalid_evidence', 'createdBy is invalid')
    }
    const result = this.#db
      .prepare(
        `insert into context_proposals
           (scope, scope_id, slug, title, body, rationale, evidence_json, status, created_by, created_at)
         values (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        input.scope,
        input.scopeId,
        slug,
        title,
        body,
        rationale,
        evidenceJson,
        createdBy,
        this.#iso(),
      )
    return this.getProposal(Number(result.lastInsertRowid))!
  }

  getProposal(id: number): ContextProposal | null {
    if (!Number.isSafeInteger(id) || id <= 0) return null
    const row = this.#db
      .prepare(
        `select id, scope, scope_id, slug, title, body, rationale, evidence_json, status,
                created_by, created_at, reviewed_by, reviewed_at
         from context_proposals where id = ?`,
      )
      .get(id) as ProposalRow | undefined
    return row === undefined ? null : toProposal(row)
  }

  listProposals(filter: ProposalFilter = {}): ContextProposal[] {
    const where: string[] = []
    const params: Array<string | number> = []
    if (filter.scope !== undefined) {
      where.push('scope = ?')
      params.push(filter.scope)
    }
    if (filter.scopeId !== undefined) {
      where.push('scope_id = ?')
      params.push(filter.scopeId)
    }
    if (filter.status !== undefined) {
      if (!(PROPOSAL_STATUSES as readonly string[]).includes(filter.status)) {
        throw new ContextStoreError('invalid_scope', 'unknown proposal status')
      }
      where.push('status = ?')
      params.push(filter.status)
    }
    const clause = where.length === 0 ? '' : ` where ${where.join(' and ')}`
    const rows = this.#db
      .prepare(
        `select id, scope, scope_id, slug, title, body, rationale, evidence_json, status,
                created_by, created_at, reviewed_by, reviewed_at
         from context_proposals${clause} order by created_at desc, id desc`,
      )
      .all(...params) as ProposalRow[]
    return rows.map(toProposal)
  }

  /** 批准提议：按快照写入笔记并标记 applied；正文来自提议（用户已确认）。 */
  applyProposal(
    id: number,
    reviewerId: number | null,
  ): { proposal: ContextProposal; note: ContextNote } {
    const proposal = this.getProposal(id)
    if (proposal === null) {
      throw new ContextStoreError('proposal_not_found', `proposal ${id} does not exist`)
    }
    if (proposal.status !== 'pending') {
      throw new ContextStoreError('proposal_decided', `proposal ${id} is already ${proposal.status}`)
    }
    const now = this.#iso()
    let note: ContextNote | null = null
    this.#db.transaction(() => {
      note = this.upsertBySlug({
        scope: proposal.scope,
        scopeId: proposal.scopeId,
        slug: proposal.slug,
        title: proposal.title,
        body: proposal.body,
        source: 'manual',
      })
      this.#db
        .prepare(
          "update context_proposals set status = 'applied', reviewed_by = ?, reviewed_at = ? where id = ?",
        )
        .run(reviewerId, now, id)
    })()
    return { proposal: this.getProposal(id)!, note: note! }
  }

  rejectProposal(id: number, reviewerId: number | null): ContextProposal {
    const proposal = this.getProposal(id)
    if (proposal === null) {
      throw new ContextStoreError('proposal_not_found', `proposal ${id} does not exist`)
    }
    if (proposal.status !== 'pending') {
      throw new ContextStoreError('proposal_decided', `proposal ${id} is already ${proposal.status}`)
    }
    this.#db
      .prepare(
        "update context_proposals set status = 'rejected', reviewed_by = ?, reviewed_at = ? where id = ?",
      )
      .run(reviewerId, this.#iso(), id)
    return this.getProposal(id)!
  }
}
