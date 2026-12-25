import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { contextNoteId, type ContextNote } from '@hundred-artisans/shared'
import { buildGraph } from './links.js'
import { ContextStore } from './store.js'

export interface ContextExportResult {
  dir: string
  notes: number
  files: number
  generatedAt: string
}

/** 导出路径与笔记 id 对齐，Obsidian 可直接把导出目录当 vault 打开。 */
export function contextExportPath(dir: string, note: ContextNote): string {
  if (note.scope === 'system') return join(dir, 'system', `${note.slug}.md`)
  return join(dir, note.scope, String(note.scopeId), `${note.slug}.md`)
}

function frontmatter(note: ContextNote): string {
  return [
    '---',
    `id: ${contextNoteId(note.scope, note.scopeId, note.slug)}`,
    `scope: ${note.scope}`,
    `scopeId: ${note.scopeId}`,
    `slug: ${note.slug}`,
    `title: ${JSON.stringify(note.title)}`,
    `version: ${note.version}`,
    `source: ${note.source}`,
    `updated_at: ${note.updatedAt}`,
    '---',
    '',
  ].join('\n')
}

/**
 * 全量 Markdown 快照（admin 视角）：每条 active 笔记一个文件，外加
 * `_backlinks.md`（反向链接清单）与 `_graph.json`（链接图，供工具消费）。
 * 只写不删：导出目录里其它文件（例如人工笔记）保持原样。
 */
export function exportContext(
  store: ContextStore,
  dir: string,
  now: () => Date = () => new Date(),
): ContextExportResult {
  const notes = store.listAll()
  const generatedAt = now().toISOString()
  mkdirSync(dir, { recursive: true })

  let files = 0
  for (const note of notes) {
    const path = contextExportPath(dir, note)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, `${frontmatter(note)}${note.body}\n`, 'utf8')
    files++
  }

  const graph = buildGraph(
    notes.map((note) => ({ id: contextNoteId(note.scope, note.scopeId, note.slug), body: note.body })),
  )

  const backlinkLines = ['# 反向链接', '', `生成时间: ${generatedAt}`, '']
  for (const note of notes) {
    const id = contextNoteId(note.scope, note.scopeId, note.slug)
    const sources = graph.backlinks[id] ?? []
    backlinkLines.push(`## ${id}`, '')
    if (sources.length === 0) backlinkLines.push('（无）')
    else for (const source of sources) backlinkLines.push(`- [[${source}]]`)
    backlinkLines.push('')
  }
  writeFileSync(join(dir, '_backlinks.md'), `${backlinkLines.join('\n')}\n`, 'utf8')
  files++

  writeFileSync(
    join(dir, '_graph.json'),
    `${JSON.stringify(
      {
        generatedAt,
        nodes: notes.map((note) => ({
          id: contextNoteId(note.scope, note.scopeId, note.slug),
          scope: note.scope,
          scopeId: note.scopeId,
          title: note.title,
          version: note.version,
          source: note.source,
        })),
        links: graph.links,
        backlinks: graph.backlinks,
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  files++

  return { dir, notes: notes.length, files, generatedAt }
}
