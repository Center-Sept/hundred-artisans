import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { migrate, openDb } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'
import { ProjectStore, ProjectStoreError } from '../src/projects/store'

// Deterministic test-only password (no real credentials).
const PASSWORD = ['Proj', 'Pass', '123'].join('')
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const LEGACY_MIGRATIONS = ['001-init.sql', '002-tenant.sql', '003-user-secrets.sql']

type Db = ReturnType<typeof openDb>
type App = ReturnType<typeof buildApp>

/**
 * Brings a database up to the pre-004 schema and records the applied versions,
 * so the real `migrate()` afterwards behaves exactly like upgrading an old
 * installation.
 */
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

/** Admin + normal users, inserted before 004 so the migration backfills them. */
async function seedLegacyData(db: Db): Promise<void> {
  db.prepare(
    "insert into roles(id, parent_id, name, kind) values (1, null, '管理员', 'admin'), (2, null, '开发', 'category')",
  ).run()
  const hash = await hashPassword(PASSWORD)
  const insert = db.prepare(
    `insert into users (id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z', 0)`,
  )
  insert.run(1, 'root', 'Root', 1, hash, 'active')
  insert.run(2, 'alice', 'Alice', 2, hash, 'active')
  insert.run(3, 'bob', 'Bob', 2, hash, 'active')
  insert.run(4, 'carol', 'Carol', 2, hash, 'active')
  insert.run(5, 'dave', 'Dave', 2, hash, 'disabled')
}

async function setup() {
  const db = openDb(':memory:')
  applyLegacyMigrations(db)
  await seedLegacyData(db)
  migrate(db)
  const app = buildApp({ db, sessions: new SessionStore(db) })
  return { db, app }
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

function cookieHeader(cookies: string[]): string {
  return cookies.map((raw) => raw.split(';')[0]).join('; ')
}

async function headersFor(app: App, username: string): Promise<{ cookie: string; 'x-csrf-token': string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username, password: PASSWORD },
  })
  expect(res.statusCode).toBe(200)
  const cookies = rawCookies(res.headers['set-cookie'])
  return {
    cookie: cookieHeader(cookies),
    'x-csrf-token': cookieValue(cookies, 'ha_csrf')!,
  }
}

function projectIds(body: unknown): number[] {
  return (body as { projects: Array<{ id: number }> }).projects.map((project) => project.id)
}

function defaultProjectId(db: Db): number {
  const row = db.prepare('select id from projects where is_system = 1').get() as { id: number }
  return row.id
}

async function createProject(
  app: App,
  headers: Record<string, string>,
  name: string,
  description?: string,
): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers,
    payload: description === undefined ? { name } : { name, description },
  })
  expect(res.statusCode).toBe(201)
  return res.json().project.id as number
}

