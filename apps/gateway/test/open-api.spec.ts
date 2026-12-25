import { expect, test } from 'vitest'
import type { ApiKeyScope } from '@hundred-artisans/shared'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { AuditLog } from '../src/audit'
import { SessionStore } from '../src/auth/sessions'
import { ApiKeyStore } from '../src/openapi/store'

type Db = ReturnType<typeof openDb>
type App = ReturnType<typeof buildApp>

const FIXED_TIME = '2026-06-01T00:00:00.000Z'

interface Fixture {
  db: Db
  app: App
  sessions: SessionStore
  keys: ApiKeyStore
  projectId: number
  otherProjectId: number
}

function setup(options: { ratePerMinute?: number } = {}): Fixture {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  const insertUser = db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (?, ?, ?, ?, 'x', ?, ?, 0)`,
  )
  insertUser.run(1, 'root', 'Root', 1, 'active', FIXED_TIME)
  insertUser.run(2, 'owner', 'Owner', 2, 'active', FIXED_TIME)
  insertUser.run(3, 'member', 'Member', 2, 'active', FIXED_TIME)
  insertUser.run(4, 'outsider', 'Outsider', 2, 'active', FIXED_TIME)
  insertUser.run(5, 'disabled', 'Disabled', 2, 'disabled', FIXED_TIME)
  insertUser.run(6, 'other', 'Other', 2, 'active', FIXED_TIME)

  const insertProject = db.prepare(
    `insert into projects(name,description,is_system,created_by,created_at,updated_at)
     values (?, '', 0, 1, ?, ?)`,
  )
  const projectId = Number(insertProject.run('项目 A', FIXED_TIME, FIXED_TIME).lastInsertRowid)
  const otherProjectId = Number(
    insertProject.run('项目 B', FIXED_TIME, FIXED_TIME).lastInsertRowid,
  )
  const addMember = db.prepare(
    'insert into project_members(project_id,user_id,role,created_at) values (?, ?, ?, ?)',
  )
  addMember.run(projectId, 2, 'owner', FIXED_TIME)
  addMember.run(projectId, 3, 'member', FIXED_TIME)
  addMember.run(otherProjectId, 3, 'member', FIXED_TIME)
  addMember.run(otherProjectId, 6, 'member', FIXED_TIME)

  const sessions = new SessionStore(db)
  const app = buildApp({
    db,
    sessions,
    now: () => new Date(FIXED_TIME),
    ...(options.ratePerMinute === undefined ? {} : { openApiRatePerMinute: options.ratePerMinute }),
  })
  return { db, app, sessions, keys: new ApiKeyStore(db), projectId, otherProjectId }
}

function tokenFor(
  fixture: Fixture,
  createdBy: number,
  scopes: ApiKeyScope[],
  options: { expiresAt?: string | null } = {},
): string {
  return fixture.keys.create({
    name: `key-${createdBy}`,
    scopes,
    createdBy,
    expiresAt: options.expiresAt ?? null,
    now: new Date(FIXED_TIME),
  }).secret
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` }
}

test('serves the OpenAPI document anonymously and rejects cookie-only access', async () => {
  const { app, sessions } = setup()

  const doc = await app.inject({ method: 'GET', url: '/api/open/v1/openapi.json' })
  expect(doc.statusCode).toBe(200)
  const body = doc.json() as { openapi: string; paths: Record<string, unknown> }
  expect(body.openapi).toBe('3.1.0')
  expect(Object.keys(body.paths)).toContain('/projects/{projectId}/integrations/{systemKey}')

  const anonymous = await app.inject({ method: 'GET', url: '/api/open/v1/projects' })
  expect(anonymous.statusCode).toBe(401)
  expect(anonymous.headers['www-authenticate']).toContain('Bearer')

  const cookie = `ha_session=${sessions.create(2)}`
  const cookieOnly = await app.inject({
    method: 'GET',
    url: '/api/open/v1/projects',
    headers: { cookie },
  })
  expect(cookieOnly.statusCode).toBe(401)

  const malformed = await app.inject({
    method: 'GET',
    url: '/api/open/v1/projects',
    headers: { authorization: 'Bearer nope' },
  })
  expect(malformed.statusCode).toBe(401)
})

test('whoami describes the key and its owner', async () => {
  const fixture = setup()
  const token = tokenFor(fixture, 2, ['project:read'])
  const res = await fixture.app.inject({
    method: 'GET',
    url: '/api/open/v1/whoami',
    headers: bearer(token),
  })
  expect(res.statusCode).toBe(200)
  const body = res.json()
  expect(body.user).toMatchObject({ id: 2, username: 'owner', displayName: 'Owner' })
  expect(body.key).toMatchObject({ scopes: ['project:read'], expiresAt: null })
  expect(JSON.stringify(body)).not.toContain(token.split('.')[2])
})

