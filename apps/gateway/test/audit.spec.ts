import { expect, test } from 'vitest'
import type { Database } from 'better-sqlite3'
import { openDb, migrate } from '../src/db'
import { AuditLog } from '../src/audit'
import { buildApp } from '../src/http/app'
import { requireAdmin } from '../src/http/middleware'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'

const PASSWORD = 'Correct-Horse-Battery-9!'

function freshDb(): Database {
  const db = openDb(':memory:')
  migrate(db)
  return db
}

test('records and lists audit events without secrets', () => {
  const db = freshDb()
  const audit = new AuditLog(db)
  audit.record({ kind: 'user.create', actorId: 1, target: 'bob', detail: { roleId: 2 } })
  const rows = audit.list(10, 0)
  expect(rows).toHaveLength(1)
  expect(rows[0].kind).toBe('user.create')
  expect(JSON.stringify(rows)).not.toContain('password')
})

test('list returns newest first and paginates with id desc', () => {
  const db = freshDb()
  let clock = Date.parse('2026-12-01T00:00:00.000Z')
  const audit = new AuditLog(db, () => new Date(clock))

  audit.record({ kind: 'role.create', actorId: 1, target: 'ops', detail: { roleId: 2 } })
  clock += 1000
  audit.record({ kind: 'user.create', actorId: 1, target: 'bob' })

  const all = audit.list(10, 0)
  expect(all.map((row) => row.kind)).toEqual(['user.create', 'role.create'])
  expect(all[0]).toEqual({
    id: all[0].id,
    kind: 'user.create',
    actorId: 1,
    target: 'bob',
    detail: {},
    ip: null,
    userAgent: null,
    requestId: null,
    before: null,
    after: null,
    createdAt: '2026-12-01T00:00:01.000Z',
  })
  expect(all[1].detail).toEqual({ roleId: 2 })
  expect(all[1].createdAt).toBe('2026-12-01T00:00:00.000Z')

  expect(audit.list(1, 1).map((row) => row.kind)).toEqual(['role.create'])
  expect(audit.list(10, 5)).toEqual([])
})

test('record drops secret-looking detail keys recursively but keeps safe fields', () => {
  const db = freshDb()
  const audit = new AuditLog(db)
  audit.record({
    kind: 'user.update',
    actorId: 1,
    target: 'bob',
    detail: {
      roleId: 2,
      password: 'plain-text-password',
      PasswordHash: 'deadbeefhash',
      token: 'session-token',
      ['cookie']: 'hundred-artisans-session-cookie',
      authorization: 'Bearer fake',
      pwd: 'pwd-value',
      apiKey: 'api-key-value',
      salt: 'salt-value',
      privateKey: 'private-key-value',
      sessionId: 'session-id-value',
      jwt: 'jwt-value',
      authMode: 'auth-value',
      nested: { userId: 7, secret: 'nope' },
    },
  })

  const [row] = audit.list(1, 0)
  expect(row.detail).toEqual({ roleId: 2, nested: { userId: 7 } })
  const serialized = JSON.stringify(row).toLowerCase()
  for (const secret of [
    'deadbeefhash',
    'hundred-artisans-session-cookie',
    'bearer',
    'pwd-value',
    'api-key-value',
    'salt-value',
    'private-key-value',
    'session-id-value',
    'jwt-value',
    'auth-value',
    'nope',
  ]) {
    expect(serialized).not.toContain(secret)
  }
  for (const key of [
    'password',
    'passwordhash',
    'token',
    'cookie',
    'authorization',
    'secret',
    'pwd',
    'apikey',
    'salt',
    'privatekey',
    'sessionid',
    'jwt',
    'authmode',
  ]) {
    expect(serialized).not.toContain(`"${key}"`)
  }
})

test('expanded denylist drops credential-related keys', () => {
  const db = freshDb()
  const audit = new AuditLog(db)
  audit.record({
    kind: 'user.update',
    actorId: 1,
    detail: {
      pass: 'a',
      passphrase: 'b',
      'api-key': 'c',
      api_key: 'd',
      'private-key': 'e',
      private_key: 'f',
      otp: 'g',
      csrf: 'h',
      signature: 'i',
      bearer: 'j',
      session: 'k',
      sessionId: 'l',
      jwt: 'm',
      authMode: 'n',
      safe: 'ok',
    },
  })
  expect(audit.list(1, 0)[0].detail).toEqual({ safe: 'ok' })
})

