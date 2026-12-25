import { expect, test, vi } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'

const PASSWORD = 'DUMMY_SECRET_ADMIN'
// Deterministic fixtures that are guaranteed to satisfy the password policy.
const NEW_PASSWORD = ['Newcomer', 'Pass', '1'].join('')
const RESET_PASSWORD = ['Resetted', 'Pass', '1'].join('')

type App = ReturnType<typeof buildApp>

async function setupApp(
  options: {
    stopForUser?: (id: number, username: string, opts: unknown) => Promise<void>
    removeForUser?: (id: number, username: string) => Promise<void>
  } = {},
) {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category'),(3,2,'后端','subrole')",
  ).run()
  const hash = await hashPassword(PASSWORD)
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values " +
      "(1,'root','Root',1,?,'2026-01-01',0),(2,'bob','Bob',2,?,'2026-01-01',0)",
  ).run(hash, hash)
  const stopCalls: Array<{ id: number; username: string; opts: unknown }> = []
  const removeCalls: Array<{ id: number; username: string }> = []
  const hasTenants = options.stopForUser !== undefined || options.removeForUser !== undefined
  const tenants = !hasTenants
    ? undefined
    : ({
        stopForUser: async (id: number, username: string, opts: unknown) => {
          stopCalls.push({ id, username, opts })
          await options.stopForUser?.(id, username, opts)
        },
        removeForUser: async (id: number, username: string) => {
          removeCalls.push({ id, username })
          await options.removeForUser?.(id, username)
        },
      } as unknown as import('../src/runtime/tenant-service').TenantService)
  const app = buildApp({ db, sessions: new SessionStore(db), tenants })
  return { db, app, stopCalls, removeCalls }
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

async function login(app: App, username: string, password = PASSWORD): Promise<string[]> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username, password: password },
  })
  expect(res.statusCode).toBe(200)
  return rawCookies(res.headers['set-cookie'])
}

async function adminHeaders(app: App, username = 'root') {
  const cookies = await login(app, username)
  return {
    cookie: cookieHeader(cookies),
    'x-csrf-token': cookieValue(cookies, 'ha_csrf')!,
  }
}

test('admin creates a user who can then log in with the initial password', async () => {
  const { app } = await setupApp()
  const headers = await adminHeaders(app)

  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/users',
    headers,
    payload: { username: 'newbie', displayName: 'New Bie', password: NEW_PASSWORD, roleId: 3 },
  })
  expect(res.statusCode).toBe(201)
  expect(res.json().user).toMatchObject({
    username: 'newbie',
    displayName: 'New Bie',
    roleId: 3,
    status: 'active',
    mustChangePassword: true,
  })
  expect(JSON.stringify(res.json())).not.toContain(NEW_PASSWORD)

  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'newbie', password: NEW_PASSWORD },
  })
  expect(loginRes.statusCode).toBe(200)
  expect(loginRes.json().user.mustChangePassword).toBe(true)
})

test('duplicate username is 409 username_taken', async () => {
  const { app } = await setupApp()
  const headers = await adminHeaders(app)

  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/users',
    headers,
    payload: { username: 'bob', displayName: 'Another Bob', password: NEW_PASSWORD, roleId: 2 },
  })
  expect(res.statusCode).toBe(409)
  expect(res.json()).toEqual({ error: 'username_taken' })
})

test('unknown role is 400 invalid_role and weak password is 400 password_policy', async () => {
  const { app } = await setupApp()
  const headers = await adminHeaders(app)

  const badRole = await app.inject({
    method: 'POST',
    url: '/api/admin/users',
    headers,
    payload: { username: 'ghost', displayName: 'Ghost', password: NEW_PASSWORD, roleId: 99 },
  })
  expect(badRole.statusCode).toBe(400)
  expect(badRole.json()).toEqual({ error: 'invalid_role' })

  const weak = await app.inject({
    method: 'POST',
    url: '/api/admin/users',
    headers,
    payload: { username: 'weakling', displayName: 'Weak', password: 'short', roleId: 2 },
  })
  expect(weak.statusCode).toBe(400)
  expect(weak.json()).toEqual({ error: 'password_policy' })
})

