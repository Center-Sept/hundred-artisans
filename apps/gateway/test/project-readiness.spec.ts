/**
 * 能力就绪概览 + 显式容器供给检查（U3）的服务层与 HTTP 契约测试。
 *
 * 覆盖：
 * - 概览只读数据库、不访问 Docker；角色聚合、unsupported MCP、集成覆盖；
 * - 显式检查四态 supplied / stale / not_running / unknown 及固定原因码；
 * - 响应不泄露 containerId / IP / 标签原值，且只调用 inspectForUser；
 * - 30s 缓存、成员变更失效、100 人上限与 4 并发；
 * - 路由授权：member 只读、owner/admin 可检查、非成员 404、缺 CSRF 403。
 */

import { expect, test } from 'vitest'
import type { Database } from 'better-sqlite3'
import {
  INTEGRATION_KEYS,
  type CapabilityTemplate,
  type ProjectSupplyCheck,
  type SupplyMemberState,
} from '@hundred-artisans/shared'
import { hashPassword } from '../src/auth/password'
import { SessionStore } from '../src/auth/sessions'
import { migrate, openDb } from '../src/db'
import { buildApp } from '../src/http/app'
import { ProjectStore } from '../src/projects/store'
import { ReadinessService } from '../src/projects/readiness'
import { capabilitiesFingerprint, skillsFingerprint } from '../src/runtime/docker-runtime'
import { buildRolePatch } from '../src/runtime/role-patch'
import { resolveSkillsForUser } from '../src/runtime/role-skills'
import type { TenantHandle } from '../src/runtime/types'
import type { TenantService } from '../src/runtime/tenant-service'

const T0 = '2026-12-05T00:00:00.000Z'
const PASSWORD = 'Readiness-Pass-1'
const ROLE_NAME = '开发'

function createClock(start: string = T0) {
  let ms = Date.parse(start)
  return {
    now: (): Date => new Date(ms),
    advance: (deltaMs: number): void => {
      ms += deltaMs
    },
  }
}

interface RoleFixture {
  id: number
  name: string
  kind?: 'admin' | 'category' | 'subrole'
  parentId?: number | null
  capabilities?: CapabilityTemplate
}

interface UserFixture {
  id: number
  username: string
  roleId: number
  status?: 'active' | 'disabled'
}

function createDb(): Database {
  const db = openDb(':memory:')
  migrate(db)
  return db
}

function insertRoles(db: Database, roles: RoleFixture[]): void {
  const insertRole = db.prepare(
    'insert into roles(id, parent_id, name, kind) values (?, ?, ?, ?)',
  )
  const insertCaps = db.prepare(
    'insert into role_capabilities(role_id, capabilities_json) values (?, ?)',
  )
  for (const role of roles) {
    insertRole.run(role.id, role.parentId ?? null, role.name, role.kind ?? 'category')
    if (role.capabilities !== undefined) {
      insertCaps.run(role.id, JSON.stringify(role.capabilities))
    }
  }
}

function insertUsers(db: Database, users: UserFixture[]): void {
  const insert = db.prepare(
    `insert into users(id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (?, ?, ?, ?, 'x', ?, ?, 0)`,
  )
  for (const user of users) {
    insert.run(user.id, user.username, user.username, user.roleId, user.status ?? 'active', T0)
  }
}

function insertProject(db: Database, name: string): number {
  const result = db
    .prepare(
      `insert into projects(name, description, is_system, created_by, created_at, updated_at)
       values (?, '', 0, null, ?, ?)`,
    )
    .run(name, T0, T0)
  return Number(result.lastInsertRowid)
}

function addMembers(
  db: Database,
  projectId: number,
  members: Array<{ userId: number; role?: 'owner' | 'member' }>,
): void {
  const insert = db.prepare(
    'insert into project_members(project_id, user_id, role, created_at) values (?, ?, ?, ?)',
  )
  for (const member of members) {
    insert.run(projectId, member.userId, member.role ?? 'member', T0)
  }
}

interface Fingerprints {
  skills: string
  capabilities: string
}

