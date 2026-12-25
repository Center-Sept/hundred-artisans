/**
 * 分层上下文笔记（Context Notes）的公共类型与校验。
 *
 * 笔记按四个作用域组织：system（全局）/ role（角色继承链）/ project（项目成员）/
 * user（本人）。id 形如 `system/<slug>`、`role/<roleId>/<slug>`、
 * `project/<projectId>/<slug>`、`user/<userId>/<slug>`；正文用 `[[id]]` 或
 * `[[id|显示名]]` 互相引用，导出到 Obsidian 时即为可点击的双向链接。
 */

export type ContextScope = 'system' | 'role' | 'project' | 'user'
export type ContextSource = 'manual' | 'nightly' | 'seed'
export type ContextNoteStatus = 'active' | 'archived'
export type ContextProposalStatus = 'pending' | 'applied' | 'rejected'

/** 同一作用域内唯一；限制为小写字母/数字/连字符，便于直接作为导出文件名。 */
export const CONTEXT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
export const CONTEXT_TITLE_MAX = 120
export const CONTEXT_BODY_MAX = 4000
/** 夜间任务自动写入的单条上限（人工编辑仍可用满 CONTEXT_BODY_MAX）。 */
export const CONTEXT_NIGHTLY_BODY_MAX = 1200
/** 每个用户生效上下文的总预算（字符）；可用 CONTEXT_MAX_CHARS 覆盖。 */
export const CONTEXT_DEFAULT_BUDGET = 12000

/** 运行时在 AGENTS.md 里维护的托管块标记。 */
export const CONTEXT_MARKER_BEGIN = '<!-- hundred-artisans:context:begin -->'
export const CONTEXT_MARKER_END = '<!-- hundred-artisans:context:end -->'

/** 只允许人工维护的系统笔记（CLI 的 nightly 写入会拒绝）。 */
export const CONTEXT_MANUAL_ONLY_SLUG = 'safety'

export interface ContextNote {
  id: number
  scope: ContextScope
  scopeId: number
  slug: string
  title: string
  body: string
  status: ContextNoteStatus
  source: ContextSource
  version: number
  createdAt: string
  updatedAt: string
}

export interface ContextNoteRevision {
  id: number
  noteId: number
  version: number
  title: string
  body: string
  source: ContextSource
  createdAt: string
}

export interface ContextProposal {
  id: number
  scope: 'user' | 'project'
  scopeId: number
  slug: string
  title: string
  body: string
  rationale: string
  evidence: Record<string, unknown>
  status: ContextProposalStatus
  createdBy: string
  createdAt: string
  reviewedBy: number | null
  reviewedAt: string | null
}

/** 生效上下文里的一条笔记元数据（正文已包含在 markdown 中）。 */
export interface EffectiveContextNote {
  /** 稳定 id，如 `system/workspace`。 */
  id: string
  noteId: number
  scope: ContextScope
  scopeId: number
  slug: string
  title: string
  chars: number
}

export interface ContextGraph {
  /** 每条笔记引用了哪些 id（含断链目标）。 */
  links: Record<string, string[]>
  /** 每个 id 被哪些笔记引用。 */
  backlinks: Record<string, string[]>
}

export interface EffectiveContext {
  /** 注入 AGENTS.md 的完整 Markdown；没有任何可纳入笔记时为空串。 */
  markdown: string
  /** 内容段（不含生成时间头）的 sha256；空串时为 ''（容器标签按空指纹处理）。 */
  fingerprint: string
  chars: number
  budget: number
  /** 按合成顺序实际纳入的笔记。 */
  notes: EffectiveContextNote[]
  /** 因预算被整条省略的笔记 id。 */
  omitted: string[]
  /** 当前用户可见笔记范围内的链接图。 */
  graph: ContextGraph
}

export interface ContextLintFinding {
  kind: 'broken_link' | 'invalid_link' | 'orphan_scope' | 'oversized_note' | 'system_over_budget'
  noteId: number
  id: string
  detail: string
}

const SCOPES: readonly ContextScope[] = ['system', 'role', 'project', 'user']

export function isContextScope(value: unknown): value is ContextScope {
  return typeof value === 'string' && (SCOPES as readonly string[]).includes(value)
}

export function isContextSlug(value: unknown): value is string {
  return typeof value === 'string' && CONTEXT_SLUG_RE.test(value)
}

/** Scope id：system 固定 0，其余必须是正整数。 */
export function isValidScopeId(scope: ContextScope, scopeId: unknown): scopeId is number {
  if (typeof scopeId !== 'number' || !Number.isSafeInteger(scopeId)) return false
  return scope === 'system' ? scopeId === 0 : scopeId > 0
}

/** 组装稳定 id；system 不带 scope 段。 */
export function contextNoteId(scope: ContextScope, scopeId: number, slug: string): string {
  return scope === 'system' ? `system/${slug}` : `${scope}/${scopeId}/${slug}`
}

export interface ParsedContextId {
  scope: ContextScope
  scopeId: number
  slug: string
}

/** 解析 `system/<slug>` 或 `<scope>/<id>/<slug>`；非法时返回 null。 */
export function parseContextId(value: string): ParsedContextId | null {
  if (typeof value !== 'string' || value.length > 200) return null
  const parts = value.split('/')
  if (parts.length === 2) {
    const [scope, slug] = parts as [string, string]
    if (scope !== 'system' || !isContextSlug(slug)) return null
    return { scope: 'system', scopeId: 0, slug }
  }
  if (parts.length !== 3) return null
  const [scope, rawId, slug] = parts as [string, string, string]
  if (!isContextScope(scope) || scope === 'system') return null
  if (!/^[1-9]\d{0,9}$/.test(rawId) || !isContextSlug(slug)) return null
  const scopeId = Number(rawId)
  if (!Number.isSafeInteger(scopeId)) return null
  return { scope, scopeId, slug }
}

export function isValidContextId(value: string): boolean {
  return parseContextId(value) !== null
}