test('list returns users with roleName and lastLoginAt', async () => {
  const { app } = await setupApp()
  const headers = await adminHeaders(app)

  const res = await app.inject({ method: 'GET', url: '/api/admin/users', headers })
  expect(res.statusCode).toBe(200)
  const users = res.json().users as Array<Record<string, unknown>>
  const root = users.find((user) => user.username === 'root')
  const bob = users.find((user) => user.username === 'bob')
  expect(root).toMatchObject({ roleName: '管理员', mustChangePassword: false })
  expect(typeof root?.lastLoginAt).toBe('string')
  expect(bob).toMatchObject({ roleName: '开发', lastLoginAt: null })
})

test('disabling a user revokes their sessions and blocks re-login', async () => {
  const { app } = await setupApp()
  const bobCookies = await login(app, 'bob')
  const bobCookie = cookieHeader(bobCookies)
  const headers = await adminHeaders(app)

  const res = await app.inject({
    method: 'PATCH',
    url: '/api/admin/users/2',
    headers,
    payload: { status: 'disabled' },
  })
  expect(res.statusCode).toBe(200)
  expect(res.json().user.status).toBe('disabled')

  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: bobCookie } })
  expect(me.statusCode).toBe(401)

  const relogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'bob', password: PASSWORD },
  })
  expect(relogin.statusCode).toBe(403)
  expect(relogin.json()).toEqual({ error: 'disabled' })
})

test('patch updates displayName and role and reports unknown user as 404', async () => {
  const { app } = await setupApp()
  const headers = await adminHeaders(app)

  const res = await app.inject({
    method: 'PATCH',
    url: '/api/admin/users/2',
    headers,
    payload: { displayName: 'Robert', roleId: 3 },
  })
  expect(res.statusCode).toBe(200)
  expect(res.json().user).toMatchObject({ displayName: 'Robert', roleId: 3 })

  const missing = await app.inject({
    method: 'PATCH',
    url: '/api/admin/users/999',
    headers,
    payload: { displayName: 'Nobody' },
  })
  expect(missing.statusCode).toBe(404)
})

test('reset-password revokes sessions and forces a change', async () => {
  const { db, app } = await setupApp()
  const bobCookies = await login(app, 'bob')
  const bobCookie = cookieHeader(bobCookies)
  const headers = await adminHeaders(app)

  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/users/2/reset-password',
    headers,
    payload: { newPassword: RESET_PASSWORD },
  })
  expect(res.statusCode).toBe(204)

  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: bobCookie } })
  expect(me.statusCode).toBe(401)

  const oldLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'bob', password: PASSWORD },
  })
  expect(oldLogin.statusCode).toBe(401)

  const newLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'bob', password: RESET_PASSWORD },
  })
  expect(newLogin.statusCode).toBe(200)
  expect(newLogin.json().user.mustChangePassword).toBe(true)

  const row = db.prepare('select must_change_password from users where id = 2').get() as {
    must_change_password: number
  }
  expect(row.must_change_password).toBe(1)
})

test('reset-password rejects a weak password with 400 password_policy', async () => {
  const { app } = await setupApp()
  const headers = await adminHeaders(app)

  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/users/2/reset-password',
    headers,
    payload: { newPassword: 'short' },
  })
  expect(res.statusCode).toBe(400)
  expect(res.json()).toEqual({ error: 'password_policy' })
})