/** 与容器创建路径一致地计算期望标签：skill 列表 + 角色 patch 指纹。 */
function fingerprintsFor(db: Database, userId: number): Fingerprints {
  const resolution = resolveSkillsForUser(db, userId)
  expect(resolution.ok).toBe(true)
  const patch =
    resolution.capabilities !== undefined && resolution.roleId !== undefined
      ? buildRolePatch({
          capabilities: resolution.capabilities,
          roleId: resolution.roleId,
          ...(resolution.roleName === undefined ? {} : { roleName: resolution.roleName }),
        })
      : null
  return {
    skills: skillsFingerprint(resolution.skills),
    capabilities: capabilitiesFingerprint(patch ?? undefined),
  }
}

/** 假句柄故意带容器身份字段，用来证明供给检查响应不会转发它们。 */
function handleFor(
  user: { id: number; username: string },
  fingerprints: Fingerprints,
  overrides: Partial<TenantHandle> = {},
): TenantHandle {
  return {
    containerId: 'cid-hidden-1',
    containerName: `container-hidden-${user.username}`,
    networkName: `hundred-artisans-u${user.id}`,
    ipAddress: '10.99.99.99',
    state: 'running',
    skills: fingerprints.skills,
    capabilities: fingerprints.capabilities,
    context: '',
    imageCurrent: true,
    ...overrides,
  }
}

/**
 * 只提供 inspectForUser 的假租户服务：若被测代码试图 ensure/restart/stop，
 * 会直接因方法不存在而失败；调用次数与并发峰值都用于断言。
 */
class FakeTenants {
  readonly calls: Array<{ id: number; username: string }> = []
  maxActive = 0
  private active = 0
  private readonly responder: (
    user: { id: number; username: string },
  ) => Promise<TenantHandle | null>

  constructor(
    responder?: (user: { id: number; username: string }) => Promise<TenantHandle | null>,
  ) {
    this.responder =
      responder ??
      (async () => {
        throw new Error('inspectForUser must not be called')
      })
  }

  async inspectForUser(user: { id: number; username: string }): Promise<TenantHandle | null> {
    this.calls.push({ id: user.id, username: user.username })
    this.active += 1
    this.maxActive = Math.max(this.maxActive, this.active)
    try {
      return await this.responder(user)
    } finally {
      this.active -= 1
    }
  }
}

function memberById(check: ProjectSupplyCheck, userId: number): SupplyMemberState {
  const member = check.members.find((entry) => entry.userId === userId)
  expect(member, `member ${userId} missing from supply check`).toBeDefined()
  return member!
}

// ---------------------------------------------------------------------------
// 概览：只读数据库，不访问 Docker
// ---------------------------------------------------------------------------

