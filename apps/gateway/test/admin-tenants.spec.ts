/**
 * 管理端租户状态与操作：全量用户列表 + 状态、重启/停止透传管理员 actorId、
 * 非管理员/CSRF/未知用户/租户服务缺失的错误码，以及运行时不泄露容器信息。
 *
 * 用同形假 TenantService（不碰 Docker、不写审计），按调用参数断言 actorId 与 reason。
 */

import type { Database } from 'better-sqlite3'
import { expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'
import type {
  TenantService,
  TenantStatus,
  TenantStopOptions,
} from '../src/runtime/tenant-service'
import type { TenantHandle } from '../src/runtime/types'

const PASSWORD = ['Admin', 'Pass', '9'].join('')

type App = ReturnType<typeof buildApp>

interface RestartCall {
  user: { id: number; username: string }
  actorId: number | null
}

interface StopCall {
  userId: number
  username: string
  opts: TenantStopOptions | undefined
}

const HANDLE: TenantHandle = {
  containerId: 'cid-secret',
  containerName: 'hundred-artisans-u-2',
  networkName: 'hundred-artisans-u2',
  ipAddress: '10.9.9.9',
  state: 'running',
  skills: '',
  capabilities: '',
  context: '',
  imageCurrent: true,
}

function createFakeTenants() {
  const states = new Map<number, TenantStatus>()
  const restarts: RestartCall[] = []
  const stops: StopCall[] = []
  let restartError: unknown = null
  let stopError: unknown = null
  let statusError: unknown = null

  const tenants = {
    statusFor(userId: number): TenantStatus {
      if (statusError !== null) throw statusError
      return states.get(userId) ?? { state: 'absent', containerId: null, lastActiveAt: null }
    },
    async restartForUser(
      user: { id: number; username: string },
      actorId: number | null = null,
    ): Promise<TenantHandle> {
      restarts.push({ user: { ...user }, actorId })
      if (restartError !== null) throw restartError
      states.set(user.id, {
        state: 'running',
        containerId: HANDLE.containerId,
        lastActiveAt: '2026-12-01T10:00:00.000Z',
      })
      return HANDLE
    },
    async stopForUser(
      userId: number,
      username: string,
      opts?: TenantStopOptions,
    ): Promise<void> {
      stops.push({ userId, username, opts })
      if (stopError !== null) throw stopError
      states.set(userId, { state: 'stopped', containerId: HANDLE.containerId, lastActiveAt: null })
    },
  }

  return {
    tenants: tenants as unknown as TenantService,
    states,
    restarts,
    stops,
    failRestart(error: unknown): void {
      restartError = error
    },
    failStop(error: unknown): void {
      stopError = error
    },
    failStatus(error: unknown): void {
      statusError = error
    },
  }
}

async function setupApp(options: { withTenants?: boolean } = {}) {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  const hash = await hashPassword(PASSWORD)
  db.prepare(
    'insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values ' +
      "(1,'root','Root',1,?,'2026-01-01',0),(2,'bob','Bob',2,?,'2026-01-01',0),(3,'carol','Carol',2,?,'2026-01-01',0)",
  ).run(hash, hash, hash)

  const fake = createFakeTenants()
  const app = buildApp({
    db,
    sessions: new SessionStore(db),
    tenants: options.withTenants === false ? undefined : fake.tenants,
  })
  return { db, app, fake }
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
    payload: { username, password },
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

test('admin sees every user with its state and no container detail', async () => {
  const { app, fake } = await setupApp()
  fake.states.set(1, {
    state: 'running',
    containerId: 'cid-secret',
    lastActiveAt: '2026-12-01T09:00:00.000Z',
  })
  fake.states.set(2, { state: 'stopped', containerId: null, lastActiveAt: null })
  const headers = await adminHeaders(app)

  const res = await app.inject({ method: 'GET', url: '/api/admin/tenants', headers })
  expect(res.statusCode).toBe(200)
  expect(res.json()).toEqual({
    tenants: [
      { userId: 1, username: 'root', state: 'running', lastActiveAt: '2026-12-01T09:00:00.000Z' },
      { userId: 2, username: 'bob', state: 'stopped', lastActiveAt: null },
      { userId: 3, username: 'carol', state: 'absent', lastActiveAt: null },
    ],
  })

  const serialized = JSON.stringify(res.json())
  expect(serialized).not.toContain('cid-secret')
  expect(serialized).not.toContain('containerId')
  expect(serialized).not.toContain('10.9.9.9')
})

test('non-admin is rejected with 403 and never reaches the tenant service', async () => {
  const { app, fake } = await setupApp()
  const cookies = await login(app, 'bob')

  const list = await app.inject({
    method: 'GET',
    url: '/api/admin/tenants',
    headers: { cookie: cookieHeader(cookies) },
  })
  expect(list.statusCode).toBe(403)
  expect(list.json()).toEqual({ error: 'forbidden' })

  const restart = await app.inject({
    method: 'POST',
    url: '/api/admin/tenants/2/restart',
    headers: {
      cookie: cookieHeader(cookies),
      'x-csrf-token': cookieValue(cookies, 'ha_csrf')!,
    },
  })
  expect(restart.statusCode).toBe(403)
  expect(fake.restarts).toHaveLength(0)
})

test('a write without the CSRF header is rejected with 403', async () => {
  const { app, fake } = await setupApp()
  const cookies = await adminHeaders(app)

  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/tenants/2/restart',
    headers: { cookie: cookies.cookie },
  })
  expect(res.statusCode).toBe(403)
  expect(res.json()).toEqual({ error: 'csrf' })
  expect(fake.restarts).toHaveLength(0)
})