test('redacts credential-shaped values and targets', () => {
  const db = freshDb()
  const audit = new AuditLog(db)
  audit.record({
    kind: 'user.update',
    actorId: 1,
    target: 'https://alice:hunter2@example.com/path',
    detail: {
      header: 'Authorization: Basic abc',
      note: 'Bearer abc.def',
      callback: 'https://example.com/cb?token=abc&x=1',
      userinfo: 'https://alice:hunter2@example.com/x',
      userinfoAt: 'https://user@example.com/x',
      ordinary: 'hello',
      count: 42,
      enabled: true,
      list: ['safe', 'Bearer zzz', { deep: 'https://example.com/h?pwd=1' }],
    },
  })

  const row = audit.list(1, 0)[0]
  expect(row.target).toBe('[redacted]')
  expect(row.detail).toEqual({
    header: '[redacted]',
    note: '[redacted]',
    callback: '[redacted]',
    userinfo: '[redacted]',
    userinfoAt: '[redacted]',
    ordinary: 'hello',
    count: 42,
    enabled: true,
    list: ['safe', '[redacted]', { deep: '[redacted]' }],
  })
})

test('caps detail recursion depth with a truncation marker', () => {
  let nested: Record<string, unknown> = { leaf: 'bottom-value' }
  for (let i = 0; i < 12; i++) nested = { child: nested }

  const db = freshDb()
  const audit = new AuditLog(db)
  audit.record({ kind: 'user.update', actorId: 1, detail: nested })

  const serialized = JSON.stringify(audit.list(1, 0)[0].detail)
  expect(serialized).toContain('[truncated]')
  expect(serialized).not.toContain('bottom-value')
})

test('replaces oversized detail with a truncation marker', () => {
  const db = freshDb()
  const audit = new AuditLog(db)
  audit.record({
    kind: 'user.update',
    actorId: 1,
    detail: { blob: 'a'.repeat(40 * 1024) },
  })
  expect(audit.list(1, 0)[0].detail).toEqual({ truncated: '[truncated]' })
})

test('caps redaction input for very large strings', () => {
  const db = freshDb()
  const audit = new AuditLog(db)
  audit.record({
    kind: 'user.update',
    actorId: 1,
    target: 'x'.repeat(9 * 1024),
    detail: { note: 'y'.repeat(9 * 1024) },
  })

  const row = audit.list(1, 0)[0]
  expect(row.target).toBe('[truncated]')
  expect(row.detail).toEqual({ note: '[truncated]' })
})

test('converts non-plain values to safe strings', () => {
  const db = freshDb()
  const audit = new AuditLog(db)
  audit.record({
    kind: 'user.update',
    actorId: 1,
    detail: {
      when: new Date('2026-01-01T00:00:00.000Z'),
      map: new Map([['k', 'v']]),
      big: 10n,
      fn: () => 'x',
    },
  })

  const detail = audit.list(1, 0)[0].detail
  expect(typeof detail.when).toBe('string')
  expect(detail.when).toContain('2026')
  expect(detail.map).toBe('[object Map]')
  expect(detail.big).toBe('10')
  expect(typeof detail.fn).toBe('string')
})

test('record treats a null detail as an empty object', () => {
  const db = freshDb()
  const audit = new AuditLog(db)
  audit.record({
    kind: 'system.start',
    actorId: null,
    detail: null as unknown as Record<string, unknown>,
  })
  expect(audit.list(1, 0)[0].detail).toEqual({})
})

test('list tolerates corrupt detail_json', () => {
  const db = freshDb()
  const audit = new AuditLog(db)
  db.prepare(
    "insert into audit_events (kind, actor_id, target, detail_json, created_at) values ('user.update', 1, 'bob', '{not json', '2026-12-01T00:00:00.000Z')",
  ).run()
  expect(audit.list(1, 0)[0].detail).toEqual({})
})

test('list clamps negative and oversized pagination values', () => {
  const db = freshDb()
  const audit = new AuditLog(db)
  audit.record({ kind: 'user.create', actorId: 1, target: 'bob' })
  audit.record({ kind: 'user.update', actorId: 1, target: 'bob' })

  expect(audit.list(-5, -10)).toEqual([])
  expect(audit.list(1, -3).map((row) => row.kind)).toEqual(['user.update'])
  expect(audit.list(Number.NaN, Number.NaN)).toEqual([])
  expect(audit.list(1_000_000, 0)).toHaveLength(2)
})

test('list and count apply kind, actor and range filters together', () => {
  const db = freshDb()
  let clock = Date.parse('2026-12-01T10:00:00.000Z')
  const audit = new AuditLog(db, () => new Date(clock))
  audit.record({ kind: 'user.create', actorId: 1, target: 'bob' })
  clock += 1000
  audit.record({ kind: 'user.update', actorId: 2, target: 'bob' })
  clock += 1000
  audit.record({ kind: 'tenant.idle_stop', actorId: null, target: 'bob' })

  expect(audit.count()).toBe(3)
  expect(audit.count({ kind: 'user.update' })).toBe(1)
  expect(audit.list(10, 0, { kind: 'user.update' }).map((row) => row.kind)).toEqual([
    'user.update',
  ])

  expect(audit.count({ actor: null })).toBe(1)
  expect(audit.list(10, 0, { actor: null }).map((row) => row.kind)).toEqual(['tenant.idle_stop'])
  expect(audit.list(10, 0, { actor: 1 }).map((row) => row.kind)).toEqual(['user.create'])

  expect(
    audit.count({ from: '2026-12-01T10:00:01.000Z', to: '2026-12-01T10:00:01.000Z' }),
  ).toBe(1)
  expect(audit.count({ from: '2026-12-02T00:00:00.000Z' })).toBe(0)
  expect(
    audit.list(10, 0, {
      kind: 'user.update',
      actor: 2,
      from: '2026-12-01T10:00:01.000Z',
      to: '2026-12-01T10:00:01.000Z',
    }),
  ).toHaveLength(1)
  expect(
    audit.list(10, 0, { kind: 'user.update', actor: 1 }),
  ).toEqual([])
})

