import { expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { migrate, openDb } from '../src/db'
import { AuditLog } from '../src/audit'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'

// 仅供测试的固定口令（非真实凭据），与既有测试保持同一写法。
const PASSWORD = ['Org', 'Pass', '123'].join('')

type Db = ReturnType<typeof openDb>
type App = ReturnType<typeof buildApp>

async function setup(): Promise<{ db: Db; app: App }> {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id, parent_id, name, kind) values (1, null, '管理员', 'admin'), (2, null, '开发', 'category')",
  ).run()
  const hash = await hashPassword(PASSWORD)
  const insertUser = db.prepare(
    `insert into users (id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z', 0)`,
  )
  insertUser.run(1, 'root', 'Root', 1, hash, 'active')
  insertUser.run(2, 'alice', 'Alice', 2, hash, 'active')
  insertUser.run(3, 'bob', 'Bob', 2, hash, 'active')
  insertUser.run(4, 'carol', 'Carol', 2, hash, 'active')
  insertUser.run(5, 'dave', 'Dave', 2, hash, 'disabled')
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

async function headersFor(
  app: App,
  username: string,
): Promise<{ cookie: string; 'x-csrf-token': string }> {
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

async function createUnit(
  app: App,
  headers: Record<string, string>,
  payload: { name: string; kind?: string; parentId?: number | null },
): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/org/units',
    headers,
    payload,
  })
  expect(res.statusCode).toBe(201)
  return res.json().unit.id as number
}

test('org API: global admin builds the tree; managers read and manage members, members cannot escalate', async () => {
  const { app } = await setup()
  const admin = await headersFor(app, 'root')
  const alice = await headersFor(app, 'alice')
  const bob = await headersFor(app, 'bob')

  const group = await createUnit(app, admin, { name: '企业', kind: 'group' })
  const dept = await createUnit(app, admin, { name: '研发中心', kind: 'company', parentId: group })
  const platform = await createUnit(app, admin, {
    name: '平台组',
    kind: 'department',
    parentId: dept,
  })

  // 非管理员不能建单元，也不能读未加入单元的成员名单。
  const deniedCreate = await app.inject({
    method: 'POST',
    url: '/api/org/units',
    headers: alice,
    payload: { name: '不该存在', kind: 'department' },
  })
  expect(deniedCreate.statusCode).toBe(403)

  const tree = await app.inject({ method: 'GET', url: '/api/org/tree', headers: alice })
  expect(tree.statusCode).toBe(200)
  expect(tree.json().tree).toHaveLength(1)
  expect(tree.json().tree[0].children[0].name).toBe('研发中心')

  const deniedDetail = await app.inject({
    method: 'GET',
    url: `/api/org/units/${platform}`,
    headers: alice,
  })
  expect(deniedDetail.statusCode).toBe(403)

  // 管理员把 alice 设为研发中心负责人（主岗）。
  const assignAlice = await app.inject({
    method: 'POST',
    url: `/api/org/units/${dept}/members`,
    headers: admin,
    payload: { userId: 2, role: 'manager', isPrimary: true, title: '研发负责人' },
  })
  expect(assignAlice.statusCode).toBe(201)
  expect(assignAlice.json().membership.role).toBe('manager')
  expect(assignAlice.json().membership.isPrimary).toBe(true)
  const aliceMembershipId = assignAlice.json().membership.id as number

  // alice 作为祖先单元负责人，可以读平台组详情并管理普通成员。
  const detail = await app.inject({
    method: 'GET',
    url: `/api/org/units/${platform}`,
    headers: alice,
  })
  expect(detail.statusCode).toBe(200)
  expect(detail.json().unit.canManageMembers).toBe(true)
  expect(detail.json().unit.canManageUnit).toBe(false)

  const addBob = await app.inject({
    method: 'POST',
    url: `/api/org/units/${platform}/members`,
    headers: alice,
    payload: { userId: 3, title: '平台工程师' },
  })
  expect(addBob.statusCode).toBe(201)
  expect(addBob.json().membership.isPrimary).toBe(true)
  const bobMembershipId = addBob.json().membership.id as number

  // 负责人不能授予 manager，也不能改 manager 的任职或改单元本身。
  const grantManager = await app.inject({
    method: 'POST',
    url: `/api/org/units/${platform}/members`,
    headers: alice,
    payload: { userId: 4, role: 'manager' },
  })
  expect(grantManager.statusCode).toBe(403)
  const editOwnManager = await app.inject({
    method: 'PATCH',
    url: `/api/org/memberships/${aliceMembershipId}`,
    headers: alice,
    payload: { title: '自封' },
  })
  expect(editOwnManager.statusCode).toBe(403)
  const rename = await app.inject({
    method: 'PATCH',
    url: `/api/org/units/${platform}`,
    headers: alice,
    payload: { name: '改名' },
  })
  expect(rename.statusCode).toBe(403)

  // 普通成员职务可以改，结束任职保留历史。
  const editBob = await app.inject({
    method: 'PATCH',
    url: `/api/org/memberships/${bobMembershipId}`,
    headers: alice,
    payload: { title: '平台组负责人（代理）' },
  })
  expect(editBob.statusCode).toBe(200)
  expect(editBob.json().membership.title).toBe('平台组负责人（代理）')

  // 双提交 CSRF 缺失时拒绝写操作。
  const noCsrf = await app.inject({
    method: 'POST',
    url: `/api/org/units/${platform}/members`,
    headers: { cookie: alice.cookie },
    payload: { userId: 4 },
  })
  expect(noCsrf.statusCode).toBe(403)

  // 候选人搜索只返回最小字段，且不含已任职的人。
  const candidates = await app.inject({
    method: 'GET',
    url: `/api/org/units/${platform}/member-candidates?q=car`,
    headers: alice,
  })
  expect(candidates.statusCode).toBe(200)
  expect(candidates.json().candidates.map((row: { username: string }) => row.username)).toEqual([
    'carol',
  ])
  const bobCandidate = await app.inject({
    method: 'GET',
    url: `/api/org/units/${platform}/member-candidates?q=bob`,
    headers: alice,
  })
  expect(bobCandidate.json().candidates).toEqual([])

  // 我的岗位：alice 主岗在研发中心，bob 主岗在平台组。
  const myAlice = await app.inject({ method: 'GET', url: '/api/me/org', headers: alice })
  expect(myAlice.json().memberships).toHaveLength(1)
  expect(myAlice.json().memberships[0]).toMatchObject({
    orgUnitName: '研发中心',
    role: 'manager',
    isPrimary: true,
    unitPath: ['企业', '研发中心'],
  })
  const myBob = await app.inject({ method: 'GET', url: '/api/me/org', headers: bob })
  expect(myBob.json().memberships[0]).toMatchObject({
    orgUnitName: '平台组',
    role: 'member',
  })

  // 写操作都进入审计链。
  const kinds = (
    app.db
      .prepare("select kind from audit_events where kind like 'org.%' order by id")
      .all() as Array<{ kind: string }>
  ).map((row) => row.kind)
  expect(kinds).toContain('org.unit.create')
  expect(kinds).toContain('org.membership.assign')
  expect(kinds).toContain('org.membership.update')

  const endBob = await app.inject({
    method: 'POST',
    url: `/api/org/memberships/${bobMembershipId}/end`,
    headers: alice,
  })
  expect(endBob.statusCode).toBe(204)
  const history = await app.inject({
    method: 'GET',
    url: `/api/org/units/${platform}`,
    headers: alice,
  })
  expect(history.json().unit.members[0].active).toBe(false)
})

