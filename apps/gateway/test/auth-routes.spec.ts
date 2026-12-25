import { expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'
import type { Database } from 'better-sqlite3'

const PASSWORD = 'AlicePassw0rd'

interface SetupOptions {
  status?: 'active' | 'disabled'
  mustChangePassword?: boolean
  passwordHash?: string
}

async function setupApp(options: SetupOptions = {}) {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'admin','admin')").run()
  const passwordHash = options.passwordHash ?? (await hashPassword(PASSWORD))
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password) values (1,'alice','Alice',1,?,'" +
      (options.status ?? 'active') +
      "','2026-01-01'," +
      (options.mustChangePassword ? 1 : 0) +
      ')',
  ).run(passwordHash)
  return buildApp({ db, sessions: new SessionStore(db) })
}

function sessionCookie(setCookie: string | string[] | undefined): string {
  expect(setCookie).toBeDefined()
  return String(setCookie).split(';')[0]
}

function insertUser(db: Database, username: string, passwordHash: string): void {
  db.prepare(
    "insert into users(username,display_name,role_id,password_hash,created_at,must_change_password) values (?,?,'1',?,'2026-01-01',0)",
  ).run(username, username, passwordHash)
}

test('login sets session cookie and me returns user', async () => {
  const app = await setupApp()
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  expect(res.statusCode).toBe(200)
  const cookie = res.headers['set-cookie']
  expect(String(cookie)).toContain('ha_session')
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: sessionCookie(cookie) } })
  expect(me.json().user.username).toBe('alice')
})

test('wrong password is 401 and unknown user does not leak', async () => {
  const app = await setupApp()
  const r1 = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'WrongPassw0rd' } })
  const r2 = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'ghost', password: 'WrongPassw0rd' } })
  expect(r1.statusCode).toBe(401)
  expect(r2.statusCode).toBe(401)
  expect(r1.json()).toEqual(r2.json())
})

test('malformed stored hash is treated exactly like invalid credentials', async () => {
  const app = await setupApp({ passwordHash: 'not-a-valid-hash' })
  const bad = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  const ghost = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'ghost', password: PASSWORD } })
  expect(bad.statusCode).toBe(401)
  expect(bad.json()).toEqual(ghost.json())
})

test('login cookie carries httpOnly, sameSite=lax and path=/', async () => {
  const app = await setupApp()
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  const raw = String(res.headers['set-cookie']).toLowerCase()
  expect(raw).toContain('httponly')
  expect(raw).toContain('samesite=lax')
  expect(raw).toContain('path=/')
  expect(raw).toContain('max-age=28800')
})

test('disabled user gets 403 disabled', async () => {
  const app = await setupApp({ status: 'disabled' })
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  expect(res.statusCode).toBe(403)
  expect(res.json()).toEqual({ error: 'disabled' })
})

test('disabled user with a wrong password gets the uniform 401', async () => {
  const app = await setupApp({ status: 'disabled' })
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'WrongPassw0rd' } })
  expect(res.statusCode).toBe(401)
  expect(res.json()).toEqual({ error: 'invalid_credentials' })
})

test('an existing session stops working once the user is disabled', async () => {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'admin','admin')").run()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values (1,'alice','Alice',1,?,'2026-01-01',0)",
  ).run(await hashPassword(PASSWORD))
  const app = buildApp({ db, sessions: new SessionStore(db) })

  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  expect(login.statusCode).toBe(200)
  const cookie = sessionCookie(login.headers['set-cookie'])

  db.prepare("update users set status = 'disabled' where id = 1").run()
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })
  expect(me.statusCode).toBe(401)
})

test('me without a session is 401 unauthorized', async () => {
  const app = await setupApp()
  const res = await app.inject({ method: 'GET', url: '/api/auth/me' })
  expect(res.statusCode).toBe(401)
  expect(res.json()).toEqual({ error: 'unauthorized' })
})

test('logout clears the cookie and invalidates the session', async () => {
  const app = await setupApp()
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  const cookie = sessionCookie(login.headers['set-cookie'])
  const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } })
  expect(out.statusCode).toBe(204)
  expect(String(out.headers['set-cookie'])).toContain('ha_session')
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })
  expect(me.statusCode).toBe(401)
})

test('browser /logout revokes the session and redirects to the login page', async () => {
  const app = await setupApp()
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  const cookie = sessionCookie(login.headers['set-cookie'])
  const out = await app.inject({ method: 'POST', url: '/logout', headers: { cookie } })
  expect(out.statusCode).toBe(302)
  expect(out.headers.location).toBe('/login')
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })
  expect(me.statusCode).toBe(401)
})

test('browser /logout accepts the empty form body a plain HTML form sends', async () => {
  const app = await setupApp()
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  const cookie = sessionCookie(login.headers['set-cookie'])
  const out = await app.inject({
    method: 'POST',
    url: '/logout',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: '',
  })
  expect(out.statusCode).toBe(302)
  expect(out.headers.location).toBe('/login')
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })
  expect(me.statusCode).toBe(401)
})