async function setupGuardApp(): Promise<{ db: Database; app: ReturnType<typeof buildApp> }> {
  const db = freshDb()
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'admins','admin'),(2,null,'ops','category')",
  ).run()
  const hash = await hashPassword(PASSWORD)
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values " +
      "(1,'root','Root',1,?,'2026-01-01',0),(2,'bob','Bob',2,?,'2026-01-01',0)",
  ).run(hash, hash)

  const app = buildApp({ db, sessions: new SessionStore(db) })
  // Throwaway admin route: exercises the guard the way Tasks 9-10 routes will.
  app.get('/api/admin/probe', { preHandler: requireAdmin }, async () => ({ ok: true }))
  return { db, app }
}

async function login(app: ReturnType<typeof buildApp>, username: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username, password: PASSWORD },
  })
  expect(res.statusCode).toBe(200)
  return String(res.headers['set-cookie']).split(';')[0]
}

test('admin guard rejects anonymous requests with 401', async () => {
  const { app } = await setupGuardApp()
  const res = await app.inject({ method: 'GET', url: '/api/admin/probe' })
  expect(res.statusCode).toBe(401)
  expect(res.json()).toEqual({ error: 'unauthorized' })
})

test('admin guard rejects authenticated non-admins with 403 forbidden', async () => {
  const { app } = await setupGuardApp()
  const cookie = await login(app, 'bob')
  const res = await app.inject({ method: 'GET', url: '/api/admin/probe', headers: { cookie } })
  expect(res.statusCode).toBe(403)
  expect(res.json()).toEqual({ error: 'forbidden' })
})

test('admin guard admits admins', async () => {
  const { app } = await setupGuardApp()
  const cookie = await login(app, 'root')
  const res = await app.inject({ method: 'GET', url: '/api/admin/probe', headers: { cookie } })
  expect(res.statusCode).toBe(200)
  expect(res.json()).toEqual({ ok: true })
})

test('the global hook guards /api/admin routes that omit a route-level guard', async () => {
  const { app } = await setupGuardApp()
  // No `preHandler: requireAdmin` here: only the app-wide hook can protect it.
  app.get('/api/admin/global-probe', async () => ({ ok: true }))
  const bobCookie = await login(app, 'bob')
  const rootCookie = await login(app, 'root')

  const denied = await app.inject({
    method: 'GET',
    url: '/api/admin/global-probe',
    headers: { cookie: bobCookie },
  })
  expect(denied.statusCode).toBe(403)
  expect(denied.json()).toEqual({ error: 'forbidden' })

  const allowed = await app.inject({
    method: 'GET',
    url: '/api/admin/global-probe',
    headers: { cookie: rootCookie },
  })
  expect(allowed.statusCode).toBe(200)
  expect(allowed.json()).toEqual({ ok: true })
})

test('role changes take effect on the next request without a new login', async () => {
  const { db, app } = await setupGuardApp()
  const rootCookie = await login(app, 'root')
  const bobCookie = await login(app, 'bob')

  expect(
    (await app.inject({ method: 'GET', url: '/api/admin/probe', headers: { cookie: rootCookie } }))
      .statusCode,
  ).toBe(200)
  expect(
    (await app.inject({ method: 'GET', url: '/api/admin/probe', headers: { cookie: bobCookie } }))
      .statusCode,
  ).toBe(403)

  db.prepare('update users set role_id = 2 where id = 1').run()
  db.prepare('update users set role_id = 1 where id = 2').run()

  expect(
    (await app.inject({ method: 'GET', url: '/api/admin/probe', headers: { cookie: rootCookie } }))
      .statusCode,
  ).toBe(403)
  expect(
    (await app.inject({ method: 'GET', url: '/api/admin/probe', headers: { cookie: bobCookie } }))
      .statusCode,
  ).toBe(200)
})

test('a user whose role row is missing is denied', async () => {
  const { db, app } = await setupGuardApp()
  const cookie = await login(app, 'root')
  // Foreign keys prevent this in normal operation; the guard must still fail closed.
  db.pragma('foreign_keys = OFF')
  db.prepare('update users set role_id = 99 where id = 1').run()
  db.pragma('foreign_keys = ON')
  const res = await app.inject({ method: 'GET', url: '/api/admin/probe', headers: { cookie } })
  expect(res.statusCode).toBe(403)
  expect(res.json()).toEqual({ error: 'forbidden' })
})