test('overview aggregates roles by role and never inspects containers', () => {
  const db = createDb()
  insertRoles(db, [
    {
      id: 1,
      name: '管理员',
      kind: 'admin',
      capabilities: { skills: ['admin-kit'], mcpServers: ['enterprise-gitlab'] },
    },
    {
      id: 2,
      name: ROLE_NAME,
      capabilities: {
        skills: ['beta', 'alpha'],
        tools: ['bash', 'read'],
        mcpServers: ['enterprise-gitlab', 'enterprise-mail'],
        sandboxMode: 'read-only',
        shell: true,
        webAccess: true,
        subagents: true,
      },
    },
    { id: 3, name: '测试', capabilities: { mcpServers: ['tencent-meeting-mcp'] } },
  ])
  insertUsers(db, [
    { id: 1, username: 'root', roleId: 1 },
    { id: 2, username: 'dev1', roleId: 2 },
    { id: 3, username: 'dev2', roleId: 2 },
    { id: 4, username: 'qa', roleId: 3 },
  ])
  const projectId = insertProject(db, '能力概览')
  addMembers(db, projectId, [
    { userId: 1, role: 'owner' },
    { userId: 2 },
    { userId: 3 },
    { userId: 4 },
  ])

  const tenants = new FakeTenants()
  const service = new ReadinessService({
    db,
    store: new ProjectStore(db),
    tenants,
    now: createClock().now,
  })
  const overview = service.overview(projectId)

  expect(tenants.calls).toHaveLength(0)
  expect(overview).toMatchObject({
    projectId,
    generatedAt: T0,
    memberCount: 4,
    activeMemberCount: 4,
    tenantsAvailable: true,
  })

  expect(overview.roles).toHaveLength(3)
  const dev = overview.roles.find((role) => role.roleId === 2)!
  expect(dev).toMatchObject({
    roleName: ROLE_NAME,
    memberCount: 2,
    mcpServers: ['enterprise-gitlab', 'enterprise-mail'],
    unsupportedMcpServers: ['enterprise-mail'],
    skills: ['alpha', 'beta'],
    tools: ['bash', 'read'],
    sandboxMode: 'read-only',
    approvalPolicy: null,
    shell: true,
    webAccess: true,
    subagents: true,
  })
  expect(dev.supplyCounts).toEqual({ supplied: 0, stale: 0, not_running: 0, unknown: 0 })

  const qa = overview.roles.find((role) => role.roleId === 3)!
  expect(qa).toMatchObject({
    memberCount: 1,
    mcpServers: ['tencent-meeting-mcp'],
    unsupportedMcpServers: ['tencent-meeting-mcp'],
  })

  expect(overview.totals.mcpServers).toEqual(['enterprise-gitlab', 'enterprise-mail', 'tencent-meeting-mcp'])
  expect(overview.totals.unsupportedMcpServers).toEqual(['enterprise-mail', 'tencent-meeting-mcp'])
  expect(overview.totals.skills).toEqual(['admin-kit', 'alpha', 'beta'])
  expect(overview.totals.tools).toEqual(['bash', 'read'])
  expect(overview.totals.supply).toEqual({ supplied: 0, stale: 0, not_running: 0, unknown: 0 })

  expect(overview.integrationCoverage.map((entry) => entry.key)).toEqual([...INTEGRATION_KEYS])
  expect(overview.integrationCoverage.find((entry) => entry.key === 'gitlab')).toEqual({
    key: 'gitlab',
    requestedByMembers: 3,
    state: 'requested',
  })
  expect(overview.integrationCoverage.find((entry) => entry.key === 'tencent-meeting')).toEqual({
    key: 'tencent-meeting',
    requestedByMembers: 1,
    state: 'requested_unsupported',
  })
  expect(overview.integrationCoverage.find((entry) => entry.key === 'oag')).toEqual({
    key: 'oag',
    requestedByMembers: 0,
    state: 'not_requested',
  })
})

// ---------------------------------------------------------------------------
// 显式检查四态
// ---------------------------------------------------------------------------