test('the only active admin cannot be disabled or demoted', async () => {
  const { db, app } = await setupApp()
  const headers = await adminHeaders(app)

  const disable = await app.inject({
    method: 'PATCH',
    url: '/api/admin/users/1',
    headers,
    payload: { status: 'disabled' },
  })
  expect(disable.statusCode).toBe(409)
  expect(disable.json()).toEqual({ error: 'last_admin' })

  const demote = await app.inject({
    method: 'PATCH',
    url: '/api/admin/users/1',
    headers,
    payload: { roleId: 2 },
  })
  expect(demote.statusCode).toBe(409)
  expect(demote.json()).toEqual({ error: 'last_admin' })

  const row = db.prepare('select status, role_id from users where id = 1').get() as {
    status: string
    role_id: number
  }
  expect(row).toEqual({ status: 'active', role_id: 1 })
})

test('with a second active admin the first can be demoted', async () => {
  const { db, app } = await setupApp()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values (5,'root2','Root Two',1,'x','2026-01-01',0)",
  ).run()
  const headers = await adminHeaders(app)

  const demote = await app.inject({
    method: 'PATCH',
    url: '/api/admin/users/1',
    headers,
    payload: { roleId: 2 },
  })
  expect(demote.statusCode).toBe(200)
  expect(demote.json().user.roleId).toBe(2)
})

test('every successful write records an audit event without the password', async () => {
  const { db, app } = await setupApp()
  const headers = await adminHeaders(app)

  const create = await app.inject({
    method: 'POST',
    url: '/api/admin/users',
    headers,
    payload: { username: 'newbie', displayName: 'New Bie', password: NEW_PASSWORD, roleId: 2 },
  })
  expect(create.statusCode).toBe(201)

  const patch = await app.inject({
    method: 'PATCH',
    url: '/api/admin/users/2',
    headers,
    payload: { displayName: 'Robert' },
  })
  expect(patch.statusCode).toBe(200)

  const reset = await app.inject({
    method: 'POST',
    url: '/api/admin/users/2/reset-password',
    headers,
    payload: { newPassword: RESET_PASSWORD },
  })
  expect(reset.statusCode).toBe(204)

  const kinds = (
    db.prepare("select kind from audit_events where kind like 'user.%' order by id").all() as {
      kind: string
    }[]
  ).map((row) => row.kind)
  expect(kinds).toEqual(['user.create', 'user.update', 'user.reset_password'])

  const serialized = JSON.stringify(db.prepare('select * from audit_events').all())
  expect(serialized).not.toContain(NEW_PASSWORD)
  expect(serialized).not.toContain(RESET_PASSWORD)
})

test('usernames the runtime/ingress reject are refused with 400 invalid_username', async () => {
  const { app } = await setupApp()
  const headers = await adminHeaders(app)

  const rejected = ['a/b', '../escape', 'has space', ' padded ', '用户', 'a'.repeat(33), '.hidden', '-dash', '']
  for (const username of rejected) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers,
      payload: { username, displayName: 'Rejected', password: NEW_PASSWORD, roleId: 2 },
    })
    expect(res.statusCode, username).toBe(400)
    expect(res.json().error, username).toBe('invalid_username')
    expect(typeof res.json().message, username).toBe('string')
  }
})

test('a username using the full allowed charset can be created and used to log in', async () => {
  const { app } = await setupApp()
  const headers = await adminHeaders(app)

  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/users',
    headers,
    payload: { username: 'team.user-1_a', displayName: 'Dots', password: NEW_PASSWORD, roleId: 2 },
  })
  expect(created.statusCode).toBe(201)
  expect(created.json().user.username).toBe('team.user-1_a')

  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'team.user-1_a', password: NEW_PASSWORD },
  })
  expect(loginRes.statusCode).toBe(200)
})

test('disabling a user stops their tenant container with the admin as actor; re-enabling does not start it', async () => {
  const { app, stopCalls } = await setupApp({ stopForUser: async () => {} })
  const headers = await adminHeaders(app)

  const disable = await app.inject({
    method: 'PATCH',
    url: '/api/admin/users/2',
    headers,
    payload: { status: 'disabled' },
  })
  expect(disable.statusCode).toBe(200)
  expect(disable.json().user.status).toBe('disabled')
  expect(stopCalls).toHaveLength(1)
  expect(stopCalls[0]).toMatchObject({ id: 2, username: 'bob' })
  expect(stopCalls[0]!.opts).toMatchObject({ reason: 'manual', actorId: 1 })

  const enable = await app.inject({
    method: 'PATCH',
    url: '/api/admin/users/2',
    headers,
    payload: { status: 'active' },
  })
  expect(enable.statusCode).toBe(200)
  expect(enable.json().user.status).toBe('active')
  // 重新启用不主动拉起容器：下次访问 /t/ 时按需启动。
  expect(stopCalls).toHaveLength(1)

  const relogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'bob', password: PASSWORD },
  })
  expect(relogin.statusCode).toBe(200)
})

