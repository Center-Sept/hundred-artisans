import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { migrate, openDb } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'
import { bootstrapAdmin } from '../src/cli/bootstrap-admin'

// Deterministic test-only passwords (no real credentials).
const PASSWORD = ['Proj', 'Pass', '123'].join('')
const NEW_PASSWORD = ['New', 'bie', 'Pass', '1'].join('')
const LEGACY_MIGRATIONS = ['001-init.sql', '002-tenant.sql', '003-user-secrets.sql']

type Db = ReturnType<typeof openDb>
type App = ReturnType<typeof buildApp>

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

/** Admin + normal users (one disabled), inserted before 004 backfills them. */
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

function defaultProjectId(db: Db): number {
  const row = db.prepare('select id from projects where is_system = 1').get() as { id: number }
  return row.id
}

async function createProject(
  app: App,
  headers: Record<string, string>,
  name: string,
): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers,
    payload: { name },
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

function seedCandidateUsers(db: Db): void {
  const insert = db.prepare(
    `insert into users (id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (?, ?, ?, 2, 'x', ?, '2026-01-01T00:00:00.000Z', 0)`,
  )
  for (let index = 1; index <= 12; index += 1) {
    const suffix = String(index).padStart(2, '0')
    insert.run(100 + index, `cand${suffix}`, `Candidate ${suffix}`, 'active')
  }
  insert.run(120, 'ghosty', 'Ghost User', 'active')
  insert.run(121, 'ghostx', 'Ghost Disabled', 'disabled')
}