test('explicit check maps label fingerprints to supplied/stale and missing or stopped containers to not_running', async () => {
  const db = createDb()
  insertRoles(db, [
    {
      id: 1,
      name: ROLE_NAME,
      capabilities: { skills: ['alpha'], sandboxMode: 'read-only', mcpServers: ['enterprise-gitlab'] },
    },
  ])
  insertUsers(
    db,
    [1, 2, 3, 4, 5].map((id) => ({ id, username: `u${id}`, roleId: 1 })),
  )
  const projectId = insertProject(db, '供给四态')
  addMembers(db, projectId, [
    { userId: 1 },
    { userId: 2 },
    { userId: 3 },
    { userId: 4 },
    { userId: 5 },
  ])

  const expected = fingerprintsFor(db, 1)
  expect(expected.capabilities).toMatch(/^[0-9a-f]{16}$/)
  const tenants = new FakeTenants(async (user) => {
    if (user.id === 1) return handleFor(user, expected)
    if (user.id === 2) return handleFor(user, { ...expected, skills: 'stale-skills' })
    if (user.id === 3) return handleFor(user, { ...expected, capabilities: 'stale-fingerprint' })
    if (user.id === 4) return null
    return handleFor(user, expected, { state: 'stopped' })
  })
  const service = new ReadinessService({
    db,
    store: new ProjectStore(db),
    tenants,
    now: createClock().now,
  })

  const check = await service.checkSupplies(projectId)

  expect(check.truncated).toBe(false)
  expect(check.totals).toEqual({ supplied: 1, stale: 2, not_running: 2, unknown: 0 })
  expect(memberById(check, 1)).toMatchObject({
    supply: 'supplied',
    status: 'active',
    roleId: 1,
    roleName: ROLE_NAME,
  })
  expect(memberById(check, 2)).toMatchObject({ supply: 'stale' })
  expect(memberById(check, 3)).toMatchObject({ supply: 'stale' })
  expect(memberById(check, 4)).toMatchObject({ supply: 'not_running' })
  expect(memberById(check, 5)).toMatchObject({ supply: 'not_running' })
  for (const member of check.members) expect('reason' in member).toBe(false)
  expect(tenants.calls.map((call) => call.username)).toEqual(['u1', 'u2', 'u3', 'u4', 'u5'])

  // 只返回最小身份字段；容器 id / IP / 标签原值不能出现在响应里。
  for (const member of check.members) {
    expect(Object.keys(member).sort()).toEqual([
      'displayName',
      'roleId',
      'roleName',
      'status',
      'supply',
      'userId',
      'username',
    ])
  }
  const serialized = JSON.stringify(check)
  for (const forbidden of [
    'cid-hidden-1',
    'container-hidden-',
    '10.99.99.99',
    'containerId',
    'ipAddress',
    'containerName',
    'networkName',
  ]) {
    expect(serialized).not.toContain(forbidden)
  }
})

// ---------------------------------------------------------------------------
// unknown 固定原因码
// ---------------------------------------------------------------------------

test('without a tenant service every checked member is unknown/tenants_unavailable', async () => {
  const db = createDb()
  insertRoles(db, [{ id: 1, name: ROLE_NAME }])
  insertUsers(db, [
    { id: 1, username: 'alice', roleId: 1 },
    { id: 2, username: 'bob', roleId: 1 },
  ])
  const projectId = insertProject(db, '无租户服务')
  addMembers(db, projectId, [{ userId: 1 }, { userId: 2 }])

  const service = new ReadinessService({ db, store: new ProjectStore(db), now: createClock().now })
  const check = await service.checkSupplies(projectId)

  expect(check.totals).toEqual({ supplied: 0, stale: 0, not_running: 0, unknown: 2 })
  for (const member of check.members) {
    expect(member).toMatchObject({ supply: 'unknown', reason: 'tenants_unavailable' })
  }
  expect(service.overview(projectId).tenantsAvailable).toBe(false)
})

test('an inspect failure becomes unknown/inspect_failed without leaking the error text', async () => {
  const db = createDb()
  insertRoles(db, [{ id: 1, name: ROLE_NAME }])
  insertUsers(db, [
    { id: 1, username: 'alice', roleId: 1 },
    { id: 2, username: 'bob', roleId: 1 },
  ])
  const projectId = insertProject(db, '检查失败')
  addMembers(db, projectId, [{ userId: 1 }, { userId: 2 }])

  const tenants = new FakeTenants(async (user) => {
    if (user.id === 1) throw new Error('docker proxy 10.1.2.3 unavailable')
    return handleFor(user, { skills: '', capabilities: '' })
  })
  const service = new ReadinessService({
    db,
    store: new ProjectStore(db),
    tenants,
    now: createClock().now,
  })
  const check = await service.checkSupplies(projectId)

  expect(memberById(check, 1)).toMatchObject({ supply: 'unknown', reason: 'inspect_failed' })
  expect(memberById(check, 2)).toMatchObject({ supply: 'supplied' })
  expect(check.totals).toEqual({ supplied: 1, stale: 0, not_running: 0, unknown: 1 })
  const serialized = JSON.stringify(check)
  expect(serialized).not.toContain('docker proxy')
  expect(serialized).not.toContain('10.1.2.3')
})

