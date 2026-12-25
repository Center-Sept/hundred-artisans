import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { migrate, openDb } from '../src/db.js'

/**
 * kb import CLI 契约测试：`docker exec … node /app/dist/cli/kb.js import …`。
 * 覆盖幂等（created→skipped→updated）、归档不复活、敏感文件拦截（且值不出现在输出）、
 * dry-run 不写库不写审计、归属参数校验。数据库与文档目录都用临时文件，跑完删除。
 */

const dirs: string[] = []
const CLI = new URL('../src/cli/kb.ts', import.meta.url).pathname

afterAll(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setupDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-kb-cli-'))
  dirs.push(dir)
  const dbPath = join(dir, 'hundred-artisans.db')
  const db = openDb(dbPath)
  migrate(db)
  db.prepare("insert into roles(id, parent_id, name, kind) values (1, null, '开发', 'category')").run()
  db.prepare(
    `insert into users (id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (1, 'alice', 'Alice', 1, 'x', 'active', '2026-01-01T00:00:00.000Z', 0)`,
  ).run()
  db.prepare(
    "insert into projects(name,description,is_system,created_by,created_at,updated_at) values ('Alpha','',0,1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')",
  ).run()
  db.close()
  return dbPath
}

function makeDocs(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-kb-docs-'))
  dirs.push(dir)
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  return dir
}

function run(dbPath: string, args: string[]): string {
  return execFileSync(process.execPath, ['--import', 'tsx', CLI, ...args], {
    env: { ...process.env, DB_PATH: dbPath, PATH: process.env.PATH ?? '' },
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

interface ImportReport {
  dryRun: boolean
  created: number
  updated: number
  skipped: number
  sensitiveBlocked: number
  files: Array<{ path: string; action: string; reason?: string; sensitive?: string[] }>
}

function query(dbPath: string, sql: string): Array<Record<string, unknown>> {
  const db = openDb(dbPath)
  try {
    return db.prepare(sql).all() as Array<Record<string, unknown>>
  } finally {
    db.close()
  }
}

const GUIDE = [
  '---',
  'title: 发信限频指南',
  'summary: 阈值与口径',
  'tags: guide, 策略',
  '---',
  '',
  '# 发信限频指南',
  '',
  '每日限额默认 **500** 封。',
].join('\n')

test('dry-run reports without writing articles or audit', () => {
  const dbPath = setupDb()
  const docs = makeDocs({ 'guide.md': GUIDE, 'notes/faq.md': '# FAQ\n\n常见问题。' })

  const report = JSON.parse(
    run(dbPath, ['import', '--dir', docs, '--scope', 'tenant', '--dry-run']),
  ) as ImportReport

  expect(report).toMatchObject({ dryRun: true, created: 2, updated: 0, skipped: 0 })
  expect(query(dbPath, 'select count(*) as n from kb_articles')[0]).toMatchObject({ n: 0 })
  expect(query(dbPath, 'select count(*) as n from audit_events')[0]).toMatchObject({ n: 0 })
})

test('import is idempotent: created → unchanged → updated, with version bump and audit', () => {
  const dbPath = setupDb()
  const docs = makeDocs({ 'guide.md': GUIDE })

  const first = JSON.parse(
    run(dbPath, ['import', '--dir', docs, '--scope', 'tenant', '--publish', '--source', 'nightly-docs']),
  ) as ImportReport
  expect(first).toMatchObject({ created: 1, updated: 0, skipped: 0, sensitiveBlocked: 0 })

  const article = query(
    dbPath,
    "select title, summary, status, version, import_source, import_path from kb_articles",
  )[0]
  expect(article).toMatchObject({
    title: '发信限频指南',
    summary: '阈值与口径',
    status: 'published',
    version: 1,
    import_source: 'nightly-docs',
    import_path: 'guide.md',
  })
  const audit = query(dbPath, "select kind, detail_json from audit_events where kind = 'kb.article.import'")
  expect(audit).toHaveLength(1)
  expect(audit[0]).toMatchObject({ kind: 'kb.article.import' })

  const second = JSON.parse(
    run(dbPath, ['import', '--dir', docs, '--scope', 'tenant', '--publish', '--source', 'nightly-docs']),
  ) as ImportReport
  expect(second).toMatchObject({ created: 0, updated: 0, skipped: 1 })

  writeFileSync(join(docs, 'guide.md'), GUIDE.replace('**500**', '**300**'))
  const third = JSON.parse(
    run(dbPath, ['import', '--dir', docs, '--scope', 'tenant', '--publish', '--source', 'nightly-docs']),
  ) as ImportReport
  expect(third).toMatchObject({ created: 0, updated: 1, skipped: 0 })
  expect(
    query(dbPath, 'select version, body from kb_articles')[0],
  ).toMatchObject({ version: 2 })
})

test('archived articles are not revived by reimport', () => {
  const dbPath = setupDb()
  const docs = makeDocs({ 'guide.md': GUIDE })
  run(dbPath, ['import', '--dir', docs, '--scope', 'tenant', '--source', 'nightly-docs'])

  const db = openDb(dbPath)
  db.prepare("update kb_articles set status = 'archived'").run()
  db.close()

  const report = JSON.parse(
    run(dbPath, ['import', '--dir', docs, '--scope', 'tenant', '--source', 'nightly-docs']),
  ) as ImportReport
  expect(report.skipped).toBe(1)
  expect(report.files[0]).toMatchObject({ action: 'skipped', reason: 'archived' })
  expect(query(dbPath, 'select status from kb_articles')[0]).toMatchObject({ status: 'archived' })
})

test('sensitive files are blocked and the matched value never appears in the report', () => {
  const dbPath = setupDb()
  const secretValue = 'DUMMY_SECRET_2'
  const docs = makeDocs({
    'ok.md': '# 正常文档\n正文。',
    'leak.md': `# 部署说明\n\npassword=${secretValue}\n`,
  })

  const out = run(dbPath, ['import', '--dir', docs, '--scope', 'tenant', '--source', 'nightly-docs'])
  const report = JSON.parse(out) as ImportReport

  expect(report).toMatchObject({ created: 1, sensitiveBlocked: 1 })
  expect(report.files.find((file) => file.path === 'leak.md')).toMatchObject({
    action: 'blocked',
    reason: 'sensitive',
    sensitive: ['secret-assignment'],
  })
  expect(out).not.toContain(secretValue)
  expect(query(dbPath, 'select count(*) as n from kb_articles')[0]).toMatchObject({ n: 1 })
})

test('scope ownership flags are validated strictly', () => {
  const dbPath = setupDb()
  const docs = makeDocs({ 'guide.md': GUIDE })

  expect(runFails(dbPath, ['import', '--dir', docs, '--scope', 'project'])).toContain('--project-id')
  expect(
    runFails(dbPath, ['import', '--dir', docs, '--scope', 'tenant', '--project-id', '1']),
  ).toContain('no ownership flag')
  expect(
    runFails(dbPath, ['import', '--dir', docs, '--scope', 'project', '--project-id', '999']),
  ).toContain('does not exist')

  const report = JSON.parse(
    run(dbPath, ['import', '--dir', docs, '--scope', 'project', '--project-id', '1']),
  ) as ImportReport
  expect(report.created).toBe(1)
  expect(
    query(dbPath, 'select scope, project_id, status from kb_articles')[0],
  ).toMatchObject({ scope: 'project', project_id: 1, status: 'draft' })
})
