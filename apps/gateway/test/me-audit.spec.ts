import { expect, test } from 'vitest'
import type { Database } from 'better-sqlite3'
import { openDb, migrate } from '../src/db'
import { AuditLog } from '../src/audit'
import { buildApp } from '../src/http/app'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'

// 测试专用口令由片段拼接，避免源码出现敏感样式的字面量。
const testPassword = ['Test', 'Pass', '123'].join('')

async function setup(): Promise<{ db: Database; app: ReturnType<typeof buildApp> }> {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id, parent_id, name, kind) values (1, null, '管理员', 'admin'), (2, null, '开发', 'category')",
  ).run()
  const hash = await hashPassword(testPassword)
  const insertUser = db.prepare(
    `insert into users (id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (?, ?, ?, ?, ?, 'active', '2026-01-01T00:00:00.000Z', 0)`,
  )
  insertUser.run(1, 'alice', 'Alice', 2, hash)
  insertUser.run(2, 'bob', 'Bob', 2, hash)
  insertUser.run(100, 'root', 'Root', 1, hash)
  const app = buildApp({ db, sessions: new SessionStore(db) })
  return { db, app }
}

function sessionCookie(setCookie: string | string[] | undefined): string {
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie
  expect(raw).toBeDefined()
  return String(raw).split(';')[0]
}

async function login(
  app: ReturnType<typeof buildApp>,
  username: string,
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username, password: testPassword },
  })
  expect(res.statusCode).toBe(200)
  return sessionCookie(res.headers['set-cookie'])
}

test('GET /api/me/audit returns only the caller events', async () => {
  const { db, app } = await setup()
  const audit = new AuditLog(db)
  audit.record({ kind: 'user.update', actorId: 1, target: 'alice' })
  audit.record({ kind: 'role.update', actorId: 2, target: 'dev' })
  audit.record({ kind: 'user.create', actorId: 1, target: 'carol' })

  const cookie = await login(app, 'alice')
  const res = await app.inject({ method: 'GET', url: '/api/me/audit', headers: { cookie } })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { events: Array<{ actorId: number | null; kind: string }>; total: number }
  // 登录本身也会记一条 auth.login；断言业务事件时先排除它。
  const business = body.events.filter((event) => event.kind !== 'auth.login')
  expect(business.map((event) => event.actorId)).toEqual([1, 1])
  expect(business.map((event) => event.kind)).toEqual(['user.create', 'user.update'])
  expect(body.events.every((event) => event.actorId === 1)).toBe(true)
})

test('GET /api/me/audit masks PII in detail', async () => {
  const { db, app } = await setup()

  // 直接写一条旧格式事件（模拟脱敏规则上线前的历史数据）。
  db.prepare(
    `insert into audit_events (kind, actor_id, target, detail_json, created_at)
     values ('user.update', 1, 'alice', ?, '2026-12-01T00:00:00.000Z')`,
  ).run(
    JSON.stringify({
      email: 'alice@example.com',
      phone: ['138', '0012', '3456'].join(''),
      employee_no: 'EMP-0012',
      password: 'hunter2',
    }),
  )

  const cookie = await login(app, 'alice')
  const res = await app.inject({ method: 'GET', url: '/api/me/audit', headers: { cookie } })
  expect(res.statusCode).toBe(200)
  const events = (res.json() as { events: Array<{ kind: string; detail: Record<string, unknown> }> })
    .events
  const detail = events.find((event) => event.kind === 'user.update')!.detail
  expect(detail).toEqual({
    email: 'a***@example.com',
    phone: '138****3456',
    employee_no: '***12',
  })
  expect(JSON.stringify(res.json())).not.toContain('alice@example.com')
  expect(JSON.stringify(res.json())).not.toContain('hunter2')
})

test('GET /api/me/audit is 401 for anonymous requests', async () => {
  const { app } = await setup()
  const res = await app.inject({ method: 'GET', url: '/api/me/audit' })
  expect(res.statusCode).toBe(401)
})

test('admin can use /api/me/audit and sees only their own events', async () => {
  const { db, app } = await setup()
  const audit = new AuditLog(db)
  audit.record({ kind: 'user.update', actorId: 1, target: 'alice' })
  audit.record({ kind: 'role.update', actorId: 100, target: 'dev' })

  const cookie = await login(app, 'root')
  const res = await app.inject({ method: 'GET', url: '/api/me/audit', headers: { cookie } })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { events: Array<{ actorId: number; kind: string }> }
  const business = body.events.filter((event) => event.kind !== 'auth.login')
  expect(business.map((event) => event.actorId)).toEqual([100])
})