test('a corrupt role tree becomes unknown/role_resolve_error before any Docker inspection', async () => {
  const db = createDb()
  db.prepare("insert into roles(id, parent_id, name, kind) values (1, null, '甲', 'category')").run()
  db.prepare("insert into roles(id, parent_id, name, kind) values (2, 1, '乙', 'subrole')").run()
  db.prepare('update roles set parent_id = 2 where id = 1').run()
  insertUsers(db, [{ id: 1, username: 'broken', roleId: 2 }])
  const projectId = insertProject(db, '角色解析失败')
  addMembers(db, projectId, [{ userId: 1 }])

  const tenants = new FakeTenants()
  const service = new ReadinessService({
    db,
    store: new ProjectStore(db),
    tenants,
    now: createClock().now,
  })
  const check = await service.checkSupplies(projectId)

  expect(memberById(check, 1)).toMatchObject({ supply: 'unknown', reason: 'role_resolve_error' })
  expect(tenants.calls).toHaveLength(0)
})

// ---------------------------------------------------------------------------
// 缓存、失效、上限与并发
// ---------------------------------------------------------------------------

test('supply checks are cached for 30s, expire afterwards and can be invalidated', async () => {
  const db = createDb()
  insertRoles(db, [{ id: 1, name: ROLE_NAME }])
  insertUsers(db, [
    { id: 1, username: 'alice', roleId: 1 },
    { id: 2, username: 'bob', roleId: 1 },
  ])
  const projectId = insertProject(db, '缓存')
  addMembers(db, projectId, [{ userId: 1 }, { userId: 2 }])

  const clock = createClock()
  const tenants = new FakeTenants(async (user) =>
    handleFor(user, { skills: '', capabilities: '' }),
  )
  const service = new ReadinessService({
    db,
    store: new ProjectStore(db),
    tenants,
    now: clock.now,
  })

  const first = await service.checkSupplies(projectId)
  expect(first.checkedAt).toBe(T0)
  expect(tenants.calls).toHaveLength(2)

  clock.advance(29_999)
  expect(await service.checkSupplies(projectId)).toBe(first)
  expect(tenants.calls).toHaveLength(2)

  // 恰好 30 秒仍在窗口内；超过后才重新检查。
  clock.advance(1)
  expect(await service.checkSupplies(projectId)).toBe(first)
  expect(tenants.calls).toHaveLength(2)

  clock.advance(1)
  const second = await service.checkSupplies(projectId)
  expect(second).not.toBe(first)
  expect(second.checkedAt).toBe(clock.now().toISOString())
  expect(tenants.calls).toHaveLength(4)

  // 概览复用缓存的检查结果计算供给计数。
  const overview = service.overview(projectId)
  expect(overview.totals.supply).toEqual({ supplied: 2, stale: 0, not_running: 0, unknown: 0 })
  expect(overview.roles[0]!.supplyCounts).toEqual({
    supplied: 2,
    stale: 0,
    not_running: 0,
    unknown: 0,
  })

  service.invalidate(projectId)
  await service.checkSupplies(projectId)
  expect(tenants.calls).toHaveLength(6)
})

test('explicit checks cap at 100 active members, skip disabled members and run at most 4 in parallel', async () => {
  const db = createDb()
  insertRoles(db, [{ id: 1, name: ROLE_NAME }])
  const users: UserFixture[] = []
  for (let id = 1; id <= 105; id += 1) {
    users.push({ id, username: `member-${String(id).padStart(3, '0')}`, roleId: 1 })
  }
  users.push({ id: 106, username: 'zz-disabled-1', roleId: 1, status: 'disabled' })
  users.push({ id: 107, username: 'zz-disabled-2', roleId: 1, status: 'disabled' })
  insertUsers(db, users)
  const projectId = insertProject(db, '供给上限')
  addMembers(
    db,
    projectId,
    users.map((user) => ({ userId: user.id })),
  )

  const tenants = new FakeTenants(async (user) => {
    await new Promise((resolve) => setTimeout(resolve, 1))
    return handleFor(user, { skills: '', capabilities: '' })
  })
  const service = new ReadinessService({
    db,
    store: new ProjectStore(db),
    tenants,
    now: createClock().now,
  })
  const check = await service.checkSupplies(projectId)

  expect(check.truncated).toBe(true)
  expect(check.members).toHaveLength(100)
  expect(check.totals.supplied).toBe(100)
  expect(tenants.calls).toHaveLength(100)
  expect(tenants.calls.some((call) => call.username.startsWith('zz-disabled'))).toBe(false)
  expect(tenants.maxActive).toBeLessThanOrEqual(4)
  expect(tenants.maxActive).toBe(4)

  const overview = service.overview(projectId)
  expect(overview.memberCount).toBe(107)
  expect(overview.activeMemberCount).toBe(105)
})