test('a project owner can add, promote and remove members', async () => {
  const { db, app } = await setup()
  const adminHeaders = await headersFor(app, 'root')
  const alphaId = await createProject(app, adminHeaders, 'Alpha')
  await addMember(app, adminHeaders, alphaId, 2, 'owner')
  const aliceHeaders = await headersFor(app, 'alice')

  const added = await app.inject({
    method: 'POST',
    url: `/api/projects/${alphaId}/members`,
    headers: aliceHeaders,
    payload: { userId: 3 },
  })
  expect(added.statusCode).toBe(201)
  expect(added.json().member).toMatchObject({
    userId: 3,
    username: 'bob',
    displayName: 'Bob',
    role: 'member',
    isAdmin: false,
    status: 'active',
  })

  const duplicate = await app.inject({
    method: 'POST',
    url: `/api/projects/${alphaId}/members`,
    headers: aliceHeaders,
    payload: { userId: 3 },
  })
  expect(duplicate.statusCode).toBe(409)
  expect(duplicate.json()).toEqual({ error: 'member_exists' })

  const promoted = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${alphaId}/members/3`,
    headers: aliceHeaders,
    payload: { role: 'owner' },
  })
  expect(promoted.statusCode).toBe(200)
  expect(promoted.json().member).toMatchObject({ userId: 3, role: 'owner' })

  const list = await app.inject({
    method: 'GET',
    url: `/api/projects/${alphaId}/members`,
    headers: aliceHeaders,
  })
  expect(list.statusCode).toBe(200)
  expect(
    list.json().members.map((member: { userId: number }) => member.userId).sort((a: number, b: number) => a - b),
  ).toEqual([1, 2, 3])
  for (const member of list.json().members as Array<{ role: string }>) {
    expect(member.role).toBe('owner')
  }

  const removed = await app.inject({
    method: 'DELETE',
    url: `/api/projects/${alphaId}/members/3`,
    headers: aliceHeaders,
  })
  expect(removed.statusCode).toBe(204)

  const after = await app.inject({
    method: 'GET',
    url: `/api/projects/${alphaId}/members`,
    headers: aliceHeaders,
  })
  expect(
    after.json().members.map((member: { userId: number }) => member.userId).sort((a: number, b: number) => a - b),
  ).toEqual([1, 2])

  // A global admin can also manage the roster without joining it.
  const adminAdd = await app.inject({
    method: 'POST',
    url: `/api/projects/${alphaId}/members`,
    headers: adminHeaders,
    payload: { userId: 4 },
  })
  expect(adminAdd.statusCode).toBe(201)
  const adminRemove = await app.inject({
    method: 'DELETE',
    url: `/api/projects/${alphaId}/members/4`,
    headers: adminHeaders,
  })
  expect(adminRemove.statusCode).toBe(204)

  const row = db
    .prepare('select role from project_members where project_id = ? and user_id = 3')
    .get(alphaId)
  expect(row).toBeUndefined()
})

test('project members cannot change membership', async () => {
  const { db, app } = await setup()
  const projectId = defaultProjectId(db)
  const aliceHeaders = await headersFor(app, 'alice')

  const add = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/members`,
    headers: aliceHeaders,
    payload: { userId: 5 },
  })
  expect(add.statusCode).toBe(403)
  expect(add.json()).toEqual({ error: 'forbidden' })

  const promote = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${projectId}/members/3`,
    headers: aliceHeaders,
    payload: { role: 'owner' },
  })
  expect(promote.statusCode).toBe(403)
  expect(promote.json()).toEqual({ error: 'forbidden' })

  const remove = await app.inject({
    method: 'DELETE',
    url: `/api/projects/${projectId}/members/3`,
    headers: aliceHeaders,
  })
  expect(remove.statusCode).toBe(403)
  expect(remove.json()).toEqual({ error: 'forbidden' })

  const bob = db
    .prepare('select role from project_members where project_id = ? and user_id = 3')
    .get(projectId) as { role: string }
  expect(bob.role).toBe('member')
})

test('non-members get 404 (not 403) on every member route and malformed ids are 404', async () => {
  const { db, app } = await setup()
  const adminHeaders = await headersFor(app, 'root')
  const alphaId = await createProject(app, adminHeaders, 'Alpha')
  const carolHeaders = await headersFor(app, 'carol')

  const calls: Array<{
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
    url: string
    payload?: Record<string, unknown>
  }> = [
    { method: 'GET', url: `/api/projects/${alphaId}/members` },
    { method: 'GET', url: `/api/projects/${alphaId}/member-candidates?q=al` },
    { method: 'POST', url: `/api/projects/${alphaId}/members`, payload: { userId: 2 } },
    { method: 'PATCH', url: `/api/projects/${alphaId}/members/3`, payload: { role: 'owner' } },
    { method: 'DELETE', url: `/api/projects/${alphaId}/members/3` },
  ]
  for (const call of calls) {
    const res = await app.inject({
      method: call.method,
      url: call.url,
      headers: carolHeaders,
      ...(call.payload === undefined ? {} : { payload: call.payload }),
    })
    expect(res.statusCode, `${call.method} ${call.url}`).toBe(404)
    expect(res.json()).toEqual({ error: 'not_found' })
  }

  for (const badId of ['abc', '0', '1.5', '12345678901']) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/projects/${badId}/members`,
      headers: adminHeaders,
    })
    expect(res.statusCode, badId).toBe(404)
  }

  const raw = db.prepare('select count(*) as count from project_members where project_id = ?').get(alphaId) as {
    count: number
  }
  expect(raw.count).toBe(1)
})

test('add-member validates the user, role and identifiers', async () => {
  const { app } = await setup()
  const adminHeaders = await headersFor(app, 'root')
  const alphaId = await createProject(app, adminHeaders, 'Alpha')

  const cases: Array<{ payload: Record<string, unknown>; status: number; error: string }> = [
    { payload: { userId: 999 }, status: 400, error: 'invalid_user' },
    { payload: { userId: 5 }, status: 400, error: 'user_disabled' },
    { payload: { userId: 2, role: 'admin' }, status: 400, error: 'invalid_role' },
    { payload: { userId: '2' }, status: 400, error: 'invalid_request' },
    { payload: { userId: 0 }, status: 400, error: 'invalid_request' },
    { payload: { userId: 1.5 }, status: 400, error: 'invalid_request' },
    { payload: { userId: -1 }, status: 400, error: 'invalid_request' },
  ]
  for (const entry of cases) {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${alphaId}/members`,
      headers: adminHeaders,
      payload: entry.payload,
    })
    expect(res.statusCode, JSON.stringify(entry.payload)).toBe(entry.status)
    expect(res.json(), JSON.stringify(entry.payload)).toEqual({ error: entry.error })
  }

  await addMember(app, adminHeaders, alphaId, 3)
  const badRole = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${alphaId}/members/3`,
    headers: adminHeaders,
    payload: { role: 'admin' },
  })
  expect(badRole.statusCode).toBe(400)
  expect(badRole.json()).toEqual({ error: 'invalid_role' })

  const missingRole = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${alphaId}/members/3`,
    headers: adminHeaders,
    payload: {},
  })
  expect(missingRole.statusCode).toBe(400)
  expect(missingRole.json()).toEqual({ error: 'invalid_role' })

  for (const badUserId of ['abc', '0', '1.5']) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${alphaId}/members/${badUserId}`,
      headers: adminHeaders,
      payload: { role: 'owner' },
    })
    expect(res.statusCode, badUserId).toBe(400)
    expect(res.json()).toEqual({ error: 'invalid_request' })
  }
})

