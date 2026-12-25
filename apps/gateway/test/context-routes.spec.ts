import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { buildApp } from '../src/http/app.js'
import { migrate, openDb } from '../src/db.js'
import { SessionStore } from '../src/auth/sessions.js'
import { hashPassword } from '../src/auth/password.js'
import { ContextStore } from '../src/context/store.js'

// Deterministic test-only password (no real credentials).
const PASSWORD = ['Ctx', 'Pass', '123'].join('')
const LEGACY_MIGRATIONS = ['001-init.sql', '002-tenant.sql', '003-user-secrets.sql']

type Db = ReturnType<typeof openDb>
type App = ReturnType<typeof buildApp>

const tempDirs: string[] = []
afterAll(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function applyLegacyMigrations(db: Db): void {
  for (const file of LEGACY_MIGRATIONS) {
    const sql = readFileSync(new URL(`../src/migrations/${file}`, import.meta.url), 'utf8')
    db.exec(sql)
    db.prepare('insert into schema_migrations (version, applied_at) values (?, ?)').run(
      file,
      new Date().toISOString(),
    )
  }
}

/** root=1(admin) alice=2 bob=3；alice/bob 是 004 默认项目的 member。 */
async function seedLegacyData(db: Db): Promise<void> {
  db.prepare(
    "insert into roles(id, parent_id, name, kind) values (1, null, '管理员', 'admin'), (2, null, '开发', 'category')",
  ).run()
  const hash = await hashPassword(PASSWORD)
  const insert = db.prepare(
    `insert into users (id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (?, ?, ?, ?, ?, 'active', '2026-01-01T00:00:00.000Z', 0)`,
  )
  insert.run(1, 'root', 'Root', 1, hash)
  insert.run(2, 'alice', 'Alice', 2, hash)
  insert.run(3, 'bob', 'Bob', 2, hash)
}

async function setup(): Promise<{ db: Db; app: App; exportDir: string }> {
  const db = openDb(':memory:')
  applyLegacyMigrations(db)
  await seedLegacyData(db)
  migrate(db)
  const exportDir = mkdtempSync(join(tmpdir(), 'hundred-artisans-context-export-'))
  tempDirs.push(exportDir)
  const app = buildApp({
    db,
    sessions: new SessionStore(db),
    contextExportDir: exportDir,
    contextBudget: 12000,
  })
  return { db, app, exportDir }
}

function rawCookies(setCookie: string | string[] | undefined): string[] {
  expect(setCookie).toBeDefined()
  return Array.isArray(setCookie) ? setCookie.map(String) : [String(setCookie)]
}

function cookieValue(cookies: string[], name: string): string | undefined {
  for (const raw of cookies) {
    const pair = raw.split(';')[0]
    const separator = pair.indexOf('=')
    if (separator === -1) continue
    if (pair.slice(0, separator) !== name) continue
    return pair.slice(separator + 1)
  }
  return undefined
}

async function headersFor(
  app: App,
  username: string,
): Promise<{ cookie: string; 'x-csrf-token': string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username, password: PASSWORD },
  })
  expect(res.statusCode).toBe(200)
  const cookies = rawCookies(res.headers['set-cookie'])
  return {
    cookie: cookies.map((raw) => raw.split(';')[0]).join('; '),
    'x-csrf-token': cookieValue(cookies, 'ha_csrf')!,
  }
}