test('exactly 100 active members are checked without truncation', async () => {
  const db = createDb()
  insertRoles(db, [{ id: 1, name: ROLE_NAME }])
  const users: UserFixture[] = []
  for (let id = 1; id <= 100; id += 1) {
    users.push({ id, username: `m-${String(id).padStart(3, '0')}`, roleId: 1 })
  }
  insertUsers(db, users)
  const projectId = insertProject(db, '边界一百')
  addMembers(
    db,
    projectId,
    users.map((user) => ({ userId: user.id })),
  )

  const tenants = new FakeTenants(async (user) =>
    handleFor(user, { skills: '', capabilities: '' }),
  )
  const service = new ReadinessService({
    db,
    store: new ProjectStore(db),
    tenants,
    now: createClock().now,
  })
  const check = await service.checkSupplies(projectId)

  expect(check.truncated).toBe(false)
  expect(check.members).toHaveLength(100)
  expect(tenants.calls).toHaveLength(100)
})

// ---------------------------------------------------------------------------
// HTTP：授权、CSRF、缓存失效与响应最小化
// ---------------------------------------------------------------------------

/** 路由测试用的固定角色能力；enterprise-mail 用来覆盖 unsupportedMcpServers。 */
const ROLE2_CAPABILITIES: CapabilityTemplate = {
  skills: ['alpha'],
  sandboxMode: 'read-only',
  mcpServers: ['enterprise-gitlab', 'enterprise-mail'],
}

const ROLE2_FINGERPRINTS: Fingerprints = {
  skills: skillsFingerprint(['alpha']),
  capabilities: capabilitiesFingerprint(
    buildRolePatch({
      capabilities: ROLE2_CAPABILITIES,
      roleId: 2,
      roleName: ROLE_NAME,
    }) ?? undefined,
  ),
}

type TestApp = ReturnType<typeof buildApp>

/**
 * 项目成员：alice=owner，bob=member，carol=disabled member；
 * root=全局管理员但不是项目成员；dave=非成员；erin=待加入的活跃用户。
 */
async function setupRouteApp() {
  const db = createDb()
  db.prepare(
    "insert into roles(id, parent_id, name, kind) values (1, null, '管理员', 'admin'), (2, null, '开发', 'category')",
  ).run()
  db.prepare('insert into role_capabilities(role_id, capabilities_json) values (2, ?)').run(
    JSON.stringify(ROLE2_CAPABILITIES),
  )
  const passwordHash = await hashPassword(PASSWORD)
  const insertUser = db.prepare(
    `insert into users(id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (?, ?, ?, ?, ?, ?, ?, 0)`,
  )
  insertUser.run(1, 'root', 'Root', 1, passwordHash, 'active', T0)
  insertUser.run(2, 'alice', 'Alice', 2, passwordHash, 'active', T0)
  insertUser.run(3, 'bob', 'Bob', 2, passwordHash, 'active', T0)
  insertUser.run(4, 'carol', 'Carol', 2, passwordHash, 'disabled', T0)
  insertUser.run(5, 'dave', 'Dave', 2, passwordHash, 'active', T0)
  insertUser.run(6, 'erin', 'Erin', 2, passwordHash, 'active', T0)

  const projectId = insertProject(db, 'Alpha')
  addMembers(db, projectId, [
    { userId: 2, role: 'owner' },
    { userId: 3 },
    { userId: 4 },
  ])

  const tenants = new FakeTenants(async (user) => handleFor(user, ROLE2_FINGERPRINTS))
  const app = buildApp({
    db,
    sessions: new SessionStore(db),
    tenants: tenants as unknown as TenantService,
  })
  return { db, app, tenants, projectId }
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

async function login(app: TestApp, username: string): Promise<string[]> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username, password: PASSWORD },
  })
  expect(res.statusCode).toBe(200)
  return rawCookies(res.headers['set-cookie'])
}