test('unknown and malformed user ids are 404 not_found', async () => {
  const { app, fake } = await setupApp()
  const headers = await adminHeaders(app)

  for (const url of [
    '/api/admin/tenants/999/restart',
    '/api/admin/tenants/999/stop',
    '/api/admin/tenants/abc/restart',
    '/api/admin/tenants/abc/stop',
  ]) {
    const res = await app.inject({ method: 'POST', url, headers })
    expect(res.statusCode, url).toBe(404)
    expect(res.json(), url).toEqual({ error: 'not_found' })
  }
  expect(fake.restarts).toHaveLength(0)
  expect(fake.stops).toHaveLength(0)
})

test('restart passes the admin id as actorId and returns the read-back state', async () => {
  const { app, fake, db } = await setupApp()
  const headers = await adminHeaders(app)

  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/tenants/2/restart',
    headers,
  })
  expect(res.statusCode).toBe(200)
  expect(res.json()).toEqual({ state: 'running' })
  expect(fake.restarts).toEqual([{ user: { id: 2, username: 'bob' }, actorId: 1 }])
  expect(JSON.stringify(res.json())).not.toContain('cid-secret')

  // The service owns tenant.restart auditing; the route must not add its own.
  const kinds = (db.prepare('select kind from audit_events').all() as { kind: string }[]).map(
    (row) => row.kind,
  )
  expect(kinds).not.toContain('tenant.restart')
})

test('stop uses reason manual with the admin id as actorId', async () => {
  const { app, fake } = await setupApp()
  const headers = await adminHeaders(app)

  const res = await app.inject({ method: 'POST', url: '/api/admin/tenants/2/stop', headers })
  expect(res.statusCode).toBe(200)
  expect(res.json()).toEqual({ state: 'stopped' })
  expect(fake.stops).toEqual([
    {
      userId: 2,
      username: 'bob',
      opts: { reason: 'manual', actorId: 1 },
    },
  ])
})

test('runtime failures map to a stable code without leaking the message', async () => {
  const { app, fake } = await setupApp()
  fake.failRestart(
    Object.assign(new Error('docker exploded at 10.9.9.9'), { code: 'tenant_start_timeout' }),
  )
  const headers = await adminHeaders(app)

  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/tenants/2/restart',
    headers,
  })
  expect(res.statusCode).toBe(502)
  expect(res.json()).toEqual({ error: 'tenant_operation_failed', code: 'tenant_start_timeout' })
  expect(JSON.stringify(res.json())).not.toContain('docker exploded')
})

test('non-admin stays 403 for tenant endpoints even without a tenant service', async () => {
  const { app } = await setupApp({ withTenants: false })
  const cookies = await login(app, 'bob')

  // The admin guard runs before the 503/CSRF checks, so a non-admin never learns
  // whether tenants are configured.
  const list = await app.inject({
    method: 'GET',
    url: '/api/admin/tenants',
    headers: { cookie: cookieHeader(cookies) },
  })
  expect(list.statusCode).toBe(403)
  expect(list.json()).toEqual({ error: 'forbidden' })

  const stop = await app.inject({
    method: 'POST',
    url: '/api/admin/tenants/2/stop',
    headers: { cookie: cookieHeader(cookies) },
  })
  expect(stop.statusCode).toBe(403)
  expect(stop.json()).toEqual({ error: 'forbidden' })
})

test('a stop without the CSRF header is rejected with 403', async () => {
  const { app, fake } = await setupApp()
  const headers = await adminHeaders(app)

  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/tenants/2/stop',
    headers: { cookie: headers.cookie },
  })
  expect(res.statusCode).toBe(403)
  expect(res.json()).toEqual({ error: 'csrf' })
  expect(fake.stops).toHaveLength(0)
})

test('unexpected status lookup failures map to 500 internal_error without a message', async () => {
  const { app, fake } = await setupApp()
  fake.failStatus(Object.assign(new Error('db exploded at 10.9.9.9'), { code: 'SQLITE_ERROR' }))
  const headers = await adminHeaders(app)

  const res = await app.inject({ method: 'GET', url: '/api/admin/tenants', headers })
  expect(res.statusCode).toBe(500)
  expect(res.json()).toEqual({ error: 'internal_error' })
  expect(JSON.stringify(res.json())).not.toContain('db exploded')
})

test('without a tenant service the endpoints answer 503 tenants_unavailable', async () => {
  const { app } = await setupApp({ withTenants: false })
  const headers = await adminHeaders(app)

  const list = await app.inject({ method: 'GET', url: '/api/admin/tenants', headers })
  expect(list.statusCode).toBe(503)
  expect(list.json()).toEqual({ error: 'tenants_unavailable' })

  const restart = await app.inject({
    method: 'POST',
    url: '/api/admin/tenants/2/restart',
    headers,
  })
  expect(restart.statusCode).toBe(503)
  expect(restart.json()).toEqual({ error: 'tenants_unavailable' })

  const stop = await app.inject({ method: 'POST', url: '/api/admin/tenants/2/stop', headers })
  expect(stop.statusCode).toBe(503)
  expect(stop.json()).toEqual({ error: 'tenants_unavailable' })
})
