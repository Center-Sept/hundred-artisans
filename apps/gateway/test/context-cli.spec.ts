import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { migrate, openDb } from '../src/db.js'

/**
 * CLI 契约测试：夜间任务通过 `docker exec … node /app/dist/cli/context.js` 调用。
 * 这里用 tsx 直接跑源码，验证参数解析、夜间写入边界（system/role、禁 safety、≤1200）
 * 与 propose/apply 闭环。数据库是临时文件，跑完删除。
 */

const dirs: string[] = []
const CLI = new URL('../src/cli/context.ts', import.meta.url).pathname

afterAll(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setupDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-context-cli-'))
  dirs.push(dir)
  const dbPath = join(dir, 'hundred-artisans.db')
  const db = openDb(dbPath)
  migrate(db)
  db.prepare("insert into roles(id, parent_id, name, kind) values (1, null, '开发', 'category')").run()
  db.prepare(
    `insert into users (id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (1, 'alice', 'Alice', 1, 'x', 'active', '2026-01-01T00:00:00.000Z', 0)`,
  ).run()
  db.close()
  return dbPath
}

function run(dbPath: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync(process.execPath, ['--import', 'tsx', CLI, ...args], {
    env: { ...process.env, DB_PATH: dbPath, PATH: process.env.PATH ?? '', ...env },
    encoding: 'utf8',
  })
}

function runFails(dbPath: string, args: string[]): string {
  try {
    run(dbPath, args)
  } catch (error) {
    const failure = error as { status?: number; stderr?: string; stdout?: string }
    expect(failure.status).toBe(2)
    return `${failure.stdout ?? ''}${failure.stderr ?? ''}`
  }
  throw new Error('expected the CLI to exit with status 2')
}

test('nightly upsert is limited to system/role, never system/safety, and respects the 1200-char cap', () => {
  const dbPath = setupDb()

  const out = run(dbPath, [
    'upsert',
    '--scope',
    'system',
    '--slug',
    'nightly-tools',
    '--title',
    '工具误用',
    '--body',
    '先 nacos_list 再查询',
    '--source',
    'nightly',
  ])
  expect((JSON.parse(out) as { note: { slug: string; source: string } }).note).toMatchObject({
    slug: 'nightly-tools',
    source: 'nightly',
  })

  expect(
    runFails(dbPath, [
      'upsert',
      '--scope',
      'user',
      '--scope-id',
      '1',
      '--slug',
      'x',
      '--title',
      'X',
      '--body',
      'y',
      '--source',
      'nightly',
    ]),
  ).toContain('limited to system and role')
  expect(
    runFails(dbPath, [
      'upsert',
      '--scope',
      'system',
      '--slug',
      'safety',
      '--title',
      '安全',
      '--body',
      'y',
      '--source',
      'nightly',
    ]),
  ).toContain('human-only')
  expect(
    runFails(dbPath, [
      'upsert',
      '--scope',
      'system',
      '--slug',
      'too-long',
      '--title',
      '太长',
      '--body',
      'x'.repeat(1201),
      '--source',
      'nightly',
    ]),
  ).toContain('1200 characters')

  const list = JSON.parse(run(dbPath, ['list', '--scope', 'system'])) as {
    notes: Array<{ slug: string; body?: string }>
  }
  expect(list.notes.map((note) => note.slug)).toContain('nightly-tools')
  // list 不打印正文。
  expect(list.notes.every((note) => note.body === undefined)).toBe(true)
})

test('nightly mode cannot archive/revert user notes or system/safety, nor decide proposals', () => {
  const dbPath = setupDb()

  const userNote = JSON.parse(
    run(dbPath, ['upsert', '--scope', 'user', '--scope-id', '1', '--slug', 'prefs', '--title', '偏好', '--body', '中文']),
  ) as { note: { id: number } }
  const systemNote = JSON.parse(
    run(dbPath, [
      'upsert',
      '--scope',
      'system',
      '--slug',
      'nightly-tools',
      '--title',
      '工具',
      '--body',
      '先 nacos_list',
    ]),
  ) as { note: { id: number } }

  // 夜间只能归档/回滚 system/role，且不能碰人工专属的 system/safety。
  expect(runFails(dbPath, ['archive', String(userNote.note.id), '--source', 'nightly'])).toContain(
    'limited to system and role',
  )
  const systemList = JSON.parse(run(dbPath, ['list', '--scope', 'system'])) as {
    notes: Array<{ id: number; slug: string }>
  }
  const safety = systemList.notes.find((note) => note.slug === 'safety')
  expect(safety).toBeDefined()
  expect(runFails(dbPath, ['archive', String(safety!.id), '--source', 'nightly'])).toContain('human-only')
  const archived = JSON.parse(run(dbPath, ['archive', String(systemNote.note.id), '--source', 'nightly'])) as {
    note: { status: string }
  }
  expect(archived.note.status).toBe('archived')

  // revert 同样受作用域与正文上限约束（不能借旧版本塞进超长正文）。
  run(dbPath, ['upsert', '--scope', 'user', '--scope-id', '1', '--slug', 'prefs', '--title', '偏好', '--body', '中文2'])
  expect(
    runFails(dbPath, ['revert', String(userNote.note.id), '--version', '1', '--source', 'nightly']),
  ).toContain('limited to system and role')

  const longNote = JSON.parse(
    run(dbPath, [
      'upsert',
      '--scope',
      'system',
      '--slug',
      'long-note',
      '--title',
      '长笔记',
      '--body',
      'x'.repeat(1300),
    ]),
  ) as { note: { id: number } }
  run(dbPath, ['upsert', '--scope', 'system', '--slug', 'long-note', '--title', '长笔记', '--body', '短'])
  expect(
    runFails(dbPath, ['revert', String(longNote.note.id), '--version', '1', '--source', 'nightly']),
  ).toContain('1200 characters')

  // 提议必须人工审批：nightly 一律拒绝，reviewer 必须是真实用户。
  const proposed = JSON.parse(
    run(dbPath, ['propose', '--scope', 'user', '--scope-id', '1', '--slug', 'other', '--title', 'O', '--body', '']),
  ) as { proposal: { id: number } }
  expect(runFails(dbPath, ['apply', String(proposed.proposal.id), '--source', 'nightly'])).toContain(
    'must not apply or reject',
  )
  expect(runFails(dbPath, ['reject', String(proposed.proposal.id), '--source', 'nightly'])).toContain(
    'must not apply or reject',
  )
  expect(runFails(dbPath, ['apply', String(proposed.proposal.id), '--reviewer', '999'])).toContain(
    'not an existing user',
  )
  const applied = JSON.parse(run(dbPath, ['apply', String(proposed.proposal.id), '--reviewer', '1'])) as {
    proposal: { status: string }
  }
  expect(applied.proposal.status).toBe('applied')
}, 30000)