test('project endpoints follow membership and scope', async () => {
  const fixture = setup()
  const { app } = fixture
  const token = tokenFor(fixture, 2, ['project:read'])
  const headers = bearer(token)

  const list = await app.inject({ method: 'GET', url: '/api/open/v1/projects', headers })
  expect(list.statusCode).toBe(200)
  const names = (list.json().projects as Array<{ name: string }>).map((p) => p.name)
  expect(names).toContain('项目 A')
  expect(names).not.toContain('项目 B')

  const detail = await app.inject({
    method: 'GET',
    url: `/api/open/v1/projects/${fixture.projectId}`,
    headers,
  })
  expect(detail.statusCode).toBe(200)
  expect(detail.json().project).toMatchObject({ name: '项目 A', accessRole: 'owner' })

  const members = await app.inject({
    method: 'GET',
    url: `/api/open/v1/projects/${fixture.projectId}/members`,
    headers,
  })
  expect(members.statusCode).toBe(200)
  expect((members.json().members as Array<{ username: string }>).map((m) => m.username)).toEqual(
    expect.arrayContaining(['owner', 'member']),
  )

  const notMember = await app.inject({
    method: 'GET',
    url: `/api/open/v1/projects/${fixture.otherProjectId}`,
    headers,
  })
  expect(notMember.statusCode).toBe(404)

  const auditOnly = tokenFor(fixture, 2, ['audit:read'])
  const denied = await app.inject({
    method: 'GET',
    url: '/api/open/v1/projects',
    headers: bearer(auditOnly),
  })
  expect(denied.statusCode).toBe(403)
  expect(denied.json()).toEqual({ error: 'insufficient_scope', required: 'project:read' })
})

test('integration reads need scope; writes need owner and integration:write', async () => {
  const fixture = setup()
  const { app } = fixture

  const reader = tokenFor(fixture, 3, ['integration:read'])
  const read = await app.inject({
    method: 'GET',
    url: `/api/open/v1/projects/${fixture.projectId}/integrations`,
    headers: bearer(reader),
  })
  expect(read.statusCode).toBe(200)
  expect(read.json().integrations.length).toBeGreaterThan(0)

  // 普通成员即使 key 有写 scope，也过不了项目 owner 权限。
  const memberWriter = tokenFor(fixture, 3, ['integration:write'])
  const denied = await app.inject({
    method: 'PUT',
    url: `/api/open/v1/projects/${fixture.projectId}/integrations/gitlab`,
    headers: bearer(memberWriter),
    payload: { enabled: false, config: {} },
  })
  expect(denied.statusCode).toBe(403)
  expect(denied.json()).toEqual({ error: 'forbidden' })

  // owner 有写 scope，但缺少读 scope 的 key 不能读。
  const writeOnly = tokenFor(fixture, 2, ['integration:write', 'audit:read'])
  const updated = await app.inject({
    method: 'PUT',
    url: `/api/open/v1/projects/${fixture.projectId}/integrations/gitlab`,
    headers: bearer(writeOnly),
    payload: { enabled: false, config: {} },
  })
  expect(updated.statusCode).toBe(200)
  expect(updated.json().integration).toMatchObject({ key: 'gitlab', enabled: false })

  const audit = await app.inject({
    method: 'GET',
    url: '/api/open/v1/audit?scope=self&kind=project.integration.update',
    headers: bearer(writeOnly),
  })
  expect(audit.statusCode).toBe(200)
  const events = audit.json().events as Array<{ detail: Record<string, unknown> }>
  expect(events.length).toBeGreaterThanOrEqual(1)
  expect(events[0]!.detail).toMatchObject({ via: 'api_key', systemKey: 'gitlab' })
  expect(events[0]!.detail.keyId).toBeTypeOf('number')

  const missingScope = await app.inject({
    method: 'GET',
    url: `/api/open/v1/projects/${fixture.projectId}/integrations`,
    headers: bearer(writeOnly),
  })
  expect(missingScope.statusCode).toBe(403)
  expect(missingScope.json().required).toBe('integration:read')
})

test('readiness overview is read-only and scoped', async () => {
  const fixture = setup()
  const { app } = fixture
  const token = tokenFor(fixture, 3, ['readiness:read'])
  const res = await app.inject({
    method: 'GET',
    url: `/api/open/v1/projects/${fixture.projectId}/readiness`,
    headers: bearer(token),
  })
  expect(res.statusCode).toBe(200)
  expect(res.json().readiness).toBeTypeOf('object')

  const denied = await app.inject({
    method: 'GET',
    url: `/api/open/v1/projects/${fixture.projectId}/readiness`,
    headers: bearer(tokenFor(fixture, 3, ['project:read'])),
  })
  expect(denied.statusCode).toBe(403)
  expect(denied.json().required).toBe('readiness:read')
})