test('if stopping the tenant fails the request is 502 but the user stays disabled', async () => {
  const { db, app } = await setupApp({
    stopForUser: async () => {
      throw Object.assign(new Error('docker down'), { code: 'tenant_operation_failed' })
    },
  })
  const headers = await adminHeaders(app)

  const res = await app.inject({
    method: 'PATCH',
    url: '/api/admin/users/2',
    headers,
    payload: { status: 'disabled' },
  })
  expect(res.statusCode).toBe(502)
  expect(res.json()).toEqual({ error: 'tenant_stop_failed', code: 'tenant_operation_failed' })

  const row = db.prepare('select status from users where id = 2').get() as { status: string }
  expect(row.status).toBe('disabled')
})

/** Disables bob through the API so the delete guard (status must be disabled) passes. */
async function disableBob(app: App, headers: Awaited<ReturnType<typeof adminHeaders>>): Promise<void> {
  const res = await app.inject({
    method: 'PATCH',
    url: '/api/admin/users/2',
    headers,
    payload: { status: 'disabled' },
  })
  expect(res.statusCode).toBe(200)
}

function countRows(db: ReturnType<typeof openDb>, table: string, userId: number): number {
  // `users` keys on `id`; the dependent tables all use `user_id`.
  const column = table === 'users' ? 'id' : 'user_id'
  return (
    db.prepare(`select count(*) as count from ${table} where ${column} = ?`).get(userId) as {
      count: number
    }
  ).count
}

test('deleting a user requires an authenticated admin session', async () => {
  const { app } = await setupApp()
  const res = await app.inject({
    method: 'DELETE',
    url: '/api/admin/users/2',
    payload: { confirm: 'bob' },
  })
  expect(res.statusCode).toBe(401)
})

test('delete requires the exact username string as confirm; booleans and wrong names are 400', async () => {
  const { db, app } = await setupApp()
  const headers = await adminHeaders(app)
  await disableBob(app, headers)

  for (const confirm of [true, 'BOB', 'bob ', 2, null, undefined]) {
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/admin/users/2',
      headers,
      payload: { confirm },
    })
    expect(res.statusCode, String(confirm)).toBe(400)
    expect(res.json()).toEqual({ error: 'confirm_mismatch' })
  }
  expect(countRows(db, 'users', 2)).toBe(1)
})

test('delete of an unknown user is 404', async () => {
  const { app } = await setupApp()
  const headers = await adminHeaders(app)
  const res = await app.inject({
    method: 'DELETE',
    url: '/api/admin/users/999',
    headers,
    payload: { confirm: 'ghost' },
  })
  expect(res.statusCode).toBe(404)
  expect(res.json()).toEqual({ error: 'not_found' })
})

test('an active user must be disabled before deletion', async () => {
  const { db, app } = await setupApp()
  const headers = await adminHeaders(app)
  const res = await app.inject({
    method: 'DELETE',
    url: '/api/admin/users/2',
    headers,
    payload: { confirm: 'bob' },
  })
  expect(res.statusCode).toBe(409)
  expect(res.json()).toEqual({ error: 'user_not_disabled' })
  expect(countRows(db, 'users', 2)).toBe(1)
})

