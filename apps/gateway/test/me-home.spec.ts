import { randomBytes } from 'node:crypto'
import { afterEach, expect, test } from 'vitest'
import type { Database } from 'better-sqlite3'
import type { MeHome } from '@hundred-artisans/shared'
import { buildApp } from '../src/http/app'
import { migrate, openDb } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'
import { SECRET_KINDS } from '../src/secrets/crypto'
import { SecretsStore } from '../src/secrets/store'
import type { TenantService } from '../src/runtime/tenant-service'
import {
  STARTER_CATEGORY_ORDER,
  STARTER_SAMPLES,
  UNIVERSAL_STARTER_SAMPLE_ID,
  isStarterSecretKind,
  selectStarterSamples,
  type StarterCapabilities,
} from '../src/starter/catalog'

// 仅供测试的固定口令（非真实凭据），与既有测试保持同一写法。
const PASSWORD = ['Home', 'Pass', '123'].join('')
// 用于断言接口不回显的测试凭据值（非真实凭据）。
const SECRET_VALUE = ['home', 'secret', 'value', '123'].join('-')

type App = ReturnType<typeof buildApp>
type Headers = { cookie: string; 'x-csrf-token': string }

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

async function headersFor(app: App, username = 'alice'): Promise<Headers> {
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

function addRole(
  db: Database,
  id: number,
  name: string,
  kind: 'admin' | 'category' | 'subrole',
  parentId: number | null = null,
): void {
  db.prepare('insert into roles(id, parent_id, name, kind) values (?, ?, ?, ?)').run(
    id,
    parentId,
    name,
    kind,
  )
}

function setCapabilities(db: Database, roleId: number, capabilities: unknown): void {
  db.prepare(
    `insert into role_capabilities (role_id, capabilities_json) values (?, ?)
     on conflict(role_id) do update set capabilities_json = excluded.capabilities_json`,
  ).run(roleId, JSON.stringify(capabilities))
}

function insertUser(
  db: Database,
  hash: string,
  id: number,
  username: string,
  roleId: number,
): void {
  db.prepare(
    `insert into users (id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (?, ?, ?, ?, ?, 'active', '2026-01-01T00:00:00.000Z', 0)`,
  ).run(id, username, username, roleId, hash)
}

async function setup(options: { tenants?: TenantService } = {}) {
  const db = openDb(':memory:')
  migrate(db)
  addRole(db, 1, '管理员', 'admin')
  addRole(db, 2, '产品', 'category')
  addRole(db, 3, '产品经理', 'subrole', 2)
  const hash = await hashPassword(PASSWORD)
  insertUser(db, hash, 1, 'root', 1)
  insertUser(db, hash, 2, 'alice', 3)
  const app = buildApp({
    db,
    sessions: new SessionStore(db),
    ...(options.tenants === undefined ? {} : { tenants: options.tenants }),
  })
  return { db, app, hash }
}

let previousKey: string | undefined

afterEach(() => {
  if (previousKey === undefined) delete process.env.HA_SECRETS_KEY
  else process.env.HA_SECRETS_KEY = previousKey
  previousKey = undefined
})

test('anonymous requests are rejected with 401', async () => {
  const { app } = await setup()
  const res = await app.inject({ method: 'GET', url: '/api/me/home' })
  expect(res.statusCode).toBe(401)
  expect(res.json()).toEqual({ error: 'unauthorized' })
})

test('ordinary users and admins both get 200 with role, capabilities and samples', async () => {
  const { app, db } = await setup()
  setCapabilities(db, 3, {
    skills: ['enterprise-lifecycle'],
    mcpServers: [],
    shell: false,
    webAccess: true,
  })

  const aliceHeaders = await headersFor(app, 'alice')
  const aliceRes = await app.inject({ method: 'GET', url: '/api/me/home', headers: aliceHeaders })
  expect(aliceRes.statusCode).toBe(200)
  const alice = aliceRes.json() as MeHome
  expect(alice.role).toEqual({ id: 3, name: '产品经理' })
  expect(alice.capabilities).toEqual({
    skills: ['enterprise-lifecycle'],
    mcpServers: [],
    shell: false,
    webAccess: true,
  })
  expect(Object.keys(alice.capabilities).sort()).toEqual([
    'mcpServers',
    'shell',
    'skills',
    'webAccess',
  ])
  expect(alice.samples.length).toBeGreaterThan(0)
  expect(alice.samples[0]!.id).toBe(UNIVERSAL_STARTER_SAMPLE_ID)
  expect(alice.samples.some((sample) => sample.id === 'lifecycle-docs')).toBe(true)
  expect(alice.workspace).toBeNull()
  expect(aliceRes.headers['cache-control']).toBe('no-store')

  const adminHeaders = await headersFor(app, 'root')
  const adminRes = await app.inject({ method: 'GET', url: '/api/me/home', headers: adminHeaders })
  expect(adminRes.statusCode).toBe(200)
  const admin = adminRes.json() as MeHome
  expect(admin.role).toEqual({ id: 1, name: '管理员' })
  expect(admin.samples.map((sample) => sample.id)).toEqual([UNIVERSAL_STARTER_SAMPLE_ID])
})

test('response never exposes containerId or stored secret values', async () => {
  previousKey = process.env.HA_SECRETS_KEY
  process.env.HA_SECRETS_KEY = randomBytes(32).toString('base64')
  const lastActiveAt = '2026-12-15T08:00:00.000Z'
  const tenants = {
    statusFor: () => ({
      state: 'running',
      containerId: 'c1-container-internal',
      lastActiveAt,
    }),
  } as unknown as TenantService

  const { app, db } = await setup({ tenants })
  setCapabilities(db, 3, { skills: ['enterprise-code-scan'], mcpServers: [], shell: true })
  new SecretsStore(db).set(2, 'oag-pat', SECRET_VALUE)

  const headers = await headersFor(app, 'alice')
  const res = await app.inject({ method: 'GET', url: '/api/me/home', headers })
  expect(res.statusCode).toBe(200)
  const body = res.json() as MeHome
  expect(body.workspace).toEqual({ state: 'running', lastActiveAt })
  expect(Object.keys(body.workspace!)).toEqual(['state', 'lastActiveAt'])
  expect(res.body).not.toContain('containerId')
  expect(res.body).not.toContain('c1-container-internal')
  expect(res.body).not.toContain(SECRET_VALUE)
})

test('capabilities inherit from parents, override field by field, and role updates apply immediately', async () => {
  const { app, db, hash } = await setup()
  addRole(db, 10, '开发', 'category')
  addRole(db, 11, '后端开发', 'subrole', 10)
  insertUser(db, hash, 3, 'bob', 11)
  setCapabilities(db, 10, {
    skills: ['enterprise-lifecycle', 'enterprise-code-scan'],
    mcpServers: ['enterprise-gitlab', 'enterprise-ops'],
    shell: true,
    webAccess: true,
    sandboxMode: 'workspace-write',
  })
  setCapabilities(db, 11, { skills: ['enterprise-code-scan'] })

  const bobHeaders = await headersFor(app, 'bob')
  const first = await app.inject({ method: 'GET', url: '/api/me/home', headers: bobHeaders })
  expect(first.statusCode).toBe(200)
  const firstBody = first.json() as MeHome
  expect(firstBody.role).toEqual({ id: 11, name: '后端开发' })
  expect(firstBody.capabilities).toEqual({
    skills: ['enterprise-code-scan'],
    mcpServers: ['enterprise-gitlab', 'enterprise-ops'],
    shell: true,
    webAccess: true,
  })
  // 只返回四项能力摘要，不泄露 sandboxMode 等模板细节。
  expect(JSON.stringify(firstBody.capabilities)).not.toContain('sandboxMode')
  expect(firstBody.samples.some((sample) => sample.id === 'code-scan')).toBe(true)
  expect(firstBody.samples.some((sample) => sample.id === 'ops-dev-logs')).toBe(true)

  // 管理员改角色的 mcpServers 后，下一个请求立即反映新能力与新样例。
  const adminHeaders = await headersFor(app, 'root')
  const update = await app.inject({
    method: 'PUT',
    url: '/api/admin/roles/11/capabilities',
    headers: adminHeaders,
    payload: { capabilities: { mcpServers: ['enterprise-oag'] } },
  })
  expect(update.statusCode).toBe(204)

  const second = await app.inject({ method: 'GET', url: '/api/me/home', headers: bobHeaders })
  expect(second.statusCode).toBe(200)
  const secondBody = second.json() as MeHome
  expect(secondBody.capabilities).toEqual({
    skills: ['enterprise-lifecycle', 'enterprise-code-scan'],
    mcpServers: ['enterprise-oag'],
    shell: true,
    webAccess: true,
  })
  expect(secondBody.samples.some((sample) => sample.id === 'oag-ticket-release')).toBe(true)
  expect(secondBody.samples.some((sample) => sample.id === 'ops-dev-logs')).toBe(false)
})

test('a missing role row or a broken role tree degrades safely without failing the endpoint', async () => {
  const { app, db, hash } = await setup()
  db.pragma('foreign_keys = OFF')
  db.prepare("update users set role_id = 999 where username = 'alice'").run()

  const aliceHeaders = await headersFor(app, 'alice')
  const missing = await app.inject({ method: 'GET', url: '/api/me/home', headers: aliceHeaders })
  expect(missing.statusCode).toBe(200)
  const missingBody = missing.json() as MeHome
  expect(missingBody.role).toEqual({ id: 999, name: '' })
  expect(missingBody.capabilities).toEqual({
    skills: [],
    mcpServers: [],
    shell: false,
    webAccess: false,
  })
  expect(missingBody.samples).toHaveLength(1)
  expect(missingBody.samples[0]).toMatchObject({
    id: UNIVERSAL_STARTER_SAMPLE_ID,
    needsSecrets: [],
  })

  // Broken role tree (missing parent / cycle): keep the role name, but the
  // resolveCapabilities failure clears capabilities and starter samples.
  addRole(db, 30, '断链角色', 'category')
  db.prepare('update roles set parent_id = 998 where id = 30').run()
  setCapabilities(db, 30, { skills: ['enterprise-code-scan'], mcpServers: ['enterprise-gitlab'], shell: true })
  addRole(db, 31, '成环角色甲', 'category')
  addRole(db, 32, '成环角色乙', 'category')
  db.prepare('update roles set parent_id = 32 where id = 31').run()
  db.prepare('update roles set parent_id = 31 where id = 32').run()
  setCapabilities(db, 31, { skills: ['enterprise-lifecycle'], webAccess: true })
  insertUser(db, hash, 3, 'bob', 30)
  insertUser(db, hash, 4, 'carol', 31)
  db.pragma('foreign_keys = ON')

  for (const [username, roleId, name] of [
    ['bob', 30, '断链角色'],
    ['carol', 31, '成环角色甲'],
  ] as const) {
    const headers = await headersFor(app, username)
    const res = await app.inject({ method: 'GET', url: '/api/me/home', headers })
    expect(res.statusCode, username).toBe(200)
    const body = res.json() as MeHome
    expect(body.role, username).toEqual({ id: roleId, name })
    expect(body.capabilities, username).toEqual({
      skills: [],
      mcpServers: [],
      shell: false,
      webAccess: false,
    })
    expect(body.samples, username).toHaveLength(1)
    expect(body.samples[0], username).toMatchObject({
      id: UNIVERSAL_STARTER_SAMPLE_ID,
      needsSecrets: [],
    })
  }
})

test('sample matching follows capabilities: ops-only lacks code-scan, code-scan role includes it', async () => {
  const { app, db, hash } = await setup()
  addRole(db, 20, '运维', 'category')
  addRole(db, 21, '测试', 'category')
  insertUser(db, hash, 3, 'bob', 20)
  insertUser(db, hash, 4, 'carol', 21)
  setCapabilities(db, 20, { mcpServers: ['enterprise-ops'] })
  setCapabilities(db, 21, { skills: ['enterprise-code-scan'] })

  const bobHeaders = await headersFor(app, 'bob')
  const bobRes = await app.inject({ method: 'GET', url: '/api/me/home', headers: bobHeaders })
  expect(bobRes.statusCode).toBe(200)
  const bob = bobRes.json() as MeHome
  expect(bob.samples[0]!.id).toBe(UNIVERSAL_STARTER_SAMPLE_ID)
  expect(bob.samples.some((sample) => sample.id === 'code-scan')).toBe(false)
  expect(bob.samples.some((sample) => sample.id === 'ops-dev-logs')).toBe(true)
  expect(bob.samples.some((sample) => sample.id === 'ops-nacos-config')).toBe(true)

  const carolHeaders = await headersFor(app, 'carol')
  const carolRes = await app.inject({ method: 'GET', url: '/api/me/home', headers: carolHeaders })
  expect(carolRes.statusCode).toBe(200)
  const carol = carolRes.json() as MeHome
  expect(carol.samples[0]!.id).toBe(UNIVERSAL_STARTER_SAMPLE_ID)
  expect(carol.samples.some((sample) => sample.id === 'code-scan')).toBe(true)
  expect(carol.samples.length).toBeLessThanOrEqual(6)
})

test('workspace is null when tenants are not configured', async () => {
  const { app } = await setup()
  const headers = await headersFor(app, 'alice')
  const res = await app.inject({ method: 'GET', url: '/api/me/home', headers })
  expect(res.statusCode).toBe(200)
  expect((res.json() as MeHome).workspace).toBeNull()
})

test('GET /api/me/home is read-only and does not write audit events', async () => {
  const { app, db } = await setup()
  const headers = await headersFor(app, 'alice')
  const auditCount = (): number =>
    (db.prepare('select count(*) as count from audit_events').get() as { count: number }).count
  const before = auditCount()
  const res = await app.inject({ method: 'GET', url: '/api/me/home', headers })
  expect(res.statusCode).toBe(200)
  expect(auditCount()).toBe(before)
})

test('a failing tenant status degrades to null and keeps the endpoint at 200', async () => {
  const tenants = {
    statusFor: () => {
      throw new Error('runtime backend exploded with internal detail')
    },
  } as unknown as TenantService
  const { app } = await setup({ tenants })
  const headers = await headersFor(app, 'alice')
  const res = await app.inject({ method: 'GET', url: '/api/me/home', headers })
  expect(res.statusCode).toBe(200)
  expect((res.json() as MeHome).workspace).toBeNull()
  expect(res.body).not.toContain('runtime backend exploded')
})

test('catalog invariants: unique ids, non-empty prompts, valid categories and secret kinds', () => {
  const ids = new Set<string>()
  for (const sample of STARTER_SAMPLES) {
    expect(ids.has(sample.id)).toBe(false)
    ids.add(sample.id)
    expect(typeof sample.title).toBe('string')
    expect(sample.title.trim().length).toBeGreaterThan(0)
    expect(sample.prompt.trim().length).toBeGreaterThan(0)
    expect(STARTER_CATEGORY_ORDER).toContain(sample.category)
    expect(typeof sample.requires).toBe('function')
    for (const kind of sample.needsSecrets) {
      expect(isStarterSecretKind(kind)).toBe(true)
      expect(SECRET_KINDS).toContain(kind)
    }
  }
  expect(ids.has(UNIVERSAL_STARTER_SAMPLE_ID)).toBe(true)
  expect(selectStarterSamples({})).toEqual([
    {
      id: UNIVERSAL_STARTER_SAMPLE_ID,
      title: expect.any(String),
      prompt: expect.any(String),
      category: expect.any(String),
      needsSecrets: [],
    },
  ])
})

test('selection is deterministic, capped at the limit and always keeps the universal sample', () => {
  const full: StarterCapabilities = {
    skills: [
      'enterprise-lifecycle',
      'enterprise-code-scan',
      'enterprise-deploy',
      'enterprise-ticket',
      'enterprise-launch-merge',
      'tencent-docs',
      'tencent-meeting-mcp',
    ],
    mcpServers: ['enterprise-gitlab', 'enterprise-oag', 'enterprise-ops'],
    shell: true,
    webAccess: true,
  }

  const selected = selectStarterSamples(full)
  expect(selected.length).toBeLessThanOrEqual(6)
  expect(selected[0]!.id).toBe(UNIVERSAL_STARTER_SAMPLE_ID)
  expect(selectStarterSamples(full)).toEqual(selected)
  expect(selectStarterSamples({ ...full }).map((sample) => sample.id)).toEqual(
    selected.map((sample) => sample.id),
  )
  // 返回的数组是副本，修改它不会污染后续调用。
  selected[0]!.needsSecrets.push('gitlab-pat')
  expect(selectStarterSamples(full)[0]!.needsSecrets).toEqual([])

  const limited = selectStarterSamples(full, 2)
  expect(limited).toHaveLength(2)
  expect(limited[0]!.id).toBe(UNIVERSAL_STARTER_SAMPLE_ID)
  expect(selectStarterSamples(full, 1).map((sample) => sample.id)).toEqual([
    UNIVERSAL_STARTER_SAMPLE_ID,
  ])
  // 顺序稳定：类别顺序内先于后续类别。
  const ranks = limited.map((sample) => STARTER_CATEGORY_ORDER.indexOf(sample.category))
  expect([...ranks].sort((a, b) => a - b)).toEqual(ranks)
})

test('at least five seed roles each match two or more samples', () => {
  const seedRoles: Array<[string, StarterCapabilities]> = [
    [
      '产品经理',
      {
        skills: ['enterprise-lifecycle', 'tencent-docs', 'tencent-meeting-mcp'],
        mcpServers: [],
        shell: false,
        webAccess: true,
      },
    ],
    [
      '项目经理',
      {
        skills: ['enterprise-lifecycle', 'tencent-docs', 'tencent-meeting-mcp'],
        mcpServers: [],
        shell: false,
        webAccess: true,
      },
    ],
    [
      '后端开发',
      {
        skills: [
          'enterprise-code-scan',
          'enterprise-deploy',
          'enterprise-lifecycle',
          'tencent-docs',
          'tencent-meeting-mcp',
        ],
        mcpServers: ['enterprise-gitlab', 'enterprise-oag', 'enterprise-ops'],
        shell: true,
        webAccess: true,
      },
    ],
    [
      '前端开发',
      {
        skills: [
          'enterprise-code-scan',
          'enterprise-deploy',
          'enterprise-lifecycle',
          'tencent-docs',
          'tencent-meeting-mcp',
        ],
        mcpServers: ['enterprise-gitlab', 'enterprise-oag', 'enterprise-ops'],
        shell: true,
        webAccess: true,
      },
    ],
    [
      '测试经理',
      {
        skills: ['enterprise-code-scan', 'enterprise-lifecycle', 'tencent-docs', 'tencent-meeting-mcp'],
        mcpServers: ['enterprise-gitlab', 'enterprise-oag', 'enterprise-ops'],
        shell: true,
        webAccess: true,
      },
    ],
    [
      '运维工程师',
      {
        skills: [
          'enterprise-deploy',
          'enterprise-launch-merge',
          'enterprise-ticket',
          'tencent-docs',
          'tencent-meeting-mcp',
        ],
        mcpServers: ['enterprise-gitlab', 'enterprise-oag', 'enterprise-ops'],
        shell: true,
        webAccess: true,
      },
    ],
  ]

  let matched = 0
  for (const [name, capabilities] of seedRoles) {
    const samples = selectStarterSamples(capabilities)
    expect(samples.length, name).toBeGreaterThanOrEqual(2)
    expect(samples.length, name).toBeLessThanOrEqual(6)
    expect(samples[0]!.id, name).toBe(UNIVERSAL_STARTER_SAMPLE_ID)
    matched += 1
  }
  expect(matched).toBeGreaterThanOrEqual(5)
})
