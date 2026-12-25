import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'
import { OverloadProtection } from '../src/limits/protection'

const PASSWORD = 'LimitsTestPass1'
type App = ReturnType<typeof buildApp>

async function setupApp(options: {
  protection: OverloadProtection
  exportDir?: string
}): Promise<App> {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  const hash = await hashPassword(PASSWORD)
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values " +
      "(1,'root','Root',1,?,'2026-01-01',0),(2,'bob','Bob',2,?,'2026-01-01',0)",
  ).run(hash, hash)
  return buildApp({
    db,
    sessions: new SessionStore(db),
    protection: options.protection,
    ...(options.exportDir === undefined ? {} : { contextExportDir: options.exportDir }),
  })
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

async function adminHeaders(app: App): Promise<{ cookie: string; 'x-csrf-token': string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'root', password: PASSWORD },
  })
  expect(res.statusCode).toBe(200)
  const cookies = rawCookies(res.headers['set-cookie'])
  return {
    cookie: cookieHeader(cookies),
    'x-csrf-token': cookieValue(cookies, 'ha_csrf')!,
  }
}

test('anonymous requests are limited per IP with 429 + Retry-After; /healthz is exempt', async () => {
  const app = await setupApp({
    protection: new OverloadProtection({ ipPerMinute: 2, userPerMinute: 100 }),
  })

  expect((await app.inject({ method: 'GET', url: '/api/auth/me' })).statusCode).toBe(401)
  expect((await app.inject({ method: 'GET', url: '/api/auth/me' })).statusCode).toBe(401)

  const limited = await app.inject({ method: 'GET', url: '/api/auth/me' })
  expect(limited.statusCode).toBe(429)
  expect(limited.json().error).toBe('rate_limited')
  expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1)

  // 健康检查与指标抓取永不被限流。
  for (let i = 0; i < 5; i++) {
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200)
  }
})

test('authenticated requests use a per-user bucket, not the IP bucket', async () => {
  const app = await setupApp({
    protection: new OverloadProtection({ ipPerMinute: 100, userPerMinute: 2 }),
  })
  const headers = await adminHeaders(app)

  expect(
    (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: headers.cookie } }))
      .statusCode,
  ).toBe(200)
  expect(
    (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: headers.cookie } }))
      .statusCode,
  ).toBe(200)
  const limited = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: headers.cookie },
  })
  expect(limited.statusCode).toBe(429)
  expect(limited.json().error).toBe('rate_limited')

  // 同一 IP 的匿名请求不受该用户配额影响。
  expect((await app.inject({ method: 'GET', url: '/api/auth/me' })).statusCode).toBe(401)
})

test('the export route group has its own tighter per-user limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-export-limit-'))
  try {
    const app = await setupApp({
      protection: new OverloadProtection({
        ipPerMinute: 300,
        userPerMinute: 100,
        exportPerMinute: 1,
      }),
      exportDir: dir,
    })
    const headers = await adminHeaders(app)
    const url = '/api/admin/context/export'

    expect((await app.inject({ method: 'POST', url, headers })).statusCode).toBe(200)
    const limited = await app.inject({ method: 'POST', url, headers })
    expect(limited.statusCode).toBe(429)
    expect(limited.json().error).toBe('rate_limited')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a full export gate answers 503 + Retry-After and recovers after release', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-export-gate-'))
  try {
    const protection = new OverloadProtection({
      ipPerMinute: 300,
      userPerMinute: 100,
      gateCapacities: { export: 1 },
    })
    const app = await setupApp({ protection, exportDir: dir })
    const headers = await adminHeaders(app)
    const url = '/api/admin/context/export'

    const held = protection.gate('export')!.tryEnter()
    expect(held).not.toBeNull()

    const rejected = await app.inject({ method: 'POST', url, headers })
    expect(rejected.statusCode).toBe(503)
    expect(rejected.json().error).toBe('server_overloaded')
    expect(Number(rejected.headers['retry-after'])).toBeGreaterThanOrEqual(1)

    held!()
    expect((await app.inject({ method: 'POST', url, headers })).statusCode).toBe(200)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HA_RATE_LIMIT=off disables request limiting and gates', async () => {
  const protection = new OverloadProtection({ enabled: false, ipPerMinute: 1 })
  expect(protection.gate('export')).toBeUndefined()

  const app = await setupApp({ protection })
  for (let i = 0; i < 3; i++) {
    expect((await app.inject({ method: 'GET', url: '/api/auth/me' })).statusCode).toBe(401)
  }
})

test('system status reports limits, gates and probe circuits to admins only', async () => {
  const app = await setupApp({
    protection: new OverloadProtection({ ipPerMinute: 300, userPerMinute: 100 }),
  })
  const admin = await adminHeaders(app)
  const status = await app.inject({
    method: 'GET',
    url: '/api/admin/system-status',
    headers: { cookie: admin.cookie },
  })
  expect(status.statusCode).toBe(200)
  const body = status.json() as {
    rateLimit: { enabled: boolean; limits: { ipPerMinute: number } }
    gates: Array<{ name: string }>
    probeCircuits: unknown[]
  }
  expect(body.rateLimit.enabled).toBe(true)
  expect(body.rateLimit.limits.ipPerMinute).toBe(300)
  expect(body.gates.map((gate) => gate.name).sort()).toEqual([
    'container',
    'export',
    'heavy',
    'login',
    'report',
    'supply',
  ])
  expect(body.probeCircuits).toEqual([])

  // 非管理员被全局 /api/admin 守卫拦下；匿名要求登录。
  const bob = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'bob', password: PASSWORD },
  })
  const bobCookies = rawCookies(bob.headers['set-cookie'])
  expect(
    (
      await app.inject({
        method: 'GET',
        url: '/api/admin/system-status',
        headers: { cookie: cookieHeader(bobCookies) },
      })
    ).statusCode,
  ).toBe(403)
  expect((await app.inject({ method: 'GET', url: '/api/admin/system-status' })).statusCode).toBe(
    401,
  )
})