async function addMember(
  app: App,
  headers: Record<string, string>,
  projectId: number,
  userId: number,
  role?: 'owner' | 'member',
): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/members`,
    headers,
    payload: role === undefined ? { userId } : { userId, role },
  })
  expect(res.statusCode).toBe(201)
}

test('004 migrates an old database: default project, all users joined, admins are owners, ISO timestamps, idempotent', async () => {
  const db = openDb(':memory:')
  applyLegacyMigrations(db)
  await seedLegacyData(db)
  migrate(db)

  const projects = db.prepare('select * from projects').all() as Array<Record<string, unknown>>
  expect(projects).toHaveLength(1)
  const project = projects[0]!
  expect(project).toMatchObject({ name: '默认项目', is_system: 1, created_by: null })
  expect(String(project.created_at)).toMatch(ISO)
  expect(String(project.updated_at)).toMatch(ISO)
  expect(new Date(String(project.created_at)).toISOString()).toBe(project.created_at)

  const members = db
    .prepare(
      `select u.username, u.status, r.kind, pm.role, pm.created_at
       from project_members pm
       join users u on u.id = pm.user_id
       join roles r on r.id = u.role_id
       where pm.project_id = ?
       order by u.id`,
    )
    .all(project.id) as Array<{ username: string; status: string; kind: string; role: string; created_at: string }>
  // Every pre-existing user joins the default project, even disabled ones.
  expect(members.map((member) => member.username)).toEqual(['root', 'alice', 'bob', 'carol', 'dave'])
  expect(members[0]).toMatchObject({ username: 'root', kind: 'admin', role: 'owner' })
  for (const member of members.slice(1)) {
    expect(member.role, member.username).toBe('member')
  }
  for (const member of members) {
    expect(member.created_at, member.username).toMatch(ISO)
  }

  // Re-running migrate is a no-op: no second default project or duplicate members.
  migrate(db)
  expect((db.prepare('select count(*) as count from projects').get() as { count: number }).count).toBe(1)
  expect(
    (db.prepare('select count(*) as count from project_members').get() as { count: number }).count,
  ).toBe(5)
  const versions = (db.prepare('select version from schema_migrations').all() as Array<{ version: string }>).map(
    (row) => row.version,
  )
  expect(versions.filter((version) => version === '004-projects.sql')).toHaveLength(1)
})

test('admins list every project; owners and members only list projects they joined', async () => {
  const { db, app } = await setup()
  const adminHeaders = await headersFor(app, 'root')
  const alphaId = await createProject(app, adminHeaders, 'Alpha')
  const defaultId = defaultProjectId(db)

  const adminList = await app.inject({ method: 'GET', url: '/api/projects', headers: adminHeaders })
  expect(adminList.statusCode).toBe(200)
  expect(projectIds(adminList.json())).toEqual([defaultId, alphaId])
  const adminAlpha = (adminList.json().projects as Array<Record<string, unknown>>).find(
    (project) => project.id === alphaId,
  )
  expect(adminAlpha).toMatchObject({ accessRole: 'admin', memberCount: 1, ownerCount: 1, isSystem: false })

  const aliceHeaders = await headersFor(app, 'alice')
  const aliceBefore = await app.inject({ method: 'GET', url: '/api/projects', headers: aliceHeaders })
  expect(projectIds(aliceBefore.json())).toEqual([defaultId])
  expect(aliceBefore.json().projects[0]).toMatchObject({ accessRole: 'member', isSystem: true })

  await addMember(app, adminHeaders, alphaId, 2, 'owner')
  const aliceAfter = await app.inject({ method: 'GET', url: '/api/projects', headers: aliceHeaders })
  expect(projectIds(aliceAfter.json())).toEqual([defaultId, alphaId])
  const aliceAlpha = (aliceAfter.json().projects as Array<Record<string, unknown>>).find(
    (project) => project.id === alphaId,
  )
  expect(aliceAlpha).toMatchObject({ accessRole: 'owner' })

  const carolHeaders = await headersFor(app, 'carol')
  const carolList = await app.inject({ method: 'GET', url: '/api/projects', headers: carolHeaders })
  expect(projectIds(carolList.json())).toEqual([defaultId])
})

test('project detail is 404 for non-members (not 403) and for malformed ids', async () => {
  const { db, app } = await setup()
  const adminHeaders = await headersFor(app, 'root')
  const alphaId = await createProject(app, adminHeaders, 'Alpha')
  const defaultId = defaultProjectId(db)

  const detail = await app.inject({
    method: 'GET',
    url: `/api/projects/${alphaId}`,
    headers: adminHeaders,
  })
  expect(detail.statusCode).toBe(200)
  expect(detail.json().project).toMatchObject({
    id: alphaId,
    name: 'Alpha',
    accessRole: 'admin',
    canManageMembers: true,
    canManageIntegrations: true,
    canDelete: true,
  })
  expect(detail.json().project.createdAt).toMatch(ISO)
  expect(detail.json().project.createdBy).toBe(1)

  const systemDetail = await app.inject({
    method: 'GET',
    url: `/api/projects/${defaultId}`,
    headers: adminHeaders,
  })
  expect(systemDetail.json().project).toMatchObject({ accessRole: 'admin', canDelete: false })

  const aliceHeaders = await headersFor(app, 'alice')
  const aliceDefault = await app.inject({
    method: 'GET',
    url: `/api/projects/${defaultId}`,
    headers: aliceHeaders,
  })
  expect(aliceDefault.json().project).toMatchObject({
    accessRole: 'member',
    canManageMembers: false,
    canManageIntegrations: false,
    canDelete: false,
  })

  const carolHeaders = await headersFor(app, 'carol')
  const stranger = await app.inject({
    method: 'GET',
    url: `/api/projects/${alphaId}`,
    headers: carolHeaders,
  })
  expect(stranger.statusCode).toBe(404)
  expect(stranger.json()).toEqual({ error: 'not_found' })

  for (const badId of ['abc', '0', '-1', '1.5', '12345678901', '9999999999']) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/projects/${badId}`,
      headers: adminHeaders,
    })
    expect(res.statusCode, badId).toBe(404)
    expect(res.json()).toEqual({ error: 'not_found' })
  }
})

