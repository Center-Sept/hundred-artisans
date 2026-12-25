/**
 * `[[id]]` / `[[id|显示名]]` 双向链接的解析、合成时降级与链接图构建。
 *
 * 规则：
 * - id 必须是完整 id（`system/<slug>` 或 `<scope>/<id>/<slug>`），不做跨层同名简写；
 * - 合成时保留可访问笔记的 `[[...]]` 原文（模型能理解引用关系）；
 * - 指向用户无权访问（或不存在的）笔记的链接降级成纯文本：显示名 → 目标标题 → id；
 * - 链接图同时供管理台展示反向链接与 lint 检查断链。
 */

import { isValidContextId, type ContextGraph } from '@hundred-artisans/shared'

/** 有界匹配，避免对超长正文产生回溯压力。 */
const LINK_RE = /\[\[([^\][|\n]{1,200})(?:\|([^\][\n]{0,200}))?\]\]/g

export interface ExtractResult {
  /** 合法且去重后的目标 id。 */
  valid: string[]
  /** 出现在 `[[...]]` 里但不是合法 id 的原文。 */
  invalid: string[]
}

/** 提取正文里的链接目标；重复目标只保留一次。 */
export function extractLinkTargets(body: string): ExtractResult {
  const valid: string[] = []
  const invalid: string[] = []
  const seen = new Set<string>()
  for (const match of body.matchAll(LINK_RE)) {
    const raw = (match[1] ?? '').trim()
    if (raw === '' || seen.has(raw)) continue
    seen.add(raw)
    if (isValidContextId(raw)) valid.push(raw)
    else invalid.push(raw)
  }
  return { valid, invalid }
}

/** 兼容旧调用：只返回合法目标。 */
export function extractLinks(body: string): string[] {
  return extractLinkTargets(body).valid
}

export interface LinkRenderContext {
  /** 当前用户可访问的笔记 id。 */
  isVisible: (id: string) => boolean
  /** 目标笔记标题，用于无显示名时降级。 */
  titleOf: (id: string) => string | undefined
}

/**
 * 按可见性改写正文里的链接：可见的保留 `[[...]]` 原文；不可见的降级为纯文本。
 * 非法 id 一律降级（宁可丢失链接，也不把跨作用域引用泄露给模型）。
 */
export function rewriteLinks(body: string, context: LinkRenderContext): string {
  return body.replace(LINK_RE, (whole, rawId: string, alias: string | undefined) => {
    const id = rawId.trim()
    if (!isValidContextId(id)) return alias ?? id
    if (context.isVisible(id)) return whole
    return alias ?? context.titleOf(id) ?? id
  })
}

/**
 * 构建链接图。`notes` 需包含当前视角下所有可见笔记（含被上层覆盖的），
 * 这样被覆盖笔记里的链接也能正确计入反向链接。
 */
export function buildGraph(notes: readonly { id: string; body: string }[]): ContextGraph {
  const links: Record<string, string[]> = {}
  const backlinks: Record<string, string[]> = {}
  for (const note of notes) {
    links[note.id] = []
    backlinks[note.id] ??= []
  }
  for (const note of notes) {
    for (const target of extractLinks(note.body)) {
      links[note.id]!.push(target)
      backlinks[target] ??= []
      if (!backlinks[target]!.includes(note.id)) backlinks[target]!.push(note.id)
    }
  }
  return { links, backlinks }
}
