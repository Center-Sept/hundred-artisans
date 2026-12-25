/**
 * 上下文页的展示辅助：作用域/来源/状态的文案与标签色，以及 `[[id]]`
 * 链接的纯文本切分。管理台没有 Markdown 渲染栈，也不使用 v-html——
 * 预览一律等宽纯文本，链接只在本应用内跳转。
 */

import {
  contextNoteId,
  isValidContextId,
  type ContextNote,
  type ContextProposalStatus,
  type ContextScope,
  type ContextSource,
} from '@hundred-artisans/shared'

export type TagType = 'primary' | 'success' | 'info' | 'warning' | 'danger'

export const SCOPE_LABELS: Record<ContextScope, string> = {
  system: '系统',
  role: '角色',
  project: '项目',
  user: '用户',
}

export const SOURCE_LABELS: Record<ContextSource, string> = {
  manual: '人工',
  nightly: '夜间',
  seed: '基线',
}

export const SOURCE_TAGS: Record<ContextSource, TagType> = {
  manual: 'primary',
  nightly: 'warning',
  seed: 'info',
}

export const PROPOSAL_STATUS_LABELS: Record<ContextProposalStatus, string> = {
  pending: '待确认',
  applied: '已采纳',
  rejected: '已拒绝',
}

export const PROPOSAL_STATUS_TAGS: Record<ContextProposalStatus, TagType> = {
  pending: 'warning',
  applied: 'success',
  rejected: 'info',
}

/** lint 发现类型的用户可读名。 */
export const LINT_KIND_LABELS: Record<string, string> = {
  broken_link: '断链',
  invalid_link: '非法链接',
  orphan_scope: '孤儿作用域',
  oversized_note: '笔记超长',
  system_over_budget: '系统层超预算',
}

export function noteStableId(note: ContextNote): string {
  return contextNoteId(note.scope, note.scopeId, note.slug)
}

export function scopeLabel(note: ContextNote): string {
  return note.scope === 'system' ? '系统' : `${SCOPE_LABELS[note.scope]} #${note.scopeId}`
}

export function formatDateTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export type LinkToken =
  | { kind: 'text'; text: string }
  | { kind: 'link'; id: string; label: string; valid: boolean }

const LINK_RE = /\[\[([^\][|\n]{1,200})(?:\|([^\][\n]{0,200}))?\]\]/g

/**
 * 把正文切成纯文本与 `[[id]]` 链接令牌。非法的 `[[...]]` 仍是令牌，
 * 但 `valid === false`，UI 以普通文本展示，不做任何跳转。
 */
export function parseBodyTokens(body: string): LinkToken[] {
  const tokens: LinkToken[] = []
  let last = 0
  for (const match of body.matchAll(LINK_RE)) {
    const index = match.index ?? 0
    if (index > last) tokens.push({ kind: 'text', text: body.slice(last, index) })
    const rawId = (match[1] ?? '').trim()
    const alias = (match[2] ?? '').trim()
    tokens.push({
      kind: 'link',
      id: rawId,
      label: alias === '' ? rawId : alias,
      valid: isValidContextId(rawId),
    })
    last = index + match[0].length
  }
  if (last < body.length) tokens.push({ kind: 'text', text: body.slice(last) })
  return tokens
}