test('browser /logout rejects a cross-site request and keeps the session', async () => {
  const app = await setupApp()
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  const cookie = sessionCookie(login.headers['set-cookie'])
  const out = await app.inject({
    method: 'POST',
    url: '/logout',
    headers: { cookie, origin: 'https://evil.example' },
  })
  expect(out.statusCode).toBe(403)
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })
  expect(me.statusCode).toBe(200)
})

test('GET /logout is not a state-changing endpoint', async () => {
  const app = await setupApp()
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  const cookie = sessionCookie(login.headers['set-cookie'])
  const out = await app.inject({ method: 'GET', url: '/logout', headers: { cookie } })
  expect(out.statusCode).toBe(404)
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })
  expect(me.statusCode).toBe(200)
})

test('malformed cookie encoding is 401, not 500', async () => {
  const app = await setupApp()
  const res = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: 'ha_session=%E0%A4%A' },
  })
  expect(res.statusCode).toBe(401)
  expect(res.json()).toEqual({ error: 'unauthorized' })
})

test('healthz is public', async () => {
  const app = await setupApp()
  const res = await app.inject({ method: 'GET', url: '/healthz' })
  expect(res.statusCode).toBe(200)
  expect(res.json()).toEqual({ status: 'ok' })
})

test('must-change user can reach me but is blocked elsewhere', async () => {
  const app = await setupApp({ mustChangePassword: true })
  app.get('/api/protected/example', async () => ({ ok: true }))

  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  expect(login.statusCode).toBe(200)
  expect(login.json().user.mustChangePassword).toBe(true)
  const cookie = sessionCookie(login.headers['set-cookie'])

  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })
  expect(me.statusCode).toBe(200)

  const blocked = await app.inject({ method: 'GET', url: '/api/protected/example', headers: { cookie } })
  expect(blocked.statusCode).toBe(403)
  expect(blocked.json()).toEqual({ error: 'password_change_required' })
})

test('change-password rejects wrong old password and weak new password', async () => {
  const app = await setupApp()
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  const cookie = sessionCookie(login.headers['set-cookie'])

  const wrongOld = await app.inject({
    method: 'POST',
    url: '/api/auth/change-password',
    headers: { cookie },
    payload: { oldPassword: 'WrongPassw0rd', newPassword: 'BrandNewPassw0rd' },
  })
  expect(wrongOld.statusCode).toBe(401)
  expect(wrongOld.json()).toEqual({ error: 'invalid_credentials' })

  const weak = await app.inject({
    method: 'POST',
    url: '/api/auth/change-password',
    headers: { cookie },
    payload: { oldPassword: PASSWORD, newPassword: 'short' },
  })
  expect(weak.statusCode).toBe(400)
  expect(weak.json()).toEqual({ error: 'password_policy' })
})

test('change-password updates hash, clears flag and revokes other sessions', async () => {
  const app = await setupApp({ mustChangePassword: true })
  app.get('/api/protected/example', async () => ({ ok: true }))

  const first = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  const other = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  const currentCookie = sessionCookie(first.headers['set-cookie'])
  const otherCookie = sessionCookie(other.headers['set-cookie'])

  const changed = await app.inject({
    method: 'POST',
    url: '/api/auth/change-password',
    headers: { cookie: currentCookie },
    payload: { oldPassword: PASSWORD, newPassword: 'BrandNewPassw0rd' },
  })
  expect(changed.statusCode).toBe(200)
  expect(changed.json().user.mustChangePassword).toBe(false)
  const freshCookie = sessionCookie(changed.headers['set-cookie'])
  expect(freshCookie).not.toBe('')

  // Current session was reissued; the old token and the other session are dead.
  expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: currentCookie } })).statusCode).toBe(401)
  expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: otherCookie } })).statusCode).toBe(401)
  expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: freshCookie } })).statusCode).toBe(200)

  // New password works, old password no longer does.
  const oldLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } })
  expect(oldLogin.statusCode).toBe(401)
  const newLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'BrandNewPassw0rd' } })
  expect(newLogin.statusCode).toBe(200)

  // Flag cleared: the protected route is now reachable.
  const allowed = await app.inject({ method: 'GET', url: '/api/protected/example', headers: { cookie: freshCookie } })
  expect(allowed.statusCode).toBe(200)
})

test('insertUser helper inserts extra users at role 1', async () => {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'admin','admin')").run()
  insertUser(db, 'bob', await hashPassword('BobPassw0rd'))
  const app = buildApp({ db, sessions: new SessionStore(db) })
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'bob', password: 'BobPassw0rd' } })
  expect(res.statusCode).toBe(200)
})