test('admin accounts can never be deleted and an admin cannot delete itself', async () => {
  const { db, app } = await setupApp()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password,status) values (5,'root2','Root Two',1,'x','2026-01-01',0,'disabled')",
  ).run()
  const headers = await adminHeaders(app)

  const otherAdmin = await app.inject({
    method: 'DELETE',
    url: '/api/admin/users/5',
    headers,
    payload: { confirm: 'root2' },
  })
  expect(otherAdmin.statusCode).toBe(403)
  expect(otherAdmin.json()).toEqual({ error: 'cannot_delete_admin' })

  const self = await app.inject({
    method: 'DELETE',
    url: '/api/admin/users/1',
    headers,
    payload: { confirm: 'root' },
  })
  expect(self.statusCode).toBe(400)
  expect(self.json()).toEqual({ error: 'cannot_delete_self' })
})

test('deleting a disabled user stops the tenant, cascades sessions/state/secrets and audits user.delete', async () => {
  const { db, app, stopCalls, removeCalls } = await setupApp({
    stopForUser: async () => {},
    removeForUser: async () => {},
  })
  const headers = await adminHeaders(app)
  await disableBob(app, headers)
  // Disabling already stopped the tenant once; only the delete calls matter here.
  stopCalls.length = 0

  // Rows that must disappear with the user through ON DELETE CASCADE.
  db.prepare(
    "insert into login_sessions(id,user_id,created_at,last_seen_at,expires_at) values ('s1',2,'2026-01-01','2026-01-01','2026-12-31')",
  ).run()
  db.prepare(
    "insert into tenant_state(user_id,container_id,state,updated_at) values (2,'cid','stopped','2026-01-01')",
  ).run()
  db.prepare(
    "insert into user_secrets(user_id,kind,nonce,ciphertext,tag,updated_at) values (2,'oag-pat',x'00',x'00',x'00','2026-01-01')",
  ).run()

  const res = await app.inject({
    method: 'DELETE',
    url: '/api/admin/users/2',
    headers,
    payload: { confirm: 'bob' },
  })
  expect(res.statusCode).toBe(204)

  expect(countRows(db, 'users', 2)).toBe(0)
  expect(countRows(db, 'login_sessions', 2)).toBe(0)
  expect(countRows(db, 'tenant_state', 2)).toBe(0)
  expect(countRows(db, 'user_secrets', 2)).toBe(0)

  // Container stopped then removed, both as the acting admin.
  expect(stopCalls).toHaveLength(1)
  expect(stopCalls[0]).toMatchObject({ id: 2, username: 'bob' })
  expect(stopCalls[0]!.opts).toMatchObject({ reason: 'manual', actorId: 1 })
  expect(removeCalls).toEqual([{ id: 2, username: 'bob' }])

  const audit = db
    .prepare("select actor_id, target, detail_json from audit_events where kind = 'user.delete'")
    .all() as Array<{ actor_id: number; target: string; detail_json: string }>
  expect(audit).toHaveLength(1)
  expect(audit[0]).toMatchObject({ actor_id: 1, target: 'bob' })
  expect(JSON.parse(audit[0]!.detail_json)).toEqual({ userId: 2 })
})

test('a failing container removal only warns and still deletes the user', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const { db, app } = await setupApp({
      removeForUser: async () => {
        throw Object.assign(new Error('docker down'), { code: 'tenant_operation_failed' })
      },
    })
    const headers = await adminHeaders(app)
    await disableBob(app, headers)

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/admin/users/2',
      headers,
      payload: { confirm: 'bob' },
    })
    expect(res.statusCode).toBe(204)
    expect(countRows(db, 'users', 2)).toBe(0)
  } finally {
    warn.mockRestore()
  }
})

test('delete works without a tenant service (API-only deployment)', async () => {
  const { db, app } = await setupApp()
  const headers = await adminHeaders(app)
  await disableBob(app, headers)

  const res = await app.inject({
    method: 'DELETE',
    url: '/api/admin/users/2',
    headers,
    payload: { confirm: 'bob' },
  })
  expect(res.statusCode).toBe(204)
  expect(countRows(db, 'users', 2)).toBe(0)
})