test('admin creates projects with the creator as owner; duplicate names are 409 and invalid input is 400', async () => {
  const { db, app } = await setup()
  const adminHeaders = await headersFor(app, 'root')

  const created = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: adminHeaders,
    payload: { name: '  Alpha  ', description: '  first project  ' },
  })
  expect(created.statusCode).toBe(201)
  const project = created.json().project
  expect(project).toMatchObject({
    name: 'Alpha',
    description: 'first project',
    isSystem: false,
    memberCount: 1,
    ownerCount: 1,
  })
  const owner = db
    .prepare('select role from project_members where project_id = ? and user_id = 1')
    .get(project.id) as { role: string }
  expect(owner.role).toBe('owner')

  for (const name of ['Alpha', '  Alpha  ']) {
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: adminHeaders,
      payload: { name },
    })
    expect(duplicate.statusCode, name).toBe(409)
    expect(duplicate.json()).toEqual({ error: 'name_taken' })
  }

  for (const name of ['', '   ', 'a'.repeat(51), 'bad\u0000name', 'bad\nname', 42]) {
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: adminHeaders,
      payload: { name },
    })
    expect(invalid.statusCode, String(name)).toBe(400)
    expect(invalid.json()).toEqual({ error: 'invalid_name' })
  }

  // The length limit applies to the trimmed value, matching name normalization.
  const padded = ` ${'x'.repeat(200)} `
  const paddedRes = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: adminHeaders,
    payload: { name: 'Padded', description: padded },
  })
  expect(paddedRes.statusCode).toBe(201)
  expect(paddedRes.json().project.description).toBe('x'.repeat(200))

  for (const description of ['x'.repeat(201), ` ${'x'.repeat(201)} `, 'bad\u0001description', 7]) {
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: adminHeaders,
      payload: { name: `With ${String(description).length}`, description },
    })
    expect(invalid.statusCode, String(description).slice(0, 10)).toBe(400)
    expect(invalid.json()).toEqual({ error: 'invalid_request' })
  }
})

test('admin can rename and edit a project; conflicts and invalid input are rejected', async () => {
  const { app } = await setup()
  const adminHeaders = await headersFor(app, 'root')
  const alphaId = await createProject(app, adminHeaders, 'Alpha')
  const betaId = await createProject(app, adminHeaders, 'Beta')

  const conflict = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${betaId}`,
    headers: adminHeaders,
    payload: { name: 'Alpha' },
  })
  expect(conflict.statusCode).toBe(409)
  expect(conflict.json()).toEqual({ error: 'name_taken' })

  const renamed = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${betaId}`,
    headers: adminHeaders,
    payload: { name: 'Gamma', description: 'updated' },
  })
  expect(renamed.statusCode).toBe(200)
  expect(renamed.json().project).toMatchObject({ id: betaId, name: 'Gamma', description: 'updated' })

  const empty = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${betaId}`,
    headers: adminHeaders,
    payload: {},
  })
  expect(empty.statusCode).toBe(400)
  expect(empty.json()).toEqual({ error: 'invalid_request' })

  const invalidName = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${betaId}`,
    headers: adminHeaders,
    payload: { name: '' },
  })
  expect(invalidName.statusCode).toBe(400)
  expect(invalidName.json()).toEqual({ error: 'invalid_name' })

  const missing = await app.inject({
    method: 'PATCH',
    url: '/api/projects/999',
    headers: adminHeaders,
    payload: { name: 'Nobody' },
  })
  expect(missing.statusCode).toBe(404)
  expect(missing.json()).toEqual({ error: 'not_found' })

  // Alpha is unaffected.
  const alpha = await app.inject({
    method: 'GET',
    url: `/api/projects/${alphaId}`,
    headers: adminHeaders,
  })
  expect(alpha.json().project.name).toBe('Alpha')
})

test('project owners and members cannot create, rename or delete projects', async () => {
  const { db, app } = await setup()
  const adminHeaders = await headersFor(app, 'root')
  const alphaId = await createProject(app, adminHeaders, 'Alpha')
  await addMember(app, adminHeaders, alphaId, 2, 'owner')
  await addMember(app, adminHeaders, alphaId, 3, 'member')

  for (const username of ['alice', 'bob']) {
    const headers = await headersFor(app, username)
    const create = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers,
      payload: { name: `By ${username}` },
    })
    expect(create.statusCode, username).toBe(403)
    expect(create.json()).toEqual({ error: 'forbidden' })

    const rename = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${alphaId}`,
      headers,
      payload: { name: `Renamed by ${username}` },
    })
    expect(rename.statusCode, username).toBe(403)

    const remove = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${alphaId}`,
      headers,
      payload: { confirm: 'Alpha' },
    })
    expect(remove.statusCode, username).toBe(403)
  }

  const stillThere = db.prepare('select name from projects where id = ?').get(alphaId) as { name: string }
  expect(stillThere.name).toBe('Alpha')
  expect(
    (db.prepare("select count(*) as count from projects where name like 'By %'").get() as { count: number })
      .count,
  ).toBe(0)
})

