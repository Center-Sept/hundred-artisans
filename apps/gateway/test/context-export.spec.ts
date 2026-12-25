import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { contextExportPath, exportContext } from '../src/context/export.js'
import { ContextStore } from '../src/context/store.js'
import { migrate, openDb } from '../src/db.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-export-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function setup(): ContextStore {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id, parent_id, name, kind) values (1, null, '开发', 'category')").run()
  db.prepare(
    `insert into users (id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (1, 'alice', 'Alice', 1, 'x', 'active', '2026-01-01T00:00:00.000Z', 0)`,
  ).run()
  return new ContextStore(db)
}

test('exports one markdown file per note with frontmatter, plus backlinks and graph', () => {
  const store = setup()
  const dir = tempDir()
  const note = store.create({
    scope: 'user',
    scopeId: 1,
    slug: 'prefs',
    title: '我的偏好',
    body: '用中文回答。见 [[system/workspace]]',
  })
  expect(contextExportPath(dir, note)).toBe(join(dir, 'user', '1', 'prefs.md'))

  const result = exportContext(store, dir, () => new Date('2026-12-08T12:00:00.000Z'))
  // 3 条 seed + 1 条用户笔记 = 4 个 .md，另加 _backlinks.md 与 _graph.json。
  expect(result.notes).toBe(4)
  expect(result.files).toBe(6)
  expect(result.generatedAt).toBe('2026-12-08T12:00:00.000Z')

  const userFile = join(dir, 'user', '1', 'prefs.md')
  expect(existsSync(userFile)).toBe(true)
  const content = readFileSync(userFile, 'utf8')
  expect(content).toContain('id: user/1/prefs')
  expect(content).toContain('scope: user')
  expect(content).toContain('scopeId: 1')
  expect(content).toContain('title: "我的偏好"')
  expect(content).toContain('version: 1')
  expect(content).toContain('source: manual')
  expect(content).toContain('用中文回答')
  expect(existsSync(join(dir, 'system', 'workspace.md'))).toBe(true)

  const backlinks = readFileSync(join(dir, '_backlinks.md'), 'utf8')
  expect(backlinks).toContain('## system/workspace')
  expect(backlinks).toContain('- [[user/1/prefs]]')

  const graph = JSON.parse(readFileSync(join(dir, '_graph.json'), 'utf8')) as {
    nodes: Array<{ id: string }>
    backlinks: Record<string, string[]>
  }
  expect(graph.nodes.map((node) => node.id)).toContain('user/1/prefs')
  expect(graph.backlinks['system/workspace']).toContain('user/1/prefs')
})

test('export only writes: unrelated files in the target directory are preserved', () => {
  const store = setup()
  const dir = tempDir()
  const keep = join(dir, 'notes.md')
  writeFileSync(keep, 'human notes\n', 'utf8')
  exportContext(store, dir)
  expect(readFileSync(keep, 'utf8')).toBe('human notes\n')
})

test('archived notes are not exported', () => {
  const store = setup()
  const dir = tempDir()
  const note = store.create({ scope: 'user', scopeId: 1, slug: 'gone', title: '撤销', body: '' })
  store.archive(note.id)
  exportContext(store, dir)
  expect(existsSync(join(dir, 'user', '1', 'gone.md'))).toBe(false)
})