test('project binding exposes the org unit on project detail and validates the target', async () => {
  const { app } = await setup()
  const admin = await headersFor(app, 'root')
  const unit = await createUnit(app, admin, { name: '企业', kind: 'group' })

  const create = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: admin,
    payload: { name: '组织项目', orgUnitId: unit },
  })
  expect(create.statusCode).toBe(201)
  const projectId = create.json().project.id as number
  expect(create.json().project.orgUnitId).toBe(unit)
  expect(create.json().project.orgUnitName).toBe('企业')

  const invalid = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${projectId}`,
    headers: admin,
    payload: { orgUnitId: 999 },
  })
  expect(invalid.statusCode).toBe(400)
  expect(invalid.json().error).toBe('invalid_org_unit')

  const unbind = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${projectId}`,
    headers: admin,
    payload: { orgUnitId: null },
  })
  expect(unbind.statusCode).toBe(200)
  expect(unbind.json().project.orgUnitId).toBeNull()
  expect(unbind.json().project.orgUnitName).toBeNull()
})

test('me/audit?scope=org: managers read managed subtree, members fall back to self', async () => {
  const { db, app } = await setup()
  const admin = await headersFor(app, 'root')
  const alice = await headersFor(app, 'alice')
  const bob = await headersFor(app, 'bob')
  const group = await createUnit(app, admin, { name: '企业', kind: 'group' })

  await app.inject({
    method: 'POST',
    url: `/api/org/units/${group}/members`,
    headers: admin,
    payload: { userId: 2, role: 'manager', isPrimary: true },
  })
  await app.inject({
    method: 'POST',
    url: `/api/org/units/${group}/members`,
    headers: admin,
    payload: { userId: 3 },
  })

  // 直接写入两条审计事件，模拟 bob 与 carol 的操作。
  const audit = new AuditLog(db)
  audit.record({ kind: 'test.bob', actorId: 3 })
  audit.record({ kind: 'test.carol', actorId: 4 })

  const managerView = await app.inject({
    method: 'GET',
    url: '/api/me/audit?scope=org&limit=200',
    headers: alice,
  })
  expect(managerView.statusCode).toBe(200)
  const managerActors = (managerView.json().events as Array<{ actorId: number | null }>).map(
    (event) => event.actorId,
  )
  expect(managerActors).toContain(3)
  expect(managerActors).not.toContain(4)

  const memberView = await app.inject({
    method: 'GET',
    url: '/api/me/audit?scope=org&limit=200',
    headers: bob,
  })
  expect(memberView.statusCode).toBe(200)
  const memberActors = (memberView.json().events as Array<{ actorId: number | null }>).map(
    (event) => event.actorId,
  )
  expect(memberActors.length).toBeGreaterThan(0)
  expect(new Set(memberActors)).toEqual(new Set([3]))
})