test('the last owner can be neither demoted nor removed, even by a global admin', async () => {
  const { db, app } = await setup()
  const adminHeaders = await headersFor(app, 'root')
  const alphaId = await createProject(app, adminHeaders, 'Alpha')
  await addMember(app, adminHeaders, alphaId, 2, 'owner')

  // Root (owner + creator) leaves so alice is the only owner left.
  const leave = await app.inject({
    method: 'DELETE',
    url: `/api/projects/${alphaId}/members/1`,
    headers: adminHeaders,
  })
  expect(leave.statusCode).toBe(204)

  const aliceHeaders = await headersFor(app, 'alice')
  const demoteSelf = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${alphaId}/members/2`,
    headers: aliceHeaders,
    payload: { role: 'member' },
  })
  expect(demoteSelf.statusCode).toBe(409)
  expect(demoteSelf.json()).toEqual({ error: 'last_owner' })

  const removeSelf = await app.inject({
    method: 'DELETE',
    url: `/api/projects/${alphaId}/members/2`,
    headers: aliceHeaders,
  })
  expect(removeSelf.statusCode).toBe(409)
  expect(removeSelf.json()).toEqual({ error: 'last_owner' })

  // The global admin is not exempt from the invariant either.
  const demoteByAdmin = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${alphaId}/members/2`,
    headers: adminHeaders,
    payload: { role: 'member' },
  })
  expect(demoteByAdmin.statusCode).toBe(409)
  expect(demoteByAdmin.json()).toEqual({ error: 'last_owner' })

  const removeByAdmin = await app.inject({
    method: 'DELETE',
    url: `/api/projects/${alphaId}/members/2`,
    headers: adminHeaders,
  })
  expect(removeByAdmin.statusCode).toBe(409)
  expect(removeByAdmin.json()).toEqual({ error: 'last_owner' })

  const row = db
    .prepare('select role from project_members where project_id = ? and user_id = 2')
    .get(alphaId) as { role: string }
  expect(row.role).toBe('owner')
})