test('a user manages own notes; other users cannot read or edit them', async () => {
  const { app } = await setup()
  const alice = await headersFor(app, 'alice')
  const bob = await headersFor(app, 'bob')
  const root = await headersFor(app, 'root')

  // 写方法缺 CSRF → 403。
  const noCsrf = await app.inject({
    method: 'POST',
    url: '/api/me/context/notes',
    headers: { cookie: alice.cookie },
    payload: { slug: 'prefs', title: '偏好', body: '' },
  })
  expect(noCsrf.statusCode).toBe(403)
  expect(noCsrf.json()).toEqual({ error: 'csrf' })

  const created = await app.inject({
    method: 'POST',
    url: '/api/me/context/notes',
    headers: alice,
    payload: { slug: 'prefs', title: '偏好', body: '默认用中文回答。见 [[system/workspace]]' },
  })
  expect(created.statusCode).toBe(201)
  const note = (created.json() as { note: { id: number; slug: string; version: number } }).note
  expect(note.slug).toBe('prefs')

  const effective = await app.inject({
    method: 'GET',
    url: '/api/context/effective',
    headers: { cookie: alice.cookie },
  })
  expect(effective.statusCode).toBe(200)
  const markdown = (effective.json() as { effective: { markdown: string; fingerprint: string } })
    .effective.markdown
  expect(markdown).toContain('默认用中文回答')
  expect(markdown).toContain('[[system/workspace]]')

  // 可见性：本人 200、他人 404、admin 200。
  for (const [headers, expected] of [
    [{ cookie: alice.cookie }, 200],
    [{ cookie: bob.cookie }, 404],
    [{ cookie: root.cookie }, 200],
  ] as const) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/context/notes/${note.id}`,
      headers,
    })
    expect(res.statusCode).toBe(expected)
  }

  const bobEdit = await app.inject({
    method: 'PUT',
    url: `/api/me/context/notes/${note.id}`,
    headers: bob,
    payload: { body: 'hijack' },
  })
  expect(bobEdit.statusCode).toBe(404)

  const updated = await app.inject({
    method: 'PUT',
    url: `/api/me/context/notes/${note.id}`,
    headers: alice,
    payload: { body: '默认用中文回答（v2）' },
  })
  expect(updated.statusCode).toBe(200)
  expect((updated.json() as { note: { version: number } }).note.version).toBe(2)

  const me = await app.inject({
    method: 'GET',
    url: '/api/me/context',
    headers: { cookie: alice.cookie },
  })
  expect(me.statusCode).toBe(200)
  const meBody = me.json() as { notes: Array<{ slug: string }>; effective: unknown }
  expect(meBody.notes.map((item) => item.slug)).toEqual(['prefs'])
  expect(meBody.effective).toBeDefined()

  const deleted = await app.inject({
    method: 'DELETE',
    url: `/api/me/context/notes/${note.id}`,
    headers: alice,
  })
  expect(deleted.statusCode).toBe(204)
  const after = await app.inject({
    method: 'GET',
    url: '/api/context/effective',
    headers: { cookie: alice.cookie },
  })
  expect((after.json() as { effective: { markdown: string } }).effective.markdown).not.toContain(
    '默认用中文回答',
  )
})

test('admin CRUD, revisions, revert, lint and export; non-admins are refused', async () => {
  const { app, exportDir } = await setup()
  const root = await headersFor(app, 'root')
  const alice = await headersFor(app, 'alice')

  const refused = await app.inject({
    method: 'POST',
    url: '/api/admin/context/notes',
    headers: alice,
    payload: { scope: 'system', slug: 'x', title: 'X', body: '' },
  })
  expect(refused.statusCode).toBe(403)

  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/context/notes',
    headers: root,
    payload: { scope: 'system', slug: 'ops-nightly', title: '夜间任务', body: 'v1 正文' },
  })
  expect(created.statusCode).toBe(201)
  const id = (created.json() as { note: { id: number } }).note.id

  const duplicate = await app.inject({
    method: 'POST',
    url: '/api/admin/context/notes',
    headers: root,
    payload: { scope: 'system', slug: 'ops-nightly', title: '夜间任务', body: '' },
  })
  expect(duplicate.statusCode).toBe(409)
  expect(duplicate.json()).toEqual({ error: 'note_exists' })

  const invalid = await app.inject({
    method: 'POST',
    url: '/api/admin/context/notes',
    headers: root,
    payload: { scope: 'system', slug: 'Bad Slug', title: 'X', body: '' },
  })
  expect(invalid.statusCode).toBe(400)
  expect(invalid.json()).toEqual({ error: 'invalid_slug' })

  const updated = await app.inject({
    method: 'PUT',
    url: `/api/admin/context/notes/${id}`,
    headers: root,
    payload: { body: 'v2 正文' },
  })
  expect(updated.statusCode).toBe(200)
  expect((updated.json() as { note: { version: number } }).note.version).toBe(2)

  const revisions = await app.inject({
    method: 'GET',
    url: `/api/admin/context/notes/${id}/revisions`,
    headers: { cookie: root.cookie },
  })
  expect(revisions.statusCode).toBe(200)
  expect(
    (revisions.json() as { revisions: Array<{ version: number; body: string }> }).revisions,
  ).toEqual([expect.objectContaining({ version: 1, body: 'v1 正文' })])

  const reverted = await app.inject({
    method: 'POST',
    url: `/api/admin/context/notes/${id}/revert`,
    headers: root,
    payload: { version: 1 },
  })
  expect(reverted.statusCode).toBe(200)
  expect((reverted.json() as { note: { body: string; version: number } }).note).toMatchObject({
    body: 'v1 正文',
    version: 3,
  })

  const lint = await app.inject({
    method: 'GET',
    url: '/api/admin/context/lint',
    headers: { cookie: root.cookie },
  })
  expect(lint.statusCode).toBe(200)
  expect(Array.isArray((lint.json() as { findings: unknown[] }).findings)).toBe(true)

  const exported = await app.inject({
    method: 'POST',
    url: '/api/admin/context/export',
    headers: root,
  })
  expect(exported.statusCode).toBe(200)
  const result = exported.json() as { dir: string; notes: number; files: number }
  expect(result.dir).toBe(exportDir)
  expect(result.notes).toBe(4)
  expect(result.files).toBe(6)
  expect(readFileSync(join(exportDir, 'system', 'ops-nightly.md'), 'utf8')).toContain('v1 正文')
})

test('proposals: owner decides own; others get 404; decided proposals get 409', async () => {
  const { db, app } = await setup()
  const store = new ContextStore(db)
  const root = await headersFor(app, 'root')
  const alice = await headersFor(app, 'alice')
  const bob = await headersFor(app, 'bob')

  const bobProposal = store.createProposal({
    scope: 'user',
    scopeId: 3,
    slug: 'prefs',
    title: '回复偏好',
    body: '默认用中文回答',
    rationale: '3 次跨 2 会话',
    evidence: { occurrences: 3 },
  })

  // alice 不能看到/处理 bob 的提议。
  const foreign = await app.inject({
    method: 'POST',
    url: `/api/me/context/proposals/${bobProposal.id}/apply`,
    headers: alice,
  })
  expect(foreign.statusCode).toBe(404)

  const applied = await app.inject({
    method: 'POST',
    url: `/api/me/context/proposals/${bobProposal.id}/apply`,
    headers: bob,
  })
  expect(applied.statusCode).toBe(200)
  const appliedBody = applied.json() as {
    proposal: { status: string }
    note: { scope: string; scopeId: number; slug: string; body: string }
  }
  expect(appliedBody.proposal.status).toBe('applied')
  expect(appliedBody.note).toMatchObject({
    scope: 'user',
    scopeId: 3,
    slug: 'prefs',
    body: '默认用中文回答',
  })

  const again = await app.inject({
    method: 'POST',
    url: `/api/me/context/proposals/${bobProposal.id}/apply`,
    headers: bob,
  })
  expect(again.statusCode).toBe(409)
  expect(again.json()).toEqual({ error: 'proposal_decided' })

  // admin 可以替 alice 审批提议。
  const aliceProposal = store.createProposal({
    scope: 'user',
    scopeId: 2,
    slug: 'style',
    title: '风格',
    body: '简洁',
  })
  const adminApply = await app.inject({
    method: 'POST',
    url: `/api/admin/context/proposals/${aliceProposal.id}/apply`,
    headers: root,
  })
  expect(adminApply.statusCode).toBe(200)
  expect((adminApply.json() as { proposal: { status: string } }).proposal.status).toBe('applied')
})

test('project context: members read, only owner/admin write, strangers get 404', async () => {
  const { db, app } = await setup()
  const store = new ContextStore(db)
  const root = await headersFor(app, 'root')
  const alice = await headersFor(app, 'alice')
  const bob = await headersFor(app, 'bob')

  // 004 的默认项目：root（admin）是 owner，alice/bob 是 member。
  const read = await app.inject({
    method: 'GET',
    url: '/api/projects/1/context',
    headers: { cookie: alice.cookie },
  })
  expect(read.statusCode).toBe(200)
  expect((read.json() as { canEdit: boolean }).canEdit).toBe(false)

  const memberWrite = await app.inject({
    method: 'POST',
    url: '/api/projects/1/context/notes',
    headers: alice,
    payload: { slug: 'flow', title: '流程', body: 'x' },
  })
  expect(memberWrite.statusCode).toBe(403)

  const ownerWrite = await app.inject({
    method: 'POST',
    url: '/api/projects/1/context/notes',
    headers: root,
    payload: { slug: 'flow', title: '流程', body: '先跑 E2E' },
  })
  expect(ownerWrite.statusCode).toBe(201)

  // 项目笔记会进入成员 alice 的生效上下文，但不会进入非成员。
  const effective = await app.inject({
    method: 'GET',
    url: '/api/context/effective',
    headers: { cookie: alice.cookie },
  })
  expect((effective.json() as { effective: { markdown: string } }).effective.markdown).toContain(
    '先跑 E2E',
  )

  // 无成员的项目：成员与陌生人都 404（反枚举），全局 admin 仍可见。
  db.prepare(
    "insert into projects(id, name, description, created_by, created_at, updated_at) values (2, '私有项目', '', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
  ).run()
  for (const headers of [{ cookie: alice.cookie }, { cookie: bob.cookie }]) {
    const res = await app.inject({ method: 'GET', url: '/api/projects/2/context', headers })
    expect(res.statusCode).toBe(404)
  }
  const adminRead = await app.inject({
    method: 'GET',
    url: '/api/projects/2/context',
    headers: { cookie: root.cookie },
  })
  expect(adminRead.statusCode).toBe(200)

  // 项目提议：member 不能审批，owner 可以。
  const proposal = store.createProposal({
    scope: 'project',
    scopeId: 1,
    slug: 'flow',
    title: '流程（提议）',
    body: '先跑 E2E',
  })
  const memberApply = await app.inject({
    method: 'POST',
    url: `/api/projects/1/context/proposals/${proposal.id}/apply`,
    headers: alice,
  })
  expect(memberApply.statusCode).toBe(403)
  const ownerApply = await app.inject({
    method: 'POST',
    url: `/api/projects/1/context/proposals/${proposal.id}/apply`,
    headers: root,
  })
  expect(ownerApply.statusCode).toBe(200)
})

test('audit records context changes without note bodies', async () => {
  const { db, app } = await setup()
  const root = await headersFor(app, 'root')
  const marker = 'AUDIT_MARKER_BODY_SHOULD_NOT_BE_LOGGED'

  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/context/notes',
    headers: root,
    payload: { scope: 'system', slug: 'audit-demo', title: '审计', body: marker },
  })
  expect(created.statusCode).toBe(201)

  const rows = db
    .prepare("select kind, target, detail_json from audit_events where kind like 'context.%' order by id")
    .all() as Array<{ kind: string; target: string | null; detail_json: string }>
  expect(rows.length).toBeGreaterThan(0)
  const createRow = rows.find((row) => row.kind === 'context.note.create')
  expect(createRow?.target).toBe('audit-demo')
  expect(createRow?.detail_json).toContain('"length"')
  for (const row of rows) {
    expect(row.detail_json).not.toContain(marker)
  }
})