async function authHeaders(
  app: TestApp,
  username: string,
): Promise<{ cookie: string; 'x-csrf-token': string }> {
  const cookies = await login(app, username)
  return {
    cookie: cookieHeader(cookies),
    'x-csrf-token': cookieValue(cookies, 'ha_csrf')!,
  }
}

/** 供给检查响应里绝不允许出现的容器身份字段/值。 */
const FORBIDDEN_RESPONSE_KEYS = [
  'cid-hidden-1',
  'container-hidden-',
  '10.99.99.99',
  'containerId',
  'ipAddress',
  'containerName',
  'networkName',
]

test('GET capability-readiness is member-readable, aggregates roles and never inspects containers', async () => {
  const { app, tenants, projectId } = await setupRouteApp()
  const headers = await authHeaders(app, 'bob')

  const res = await app.inject({
    method: 'GET',
    url: `/api/projects/${projectId}/capability-readiness`,
    headers,
  })
  expect(res.statusCode).toBe(200)

  const readiness = res.json().readiness
  expect(readiness).toMatchObject({
    projectId,
    memberCount: 3,
    activeMemberCount: 2,
    tenantsAvailable: true,
  })
  expect(readiness.roles).toHaveLength(1)
  expect(readiness.roles[0]).toMatchObject({
    roleId: 2,
    roleName: ROLE_NAME,
    memberCount: 3,
    mcpServers: ['enterprise-gitlab', 'enterprise-mail'],
    unsupportedMcpServers: ['enterprise-mail'],
    skills: ['alpha'],
    tools: [],
    sandboxMode: 'read-only',
  })
  expect(readiness.totals.unsupportedMcpServers).toEqual(['enterprise-mail'])
  expect(readiness.integrationCoverage.map((entry: { key: string }) => entry.key)).toEqual([
    ...INTEGRATION_KEYS,
  ])
  expect(
    readiness.integrationCoverage.find((entry: { key: string }) => entry.key === 'gitlab'),
  ).toMatchObject({ requestedByMembers: 3, state: 'requested' })
  expect(
    readiness.integrationCoverage.find((entry: { key: string }) => entry.key === 'oag'),
  ).toMatchObject({ requestedByMembers: 0, state: 'not_requested' })
  expect(readiness.totals.supply).toEqual({ supplied: 0, stale: 0, not_running: 0, unknown: 0 })
  expect(tenants.calls).toHaveLength(0)

  const serialized = JSON.stringify(res.json())
  for (const forbidden of FORBIDDEN_RESPONSE_KEYS) {
    expect(serialized).not.toContain(forbidden)
  }
})

test('a project member cannot trigger the explicit supply check', async () => {
  const { app, tenants, projectId } = await setupRouteApp()
  const headers = await authHeaders(app, 'bob')

  const res = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/capability-readiness/check`,
    headers,
  })
  expect(res.statusCode).toBe(403)
  expect(res.json()).toEqual({ error: 'forbidden' })
  expect(tenants.calls).toHaveLength(0)
})

test('a project owner can run the explicit check and gets only minimal supply fields', async () => {
  const { app, tenants, projectId } = await setupRouteApp()
  const headers = await authHeaders(app, 'alice')

  const res = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/capability-readiness/check`,
    headers,
  })
  expect(res.statusCode).toBe(200)

  const check = res.json().check
  expect(check.truncated).toBe(false)
  expect(check.members.map((member: { username: string }) => member.username)).toEqual([
    'alice',
    'bob',
  ])
  expect(check.totals).toEqual({ supplied: 2, stale: 0, not_running: 0, unknown: 0 })
  expect(tenants.calls.map((call) => call.username).sort()).toEqual(['alice', 'bob'])

  for (const member of check.members) {
    expect(Object.keys(member).sort()).toEqual([
      'displayName',
      'roleId',
      'roleName',
      'status',
      'supply',
      'userId',
      'username',
    ])
  }
  const serialized = JSON.stringify(check)
  for (const forbidden of FORBIDDEN_RESPONSE_KEYS) {
    expect(serialized).not.toContain(forbidden)
  }
})