test('audit scopes: self, project (narrowed), and invalid inputs', async () => {
  const fixture = setup()
  const { app, db, projectId, otherProjectId } = fixture
  const audit = new AuditLog(db)
  audit.record({ kind: 'test.self', actorId: 2 })
  audit.record({ kind: 'test.member', actorId: 3 })
  audit.record({ kind: 'test.outsider', actorId: 4 })
  audit.record({ kind: 'test.other', actorId: 6 })

  const token = tokenFor(fixture, 2, ['audit:read'])
  const headers = bearer(token)

  const self = await app.inject({ method: 'GET', url: '/api/open/v1/audit', headers })
  expect(self.statusCode).toBe(200)
  const selfKinds = (self.json().events as Array<{ kind: string }>).map((e) => e.kind)
  expect(selfKinds).toEqual(['test.self'])

  const project = await app.inject({
    method: 'GET',
    url: `/api/open/v1/audit?scope=project&projectId=${projectId}`,
    headers,
  })
  expect(project.statusCode).toBe(200)
  const projectKinds = (project.json().events as Array<{ kind: string }>).map((e) => e.kind)
  expect(projectKinds).toEqual(expect.arrayContaining(['test.self', 'test.member']))
  expect(projectKinds).not.toContain('test.outsider')
  expect(projectKinds).not.toContain('test.other')

  // 换一个自己不在的项目：404，且不会因为同项目范围带出其他项目事件。
  const other = await app.inject({
    method: 'GET',
    url: `/api/open/v1/audit?scope=project&projectId=${otherProjectId}`,
    headers,
  })
  expect(other.statusCode).toBe(404)

  const invalidProject = await app.inject({
    method: 'GET',
    url: '/api/open/v1/audit?scope=project&projectId=abc',
    headers,
  })
  expect(invalidProject.statusCode).toBe(400)
  expect(invalidProject.json()).toEqual({ error: 'invalid_project_id' })

  const invalidTime = await app.inject({
    method: 'GET',
    url: '/api/open/v1/audit?from=not-a-time',
    headers,
  })
  expect(invalidTime.statusCode).toBe(400)
  expect(invalidTime.json()).toEqual({ error: 'invalid_time' })
})

test('revoked, expired and disabled-owner keys are rejected', async () => {
  const fixture = setup()
  const { app, keys, db } = fixture

  const revoked = keys.create({
    name: 'revoked',
    scopes: ['project:read'],
    createdBy: 2,
    expiresAt: null,
    now: new Date(FIXED_TIME),
  })
  keys.revoke(revoked.key.id, 1, new Date(FIXED_TIME))
  const revokedRes = await app.inject({
    method: 'GET',
    url: '/api/open/v1/projects',
    headers: bearer(revoked.secret),
  })
  expect(revokedRes.statusCode).toBe(401)

  const expired = keys.create({
    name: 'expired',
    scopes: ['project:read'],
    createdBy: 2,
    expiresAt: FIXED_TIME,
    now: new Date('2026-05-01T00:00:00.000Z'),
  })
  const expiredRes = await app.inject({
    method: 'GET',
    url: '/api/open/v1/projects',
    headers: bearer(expired.secret),
  })
  expect(expiredRes.statusCode).toBe(401)

  const disabled = keys.create({
    name: 'disabled',
    scopes: ['project:read'],
    createdBy: 5,
    expiresAt: null,
    now: new Date(FIXED_TIME),
  })
  const disabledRes = await app.inject({
    method: 'GET',
    url: '/api/open/v1/projects',
    headers: bearer(disabled.secret),
  })
  expect(disabledRes.statusCode).toBe(401)

  // 所有者被删除后 created_by 变 null（FK on delete set null），同样拒绝。
  const orphan = keys.create({
    name: 'orphan',
    scopes: ['project:read'],
    createdBy: 3,
    expiresAt: null,
    now: new Date(FIXED_TIME),
  })
  db.prepare('update api_keys set created_by = null where id = ?').run(orphan.key.id)
  const orphanRes = await app.inject({
    method: 'GET',
    url: '/api/open/v1/projects',
    headers: bearer(orphan.secret),
  })
  expect(orphanRes.statusCode).toBe(401)
})

test('each key is rate limited independently', async () => {
  const fixture = setup({ ratePerMinute: 2 })
  const { app } = fixture
  const token = tokenFor(fixture, 2, ['project:read'])

  for (let i = 0; i < 2; i += 1) {
    const ok = await app.inject({
      method: 'GET',
      url: '/api/open/v1/projects',
      headers: bearer(token),
    })
    expect(ok.statusCode).toBe(200)
  }
  const limited = await app.inject({
    method: 'GET',
    url: '/api/open/v1/projects',
    headers: bearer(token),
  })
  expect(limited.statusCode).toBe(429)
  expect(limited.json()).toEqual({ error: 'rate_limited' })
  expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1)

  const other = tokenFor(fixture, 3, ['project:read'])
  const otherRes = await app.inject({
    method: 'GET',
    url: '/api/open/v1/projects',
    headers: bearer(other),
  })
  expect(otherRes.statusCode).toBe(200)
})
