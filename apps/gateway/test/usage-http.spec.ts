import { afterEach, describe, expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { AuditLog } from '../src/audit'
import { SessionStore } from '../src/auth/sessions'
import { SESSION_COOKIE } from '../src/auth/session-cookie'
import { ApiKeyStore } from '../src/openapi/store'
import { UsageCollector } from '../src/usage/collector'
import { UsageStore } from '../src/usage/store'
import { classifyRouteClass } from '../src/usage/route-class'

const FIXED_TIME = '2026-12-10T18:00:00.000Z'

type Db = ReturnType<typeof openDb>
type App = ReturnType<typeof buildApp>

interface Fixture {
  db: Db
  app: App
  sessions: SessionStore
  collector: UsageCollector
  keys: ApiKeyStore
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

function setup(): Fixture {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  const insertUser = db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (?, ?, ?, ?, 'x', 'active', ?, 0)`,
  )
  insertUser.run(1, 'root', 'Root', 1, FIXED_TIME)
  insertUser.run(2, 'alice', 'Alice', 2, FIXED_TIME)

  const sessions = new SessionStore(db, 8 * 3600 * 1000, () => new Date(FIXED_TIME))
  const collector = new UsageCollector(new UsageStore(db, () => new Date(FIXED_TIME)), {
    now: () => new Date(FIXED_TIME),
  })
  const app = buildApp({
    db,
    sessions,
    audit: new AuditLog(db, () => new Date(FIXED_TIME)),
    now: () => new Date(FIXED_TIME),
    usage: collector,
  })
  cleanups.push(async () => {
    await app.close()
    db.close()
  })
  return { db, app, sessions, collector, keys: new ApiKeyStore(db) }
}

interface UsageRow {
  user_id: number
  api_key_id: number
  route_class: string
  status_class: string
  request_count: number
}

function rows(db: Db): UsageRow[] {
  return db
    .prepare(
      'select user_id, api_key_id, route_class, status_class, request_count from usage_http_minute',
    )
    .all() as UsageRow[]
}

describe('classifyRouteClass', () => {
  test('maps raw URLs to coarse classes and ignores query strings', () => {
    expect(classifyRouteClass('/healthz')).toBe('health')
    expect(classifyRouteClass('/readyz')).toBe('health')
    expect(classifyRouteClass('/metrics')).toBe('metrics')
    expect(classifyRouteClass('/t/alice/api/items?q=1')).toBe('tenant')
    expect(classifyRouteClass('/t')).toBe('tenant')
    expect(classifyRouteClass('/api/open/v1/projects')).toBe('open_api')
    expect(classifyRouteClass('/api/admin/system-status')).toBe('admin')
    expect(classifyRouteClass('/api/auth/login')).toBe('auth')
    expect(classifyRouteClass('/api/projects')).toBe('api')
    expect(classifyRouteClass('/login')).toBe('other')
  })
})

describe('usage collection over real requests', () => {
  test('records health probes as anonymous health traffic', async () => {
    const { app, db, collector } = setup()
    const response = await app.inject({ method: 'GET', url: '/healthz' })
    expect(response.statusCode).toBe(200)
    collector.flush()
    expect(rows(db)).toEqual([
      {
        user_id: 0,
        api_key_id: 0,
        route_class: 'health',
        status_class: '2xx',
        request_count: 1,
      },
    ])
  })

  test('records unmatched API requests with their status class', async () => {
    const { app, db, collector } = setup()
    const response = await app.inject({ method: 'GET', url: '/api/does-not-exist' })
    // 未匹配的 /api 路由先撞到统一登录守卫，返回 401；记录的是实际发出的状态。
    expect(response.statusCode).toBe(401)
    collector.flush()
    expect(rows(db)).toEqual([
      {
        user_id: 0,
        api_key_id: 0,
        route_class: 'api',
        status_class: '4xx',
        request_count: 1,
      },
    ])
  })

  test('records authenticated admin traffic with the user id', async () => {
    const { app, db, collector, sessions } = setup()
    const token = sessions.create(1)
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/system-status',
      headers: { cookie: `${SESSION_COOKIE}=${token}` },
    })
    expect(response.statusCode).toBe(200)
    collector.flush()
    const recorded = rows(db)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({
      user_id: 1,
      api_key_id: 0,
      route_class: 'admin',
      status_class: '2xx',
    })
  })

  test('records Open API traffic with both user and key identity', async () => {
    const { app, db, collector, keys } = setup()
    const created = keys.create({
      name: 'usage-e2e',
      scopes: ['project:read'],
      createdBy: 2,
      expiresAt: null,
      now: new Date(FIXED_TIME),
    })
    const response = await app.inject({
      method: 'GET',
      url: '/api/open/v1/whoami',
      headers: { authorization: `Bearer ${created.secret}` },
    })
    expect(response.statusCode).toBe(200)
    collector.flush()
    expect(rows(db)).toEqual([
      {
        user_id: 2,
        api_key_id: created.key.id,
        route_class: 'open_api',
        status_class: '2xx',
        request_count: 1,
      },
    ])
  })

  test('app close flushes the last buffered window', async () => {
    const { app, db } = setup()
    const response = await app.inject({ method: 'GET', url: '/healthz' })
    expect(response.statusCode).toBe(200)
    await app.close()
    expect(rows(db)).toHaveLength(1)
  })
})
