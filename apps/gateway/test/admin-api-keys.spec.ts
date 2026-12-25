import { expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'

type Db = ReturnType<typeof openDb>
type App = ReturnType<typeof buildApp>

function setup(): { db: Db; app: App; sessions: SessionStore } {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  const insertUser = db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (?, ?, ?, ?, 'x', 'active', '2026-01-01T00:00:00.000Z', 0)`,
  )
  insertUser.run(1, 'root', 'Root', 1)
  insertUser.run(2, 'alice', 'Alice', 2)
  const sessions = new SessionStore(db)
  const app = buildApp({ db, sessions })
  return { db, app, sessions }
}

function headersFor(
  sessions: SessionStore,
  userId: number,
  options: { csrf?: boolean } = {},
): Record<string, string> {
  const token = sessions.create(userId)
  const cookies = [`ha_session=${token}`]
  const headers: Record<string, string> = {}
  if (options.csrf !== false) {
    const csrf = `csrf-${userId}-${Math.random().toString(36).slice(2)}`
    cookies.push(`ha_csrf=${csrf}`)
    headers['x-csrf-token'] = csrf
  }
  headers.cookie = cookies.join('; ')
  return headers
}

test('admin creates a key, sees it in the list without the secret, and revokes it', async () => {
  const { db, app, sessions } = setup()
  const headers = headersFor(sessions, 1)

  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/api-keys',
    headers,
    payload: { name: '发布流水线', scopes: ['project:read', 'audit:read'] },
  })
  expect(created.statusCode).toBe(201)
  const payload = created.json() as {
    key: { id: number; prefix: string; scopes: string[]; revokedAt: string | null }
    secret: string
  }
  expect(payload.secret).toMatch(/^ha\./)
  expect(payload.key.scopes).toEqual(['project:read', 'audit:read'])

  const list = await app.inject({ method: 'GET', url: '/api/admin/api-keys', headers })
  expect(list.statusCode).toBe(200)
  expect(list.body).not.toContain(payload.secret)
  expect(list.json().keys).toHaveLength(1)

  const audit = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?kind=api_key.create',
    headers,
  })
  expect(audit.json().events.length).toBeGreaterThanOrEqual(1)
  expect(audit.body).not.toContain(payload.secret)
  expect(audit.body).toContain(payload.key.prefix)

  const revoke = await app.inject({
    method: 'POST',
    url: `/api/admin/api-keys/${payload.key.id}/revoke`,
    headers,
  })
  expect(revoke.statusCode).toBe(200)
  expect(revoke.json().key.revokedAt).not.toBeNull()

  const again = await app.inject({
    method: 'POST',
    url: `/api/admin/api-keys/${payload.key.id}/revoke`,
    headers,
  })
  expect(again.statusCode).toBe(200)
  expect(again.json().key.revokedAt).toBe(revoke.json().key.revokedAt)

  const missing = await app.inject({
    method: 'POST',
    url: '/api/admin/api-keys/999/revoke',
    headers,
  })
  expect(missing.statusCode).toBe(404)

  const revokeAudit = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?kind=api_key.revoke',
    headers,
  })
  expect(revokeAudit.json().events.length).toBeGreaterThanOrEqual(2)
  const row = db.prepare('select scopes_json, secret_hash from api_keys').get() as {
    scopes_json: string
    secret_hash: string
  }
  expect(row.scopes_json).toBe('["project:read","audit:read"]')
  expect(JSON.stringify(row)).not.toContain(payload.secret)
})

test('non-admin cannot manage keys; admin writes require CSRF', async () => {
  const { app, sessions } = setup()

  const member = headersFor(sessions, 2)
  const denied = await app.inject({ method: 'GET', url: '/api/admin/api-keys', headers: member })
  expect(denied.statusCode).toBe(403)

  const noCsrf = headersFor(sessions, 1, { csrf: false })
  const blocked = await app.inject({
    method: 'POST',
    url: '/api/admin/api-keys',
    headers: noCsrf,
    payload: { name: 'x', scopes: ['project:read'] },
  })
  expect(blocked.statusCode).toBe(403)
  expect(blocked.json()).toEqual({ error: 'csrf' })
})

test('validates name, scopes and expiry', async () => {
  const { app, sessions } = setup()
  const headers = headersFor(sessions, 1)

  const cases: Array<{ payload: Record<string, unknown>; error: string }> = [
    { payload: { name: '   ', scopes: ['project:read'] }, error: 'invalid_name' },
    { payload: { name: 'x', scopes: [] }, error: 'invalid_scopes' },
    { payload: { name: 'x', scopes: ['project:read', 'project:read'] }, error: 'invalid_scopes' },
    { payload: { name: 'x', scopes: ['root:all'] }, error: 'invalid_scopes' },
    {
      payload: { name: 'x', scopes: ['project:read'], expiresAt: '2020-01-01T00:00:00.000Z' },
      error: 'invalid_expires_at',
    },
    {
      payload: { name: 'x', scopes: ['project:read'], expiresAt: 'not-a-date' },
      error: 'invalid_expires_at',
    },
  ]
  for (const { payload, error } of cases) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/api-keys',
      headers,
      payload,
    })
    expect(res.statusCode, error).toBe(400)
    expect(res.json()).toEqual({ error })
  }
})