test('member candidates need an owner/admin, at least two characters, and only expose active non-members', async () => {
  const { db, app } = await setup()
  seedCandidateUsers(db)
  const adminHeaders = await headersFor(app, 'root')
  const alphaId = await createProject(app, adminHeaders, 'Alpha')
  await addMember(app, adminHeaders, alphaId, 2, 'owner')
  const aliceHeaders = await headersFor(app, 'alice')

  const search = async (headers: Record<string, string>, query: string | undefined) =>
    app.inject({
      method: 'GET',
      url: `/api/projects/${alphaId}/member-candidates${query === undefined ? '' : `?q=${encodeURIComponent(query)}`}`,
      headers,
    })

  for (const query of [undefined, '', 'a', ' a ', '%', '_']) {
    const res = await search(aliceHeaders, query)
    expect(res.statusCode, String(query)).toBe(200)
    expect(res.json().candidates, String(query)).toEqual([])
  }

  // A repeated query parameter arrives as an array; it must not crash the route.
  const duplicated = await app.inject({
    method: 'GET',
    url: `/api/projects/${alphaId}/member-candidates?q=cand&q=gh`,
    headers: aliceHeaders,
  })
  expect(duplicated.statusCode).toBe(200)
  expect(duplicated.json().candidates).toEqual([])

  const ghost = await search(aliceHeaders, 'gh')
  expect(ghost.statusCode).toBe(200)
  expect(ghost.json().candidates).toEqual([{ id: 120, username: 'ghosty', displayName: 'Ghost User' }])
  for (const candidate of ghost.json().candidates as Array<Record<string, unknown>>) {
    expect(Object.keys(candidate).sort()).toEqual(['displayName', 'id', 'username'])
  }

  const capped = await search(aliceHeaders, 'CAND')
  expect(capped.json().candidates).toHaveLength(10)
  for (const candidate of capped.json().candidates as Array<{ username: string }>) {
    expect(candidate.username.startsWith('cand')).toBe(true)
  }

  // Existing members (alice herself) are not offered again.
  const member = await search(aliceHeaders, 'al')
  expect(member.json().candidates).toEqual([])

  // A plain member of the project cannot enumerate the directory.
  const bobHeaders = await headersFor(app, 'bob')
  const forbidden = await app.inject({
    method: 'GET',
    url: `/api/projects/${defaultProjectId(db)}/member-candidates?q=cand`,
    headers: bobHeaders,
  })
  expect(forbidden.statusCode).toBe(403)
  expect(forbidden.json()).toEqual({ error: 'forbidden' })
})

test('admin-created users join the default project as member in the same transaction', async () => {
  const { db, app } = await setup()
  const adminHeaders = await headersFor(app, 'root')

  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/users',
    headers: adminHeaders,
    payload: { username: 'newbie', displayName: 'New Bie', password: NEW_PASSWORD, roleId: 2 },
  })
  expect(res.statusCode).toBe(201)
  const userId = res.json().user.id as number

  const memberships = db
    .prepare(
      `select pm.role, p.is_system
       from project_members pm
       join projects p on p.id = pm.project_id
       where pm.user_id = ?`,
    )
    .all(userId) as Array<{ role: string; is_system: number }>
  expect(memberships).toEqual([{ role: 'member', is_system: 1 }])
})

test('bootstrapAdmin makes the first administrator the default project owner', async () => {
  const db = openDb(':memory:')
  migrate(db)
  const result = await bootstrapAdmin(db, { username: 'root', password: PASSWORD })
  expect(result.created).toBe(true)

  const memberships = db
    .prepare(
      `select pm.role, p.is_system
       from project_members pm
       join projects p on p.id = pm.project_id
       join users u on u.id = pm.user_id
       where u.username = 'root'`,
    )
    .all() as Array<{ role: string; is_system: number }>
  expect(memberships).toEqual([{ role: 'owner', is_system: 1 }])
})

test('admin user creation rolls back when default-project membership cannot be inserted', async () => {
  const { db, app } = await setup()
  const adminHeaders = await headersFor(app, 'root')
  db.exec(
    "create trigger block_member_insert before insert on project_members begin select raise(abort, 'blocked'); end",
  )

  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/users',
    headers: adminHeaders,
    payload: { username: 'atomic', displayName: 'Atomic', password: NEW_PASSWORD, roleId: 2 },
  })
  expect(res.statusCode).toBe(500)

  const user = db.prepare("select id from users where username = 'atomic'").get()
  expect(user).toBeUndefined()
  const audits = db.prepare("select count(*) as count from audit_events where kind = 'user.create'").get() as {
    count: number
  }
  expect(audits.count).toBe(0)
})

test('bootstrapAdmin rolls back the new admin and role when default-project membership fails', async () => {
  const db = openDb(':memory:')
  migrate(db)
  db.exec(
    "create trigger block_member_insert before insert on project_members begin select raise(abort, 'blocked'); end",
  )

  await expect(bootstrapAdmin(db, { username: 'atomicadmin', password: PASSWORD })).rejects.toThrow()

  expect((db.prepare('select count(*) as count from users').get() as { count: number }).count).toBe(0)
  expect((db.prepare('select count(*) as count from roles').get() as { count: number }).count).toBe(0)
})
