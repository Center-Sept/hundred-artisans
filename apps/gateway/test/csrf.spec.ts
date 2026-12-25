import { expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'

const PASSWORD = 'AlicePassw0rd'

async function setupApp() {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'admin','admin')").run()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values (1,'alice','Alice',1,?,'2026-01-01',0)",
  ).run(await hashPassword(PASSWORD))
  const app = buildApp({ db, sessions: new SessionStore(db) })
  // Admin user routes are registered by the app; these stubs exercise the
  // CSRF guard on separate admin paths.
  app.post('/api/admin/probe-write', async () => ({ ok: true }))
  app.get('/api/admin/probe-read', async () => ({ ok: true }))
  return app
}

function rawCookies(setCookie: string | string[] | undefined): string[] {
  expect(setCookie).toBeDefined()
  const list = Array.isArray(setCookie) ? setCookie : [String(setCookie)]
  return list
}

function cookieValue(rawCookies: string[], name: string): string | undefined {
  for (const raw of rawCookies) {
    const pair = raw.split(';')[0]
    const separator = pair.indexOf('=')
    if (separator === -1) continue
    if (pair.slice(0, separator) !== name) continue
    return pair.slice(separator + 1)
  }
  return undefined
}

function cookieHeader(rawCookies: string[]): string {
  return rawCookies.map((raw) => raw.split(';')[0]).join('; ')
}

async function login(app: Awaited<ReturnType<typeof setupApp>>) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'alice', password: PASSWORD },
  })
  expect(res.statusCode).toBe(200)
  return rawCookies(res.headers['set-cookie'])
}

test('login issues a readable csrf cookie alongside the session cookie', async () => {
  const app = await setupApp()
  const cookies = await login(app)

  const csrf = cookies.find((raw) => raw.startsWith('ha_csrf'))
  expect(csrf).toBeDefined()
  expect(csrf).not.toMatch(/httponly/i)
  expect(String(csrf).toLowerCase()).toContain('path=/')
  expect(String(csrf).toLowerCase()).toContain('samesite=lax')

  const token = cookieValue(cookies, 'ha_csrf')
  expect(token).toBeDefined()
  expect(token!.length).toBeGreaterThanOrEqual(43)
})

test('admin writes require the csrf header to match the cookie', async () => {
  const app = await setupApp()
  const cookies = await login(app)
  const cookie = cookieHeader(cookies)
  const token = cookieValue(cookies, 'ha_csrf')!

  const missing = await app.inject({
    method: 'POST',
    url: '/api/admin/probe-write',
    headers: { cookie },
    payload: {},
  })
  expect(missing.statusCode).toBe(403)
  expect(missing.json()).toEqual({ error: 'csrf' })

  const mismatch = await app.inject({
    method: 'POST',
    url: '/api/admin/probe-write',
    headers: { cookie, 'x-csrf-token': 'not-the-token' },
    payload: {},
  })
  expect(mismatch.statusCode).toBe(403)
  expect(mismatch.json()).toEqual({ error: 'csrf' })

  const match = await app.inject({
    method: 'POST',
    url: '/api/admin/probe-write',
    headers: { cookie, 'x-csrf-token': token },
    payload: {},
  })
  expect(match.statusCode).toBe(200)
  expect(match.json()).toEqual({ ok: true })
})

test('csrf also guards PATCH and DELETE admin writes', async () => {
  const app = await setupApp()
  app.patch('/api/admin/users/1', async () => ({ ok: true }))
  app.delete('/api/admin/users/1', async () => ({ ok: true }))
  const cookies = await login(app)
  const cookie = cookieHeader(cookies)

  for (const method of ['PATCH', 'DELETE'] as const) {
    const res = await app.inject({ method, url: '/api/admin/users/1', headers: { cookie } })
    expect(res.statusCode).toBe(403)
    expect(res.json()).toEqual({ error: 'csrf' })
  }
})

test('admin reads and non-admin writes do not require csrf', async () => {
  const app = await setupApp()
  const cookies = await login(app)
  const cookie = cookieHeader(cookies)

  const read = await app.inject({ method: 'GET', url: '/api/admin/probe-read', headers: { cookie } })
  expect(read.statusCode).toBe(200)

  const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } })
  expect(logout.statusCode).toBe(204)
  expect(String(logout.headers['set-cookie'])).toContain('ha_csrf')
})

test('the bare /api/admin route is guarded', async () => {
  const app = await setupApp()
  app.post('/api/admin', async () => ({ ok: true }))
  const cookies = await login(app)
  const cookie = cookieHeader(cookies)

  const res = await app.inject({ method: 'POST', url: '/api/admin', headers: { cookie }, payload: {} })
  expect(res.statusCode).toBe(403)
  expect(res.json()).toEqual({ error: 'csrf' })
})

test('csrf guard fires for admin routes registered under a /api prefix plugin', async () => {
  const app = await setupApp()
  app.register(
    async (instance) => {
      instance.post('/admin/probe', async () => ({ ok: true }))
    },
    { prefix: '/api' },
  )
  const cookies = await login(app)
  const cookie = cookieHeader(cookies)

  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/probe',
    headers: { cookie },
    payload: {},
  })
  expect(res.statusCode).toBe(403)
  expect(res.json()).toEqual({ error: 'csrf' })
})

test('unauthenticated admin writes still get 401 before the csrf check', async () => {
  const app = await setupApp()
  const res = await app.inject({ method: 'POST', url: '/api/admin/probe-write', payload: {} })
  expect(res.statusCode).toBe(401)
  expect(res.json()).toEqual({ error: 'unauthorized' })
})