test('delete refuses the system project, requires the exact name, and cascades members and integrations', async () => {
  const { db, app } = await setup()
  const adminHeaders = await headersFor(app, 'root')
  const alphaId = await createProject(app, adminHeaders, 'Alpha')
  await addMember(app, adminHeaders, alphaId, 3)
  db.prepare(
    `insert into project_integrations (project_id, system_key, enabled, config_json, updated_by, updated_at)
     values (?, 'gitlab', 1, '{"baseUrl":"CONFIG_MARKER"}', 1, ?)`,
  ).run(alphaId, new Date().toISOString())

  const system = await app.inject({
    method: 'DELETE',
    url: `/api/projects/${defaultProjectId(db)}`,
    headers: adminHeaders,
    payload: { confirm: '默认项目' },
  })
  expect(system.statusCode).toBe(409)
  expect(system.json()).toEqual({ error: 'system_project' })

  for (const confirm of ['alpha', 'Alpha ', true, 3, null, undefined]) {
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${alphaId}`,
      headers: adminHeaders,
      payload: { confirm },
    })
    expect(res.statusCode, String(confirm)).toBe(400)
    expect(res.json()).toEqual({ error: 'confirm_mismatch' })
  }

  const missing = await app.inject({
    method: 'DELETE',
    url: '/api/projects/999',
    headers: adminHeaders,
    payload: { confirm: 'ghost' },
  })
  expect(missing.statusCode).toBe(404)

  const removed = await app.inject({
    method: 'DELETE',
    url: `/api/projects/${alphaId}`,
    headers: adminHeaders,
    payload: { confirm: 'Alpha' },
  })
  expect(removed.statusCode).toBe(204)

  expect(db.prepare('select id from projects where id = ?').get(alphaId)).toBeUndefined()
  expect(
    (
      db.prepare('select count(*) as count from project_members where project_id = ?').get(alphaId) as {
        count: number
      }
    ).count,
  ).toBe(0)
  expect(
    (
      db
        .prepare('select count(*) as count from project_integrations where project_id = ?')
        .get(alphaId) as { count: number }
    ).count,
  ).toBe(0)
})

test('every project write requires the double-submit csrf token', async () => {
  const { app } = await setup()
  const adminHeaders = await headersFor(app, 'root')
  const alphaId = await createProject(app, adminHeaders, 'Alpha')
  await addMember(app, adminHeaders, alphaId, 3)

  const writes: Array<{
    method: 'POST' | 'PATCH' | 'DELETE'
    url: string
    payload?: Record<string, unknown>
  }> = [
    { method: 'POST', url: '/api/projects', payload: { name: 'No Csrf' } },
    { method: 'PATCH', url: `/api/projects/${alphaId}`, payload: { name: 'Renamed' } },
    { method: 'DELETE', url: `/api/projects/${alphaId}`, payload: { confirm: 'Alpha' } },
    { method: 'POST', url: `/api/projects/${alphaId}/members`, payload: { userId: 4 } },
    { method: 'PATCH', url: `/api/projects/${alphaId}/members/3`, payload: { role: 'owner' } },
    { method: 'DELETE', url: `/api/projects/${alphaId}/members/3` },
  ]

  for (const write of writes) {
    const missing = await app.inject({
      method: write.method,
      url: write.url,
      headers: { cookie: adminHeaders.cookie },
      ...(write.payload === undefined ? {} : { payload: write.payload }),
    })
    expect(missing.statusCode, `${write.method} ${write.url} missing`).toBe(403)
    expect(missing.json()).toEqual({ error: 'csrf' })

    const mismatch = await app.inject({
      method: write.method,
      url: write.url,
      headers: { cookie: adminHeaders.cookie, 'x-csrf-token': 'wrong-token' },
      ...(write.payload === undefined ? {} : { payload: write.payload }),
    })
    expect(mismatch.statusCode, `${write.method} ${write.url} mismatch`).toBe(403)
    expect(mismatch.json()).toEqual({ error: 'csrf' })
  }

  // The same write succeeds with the token, proving the guard is the only blocker.
  const ok = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: adminHeaders,
    payload: { name: 'With Csrf' },
  })
  expect(ok.statusCode).toBe(201)
})

test('the /api/me/secrets write guard still rejects a missing csrf token', async () => {
  const { app } = await setup()
  const adminHeaders = await headersFor(app, 'root')

  const noToken = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers: { cookie: adminHeaders.cookie },
    payload: { value: 'placeholder' },
  })
  expect(noToken.statusCode).toBe(403)
  expect(noToken.json()).toEqual({ error: 'csrf' })

  const mismatch = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers: { cookie: adminHeaders.cookie, 'x-csrf-token': 'wrong-token' },
    payload: { value: 'placeholder' },
  })
  expect(mismatch.statusCode).toBe(403)
  expect(mismatch.json()).toEqual({ error: 'csrf' })

  const withToken = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers: adminHeaders,
    payload: { value: 'placeholder' },
  })
  // The guard passed; the secrets API is unavailable without a configured key.
  expect(withToken.statusCode).not.toBe(403)
})

test('project and member writes are audited without descriptions or integration config values', async () => {
  const { db, app } = await setup()
  const adminHeaders = await headersFor(app, 'root')
  const descriptionMarker = 'DESC_MARKER_123'
  const configMarker = 'CONFIG_MARKER_456'

  const alphaId = await createProject(app, adminHeaders, 'Alpha', descriptionMarker)
  db.prepare(
    `insert into project_integrations (project_id, system_key, enabled, config_json, updated_by, updated_at)
     values (?, 'gitlab', 1, ?, 1, ?)`,
  ).run(alphaId, JSON.stringify({ baseUrl: configMarker }), new Date().toISOString())

  await app.inject({
    method: 'PATCH',
    url: `/api/projects/${alphaId}`,
    headers: adminHeaders,
    payload: { name: 'Beta' },
  })
  await addMember(app, adminHeaders, alphaId, 3)
  await app.inject({
    method: 'PATCH',
    url: `/api/projects/${alphaId}/members/3`,
    headers: adminHeaders,
    payload: { role: 'owner' },
  })
  await app.inject({
    method: 'DELETE',
    url: `/api/projects/${alphaId}/members/3`,
    headers: adminHeaders,
  })
  const deleted = await app.inject({
    method: 'DELETE',
    url: `/api/projects/${alphaId}`,
    headers: adminHeaders,
    payload: { confirm: 'Beta' },
  })
  expect(deleted.statusCode).toBe(204)

  const events = db
    .prepare(
      "select kind, actor_id, target, detail_json from audit_events where kind like 'project.%' order by id",
    )
    .all() as Array<{ kind: string; actor_id: number; target: string | null; detail_json: string }>
  expect(events.map((event) => event.kind)).toEqual([
    'project.create',
    'project.update',
    'project.member.add',
    'project.member.update',
    'project.member.remove',
    'project.delete',
  ])
  expect(JSON.parse(events[0]!.detail_json)).toEqual({ projectId: alphaId, orgUnitId: null })
  expect(JSON.parse(events[1]!.detail_json)).toEqual({ projectId: alphaId, changed: ['name'] })
  expect(JSON.parse(events[2]!.detail_json)).toEqual({ projectId: alphaId, userId: 3, role: 'member' })
  expect(JSON.parse(events[3]!.detail_json)).toEqual({ projectId: alphaId, userId: 3, role: 'owner' })
  expect(JSON.parse(events[4]!.detail_json)).toEqual({ projectId: alphaId, userId: 3 })
  expect(JSON.parse(events[5]!.detail_json)).toEqual({ projectId: alphaId })
  expect(events[2]!.target).toBe('bob')
  expect(events[3]!.target).toBe('bob')
  expect(events[4]!.target).toBe('bob')
  for (const event of events) {
    expect(event.actor_id).toBe(1)
  }

  const serialized = JSON.stringify(events)
  expect(serialized).not.toContain(descriptionMarker)
  expect(serialized).not.toContain(configMarker)
  expect(serialized).not.toContain('"config"')
})

test('the store does not disguise foreign-key violations as duplicate members', async () => {
  const { db } = await setup()
  const store = new ProjectStore(db)

  let caught: unknown
  try {
    store.addMember(999_999, 2, 'member')
  } catch (error) {
    caught = error
  }

  expect(caught).toBeDefined()
  expect(caught).not.toBeInstanceOf(ProjectStoreError)
  expect((caught as { code?: string }).code).toBe('SQLITE_CONSTRAINT_FOREIGNKEY')
})