test('propose → apply creates the user note; reject keeps the record', () => {
  const dbPath = setupDb()
  const proposed = JSON.parse(
    run(dbPath, [
      'propose',
      '--scope',
      'user',
      '--scope-id',
      '1',
      '--slug',
      'prefs',
      '--title',
      '回复偏好',
      '--body',
      '默认用中文',
      '--rationale',
      '3 次跨 2 会话',
      '--evidence-json',
      '{"occurrences":3,"sessions":2}',
    ]),
  ) as { proposal: { id: number; status: string } }
  expect(proposed.proposal.status).toBe('pending')

  const applied = JSON.parse(run(dbPath, ['apply', String(proposed.proposal.id), '--reviewer', '1'])) as {
    proposal: { status: string }
    note: { slug: string; body: string; source: string }
  }
  expect(applied.proposal.status).toBe('applied')
  expect(applied.note).toMatchObject({ slug: 'prefs', body: '默认用中文', source: 'manual' })

  const second = JSON.parse(
    run(dbPath, ['propose', '--scope', 'user', '--scope-id', '1', '--slug', 'other', '--title', 'O', '--body', '']),
  ) as { proposal: { id: number } }
  const rejected = JSON.parse(run(dbPath, ['reject', String(second.proposal.id)])) as {
    proposal: { status: string }
  }
  expect(rejected.proposal.status).toBe('rejected')
})

test('get/revisions/archive accept stable ids as well as numeric ids', () => {
  const dbPath = setupDb()

  const created = JSON.parse(
    run(dbPath, [
      'upsert',
      '--scope',
      'system',
      '--slug',
      'stable',
      '--title',
      '稳定 ID',
      '--body',
      '第一版',
    ]),
  ) as { note: { id: number } }
  run(dbPath, ['upsert', '--scope', 'system', '--slug', 'stable', '--title', '稳定 ID', '--body', '第二版'])
  const userNote = JSON.parse(
    run(dbPath, ['upsert', '--scope', 'user', '--scope-id', '1', '--slug', 'prefs', '--title', '偏好', '--body', '中文']),
  ) as { note: { id: number } }

  // 稳定 id 与数字 id 取到同一条笔记；正文只在 get 里输出。
  const byStable = JSON.parse(run(dbPath, ['get', 'system/stable'])) as {
    note: { id: number; body: string }
  }
  expect(byStable.note).toMatchObject({ id: created.note.id, body: '第二版' })
  const byNumeric = JSON.parse(run(dbPath, ['get', String(created.note.id)])) as {
    note: { id: number; body: string }
  }
  expect(byNumeric.note).toMatchObject({ id: created.note.id, body: '第二版' })
  const userByStable = JSON.parse(run(dbPath, ['get', 'user/1/prefs'])) as {
    note: { id: number; body: string }
  }
  expect(userByStable.note).toMatchObject({ id: userNote.note.id, body: '中文' })

  // revisions / archive 同样接受稳定 id；归档后仍可按稳定 id 读取。
  const revisions = JSON.parse(run(dbPath, ['revisions', 'system/stable'])) as {
    revisions: Array<{ version: number; body: string }>
  }
  expect(revisions.revisions.map((item) => item.version)).toContain(1)
  const archived = JSON.parse(run(dbPath, ['archive', 'system/stable'])) as {
    note: { status: string }
  }
  expect(archived.note.status).toBe('archived')
  const afterArchive = JSON.parse(run(dbPath, ['get', 'system/stable'])) as {
    note: { status: string }
  }
  expect(afterArchive.note.status).toBe('archived')

  // 非法与不存在的稳定 id 给出可执行提示，而不是静默按 NaN 查找。
  expect(runFails(dbPath, ['get', 'system/Bad_Slug'])).toContain('invalid note id')
  expect(runFails(dbPath, ['get', 'system/missing'])).toContain('does not exist')
  expect(runFails(dbPath, ['get', 'role/9/missing'])).toContain('does not exist')
})
