import { createHash } from 'node:crypto'
import {
  CONTEXT_BODY_MAX,
  CONTEXT_DEFAULT_BUDGET,
  CONTEXT_MANUAL_ONLY_SLUG,
  contextNoteId,
  type ContextLintFinding,
  type ContextNote,
  type EffectiveContext,
  type EffectiveContextNote,
} from '@hundred-artisans/shared'
import { buildGraph, extractLinkTargets, rewriteLinks } from './links.js'
import { ContextStore } from './store.js'

export interface ComposeOptions {
  budget?: number
  now?: Date
}

interface Winner {
  note: ContextNote
  id: string
  layerLabel: string
}

/**
 * 按用户合成生效上下文。
 *
 * 覆盖顺序（后者覆盖前者同 slug 的笔记）：
 *   system → 角色继承链（根→叶）→ 用户所属全部项目（id 升序）→ user。
 * 被覆盖的笔记整条省略（精简的关键）；链接到用户无权访问的笔记降级为纯文本。
 * 预算按整条笔记纳入，放不下的整条省略并在 `omitted` 里列出，绝不截断正文。
 */
export function composeForUser(
  store: ContextStore,
  userId: number,
  roleId: number,
  options: ComposeOptions = {},
): EffectiveContext {
  const budget = options.budget ?? CONTEXT_DEFAULT_BUDGET
  const now = options.now ?? new Date()
  const layers = store.layersForUser(userId, roleId)

  const winners = new Map<string, Winner>()
  const visibleIds = new Set<string>()
  const titleById = new Map<string, string>()
  for (const layer of layers) {
    for (const note of layer.notes) {
      const id = contextNoteId(note.scope, note.scopeId, note.slug)
      visibleIds.add(id)
      titleById.set(id, note.title)
      // `system/safety` 是人工专属基线，任何更具体层都不得用同名 slug 覆盖它。
      // 写入侧（ContextStore）已拒绝新建保留 slug；这里兜住历史数据。
      const winner = winners.get(note.slug)
      if (winner !== undefined && winner.note.scope === 'system' && note.slug === CONTEXT_MANUAL_ONLY_SLUG) {
        continue
      }
      // 同一作用域内 slug 唯一；跨层同 slug 由更具体层覆盖。
      winners.set(note.slug, { note, id, layerLabel: layer.label })
    }
  }

  const header = `# 百工 生效上下文\n\n生成时间: ${now.toISOString()}\n预算: ${budget} 字符\n`
  let markdown = header
  // 指纹只覆盖内容段（不含生成时间头）：否则每次 ensure 都会得到新指纹，
  // 「指纹变化 → 重建容器」会退化成「每次访问都重建」。
  let content = ''
  const included: EffectiveContextNote[] = []
  const omitted: string[] = []
  let currentLayer: string | null = null

  for (const layer of layers) {
    for (const note of layer.notes) {
      const id = contextNoteId(note.scope, note.scopeId, note.slug)
      if (winners.get(note.slug)?.note.id !== note.id) continue // 被更具体层覆盖

      const body = rewriteLinks(note.body, {
        isVisible: (target) => visibleIds.has(target),
        titleOf: (target) => titleById.get(target),
      })
      const layerHeading = layer.label === currentLayer ? '' : `\n## ${layer.label}\n`
      const section = `${layerHeading}\n### ${note.title}\n\n${body}\n`
      if (markdown.length + section.length > budget) {
        omitted.push(id)
        continue
      }
      markdown += section
      content += section
      currentLayer = layer.label
      included.push({
        id,
        noteId: note.id,
        scope: note.scope,
        scopeId: note.scopeId,
        slug: note.slug,
        title: note.title,
        chars: section.length,
      })
    }
  }

  // 一条都放不下时不注入空壳；fingerprint 为空串，容器标签按空指纹处理。
  if (included.length === 0) {
    markdown = ''
    content = ''
  }
  // 内容寻址：同一组笔记（标题+正文+降级后的链接）在任何时间点合成出同一指纹。
  const fingerprint =
    content === '' ? '' : createHash('sha256').update(content, 'utf8').digest('hex')

  const graph = buildGraph(
    layers.flatMap((layer) =>
      layer.notes.map((note) => ({
        id: contextNoteId(note.scope, note.scopeId, note.slug),
        body: note.body,
      })),
    ),
  )

  return {
    markdown,
    fingerprint,
    chars: markdown.length,
    budget,
    notes: included,
    omitted,
    graph,
  }
}

/** 全局 lint：断链、非法链接、孤儿笔记、超限正文、系统层超预算。 */
export function lintContext(
  store: ContextStore,
  options: { budget?: number } = {},
): ContextLintFinding[] {
  const budget = options.budget ?? CONTEXT_DEFAULT_BUDGET
  const notes = store.listAll()
  const byId = new Map(
    notes.map((note) => [contextNoteId(note.scope, note.scopeId, note.slug), note]),
  )
  const findings: ContextLintFinding[] = []

  let systemChars = 0
  for (const note of notes) {
    const id = contextNoteId(note.scope, note.scopeId, note.slug)
    const { valid, invalid } = extractLinkTargets(note.body)
    for (const target of invalid) {
      findings.push({
        kind: 'invalid_link',
        noteId: note.id,
        id,
        detail: `[[${target}]] 不是合法上下文 id`,
      })
    }
    for (const target of valid) {
      if (!byId.has(target)) {
        findings.push({
          kind: 'broken_link',
          noteId: note.id,
          id,
          detail: `链接目标 ${target} 不存在或已归档`,
        })
      }
    }
    if (note.scope !== 'system' && !store.scopeExists(note.scope, note.scopeId)) {
      findings.push({
        kind: 'orphan_scope',
        noteId: note.id,
        id,
        detail: `${note.scope} ${note.scopeId} 已不存在`,
      })
    }
    if (note.body.length > CONTEXT_BODY_MAX) {
      findings.push({
        kind: 'oversized_note',
        noteId: note.id,
        id,
        detail: `正文 ${note.body.length} 字符，超过单条上限 ${CONTEXT_BODY_MAX}`,
      })
    }
    if (note.scope === 'system') systemChars += note.body.length + note.title.length + 16
  }

  if (systemChars > budget) {
    findings.push({
      kind: 'system_over_budget',
      noteId: 0,
      id: 'system',
      detail: `系统层约 ${systemChars} 字符，超过总预算 ${budget}`,
    })
  }
  return findings
}