test('a global admin who is not a project member can run the explicit check', async () => {
  const { app, projectId } = await setupRouteApp()
  const headers = await authHeaders(app, 'root')

  const res = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/capability-readiness/check`,
    headers,
  })
  expect(res.statusCode).toBe(200)
  // root 不在项目成员里；检查只覆盖 alice/bob 两个 active 成员。
  expect(res.json().check.members).toHaveLength(2)
})

test('non-members get 404 for both endpoints and cannot learn the project exists', async () => {
  const { app, tenants, projectId } = await setupRouteApp()
  const headers = await authHeaders(app, 'dave')

  const get = await app.inject({
    method: 'GET',
    url: `/api/projects/${projectId}/capability-readiness`,
    headers,
  })
  expect(get.statusCode).toBe(404)
  expect(get.json()).toEqual({ error: 'not_found' })

  const post = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/capability-readiness/check`,
    headers,
  })
  expect(post.statusCode).toBe(404)
  expect(post.json()).toEqual({ error: 'not_found' })
  expect(tenants.calls).toHaveLength(0)
})

test('the explicit check requires the CSRF double-submit token', async () => {
  const { app, tenants, projectId } = await setupRouteApp()
  const cookies = await login(app, 'alice')

  const res = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/capability-readiness/check`,
    headers: { cookie: cookieHeader(cookies), },
  })
  expect(res.statusCode).toBe(403)
  expect(res.json()).toEqual({ error: 'csrf' })
  expect(tenants.calls).toHaveLength(0)
})

test('repeated checks reuse the 30s cache until a member change invalidates it', async () => {
  const { app, tenants, projectId } = await setupRouteApp()
  const headers = await authHeaders(app, 'alice')
  const url = `/api/projects/${projectId}/capability-readiness/check`

  const first = await app.inject({ method: 'POST', url, headers })
  expect(first.statusCode).toBe(200)
  expect(tenants.calls).toHaveLength(2)

  const second = await app.inject({ method: 'POST', url, headers })
  expect(second.statusCode).toBe(200)
  expect(second.json()).toEqual(first.json())
  expect(tenants.calls).toHaveLength(2)

  // 成员变更走真实的成员路由（带 CSRF），应让供给缓存失效。
  const add = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/members`,
    headers,
    payload: { userId: 6, role: 'member' },
  })
  expect(add.statusCode).toBe(201)

  const third = await app.inject({ method: 'POST', url, headers })
  expect(third.statusCode).toBe(200)
  const check = third.json().check
  expect(check.members.map((member: { username: string }) => member.username)).toEqual([
    'alice',
    'bob',
    'erin',
  ])
  expect(check.totals).toEqual({ supplied: 3, stale: 0, not_running: 0, unknown: 0 })
  expect(tenants.calls).toHaveLength(5)

  // 概览复用最近的检查结果：4 名成员（含 disabled 的 carol），3 名 active。
  const overview = await app.inject({
    method: 'GET',
    url: `/api/projects/${projectId}/capability-readiness`,
    headers,
  })
  expect(overview.statusCode).toBe(200)
  const readiness = overview.json().readiness
  expect(readiness.memberCount).toBe(4)
  expect(readiness.activeMemberCount).toBe(3)
  expect(readiness.roles[0].memberCount).toBe(4)
  expect(readiness.roles[0].supplyCounts).toEqual({
    supplied: 3,
    stale: 0,
    not_running: 0,
    unknown: 0,
  })
  expect(readiness.totals.supply).toEqual({ supplied: 3, stale: 0, not_running: 0, unknown: 0 })
})
