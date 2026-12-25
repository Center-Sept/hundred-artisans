import { afterEach, describe, expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { SESSION_COOKIE } from '../src/auth/session-cookie'
import { OverloadProtection } from '../src/limits/protection'
import { UsageStore } from '../src/usage/store'
import { epochMinute } from '../src/usage/window'
import type { UsageMinuteRow } from '../src/usage/types'

const FIXED_TIME = '2026-12-10T18:00:00.000Z'
const WINDOW = 'from=2026-12-09&to=2026-12-10'

type Db = ReturnType<typeof openDb>
type App = ReturnType<typeof buildApp>

interface Fixture {
  db: Db
  app: App
  store: UsageStore
  adminToken: string
  aliceToken: string
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

function minute(iso: string): number {
  return epochMinute(Date.parse(iso))
}

/** 六条分钟事实 + 两条运行区间：根用户区间跨 12-10 零点且仍未结束。 */
function seedUsage(store: UsageStore): void {
  const rows: UsageMinuteRow[] = [
    // 12-09 01:05Z admin 3 次
    {
      bucketMinute: minute('2026-12-09T01:05:00Z'),
      userId: 1,
      apiKeyId: 0,
      routeClass: 'admin',
      statusClass: '2xx',
      requestCount: 3,
      durationMsSum: 300,
      durationMsMax: 150,
    },
    // 12-09 02:05Z Open API 2 次（key 7）
    {
      bucketMinute: minute('2026-12-09T02:05:00Z'),
      userId: 2,
      apiKeyId: 7,
      routeClass: 'open_api',
      statusClass: '2xx',
      requestCount: 2,
      durationMsSum: 200,
      durationMsMax: 120,
    },
    // 12-09 03:05Z 匿名健康检查 5 次
    {
      bucketMinute: minute('2026-12-09T03:05:00Z'),
      userId: 0,
      apiKeyId: 0,
      routeClass: 'health',
      statusClass: '2xx',
      requestCount: 5,
      durationMsSum: 25,
      durationMsMax: 8,
    },
    // 12-09 04:05Z 管理 API 4xx 1 次
    {
      bucketMinute: minute('2026-12-09T04:05:00Z'),
      userId: 1,
      apiKeyId: 0,
      routeClass: 'api',
      statusClass: '4xx',
      requestCount: 1,
      durationMsSum: 12,
      durationMsMax: 12,
    },
    // 12-09 20:30Z（UTC+8 已属 12-10）租户流量 4 次
    {
      bucketMinute: minute('2026-12-09T20:30:00Z'),
      userId: 2,
      apiKeyId: 0,
      routeClass: 'tenant',
      statusClass: '2xx',
      requestCount: 4,
      durationMsSum: 800,
      durationMsMax: 400,
    },
    // 12-10 01:05Z 租户 5xx 2 次
    {
      bucketMinute: minute('2026-12-10T01:05:00Z'),
      userId: 2,
      apiKeyId: 0,
      routeClass: 'tenant',
      statusClass: '5xx',
      requestCount: 2,
      durationMsSum: 900,
      durationMsMax: 700,
    },
  ]
  store.insertBatch(rows)

  // root：12-10 00:00Z 起未结束（按 now 截到 18:00Z，共 64800 秒）
  store.sessionStarted({
    userId: 1,
    username: 'root',
    startedAt: '2026-12-10T00:00:00.000Z',
    startedBy: null,
  })
  // alice：12-09 08:00Z–09:00Z，共 3600 秒
  store.sessionStarted({
    userId: 2,
    username: 'alice',
    startedAt: '2026-12-09T08:00:00.000Z',
    startedBy: null,
  })
  store.sessionEnded({ userId: 2, reason: 'stop', endedAt: '2026-12-09T09:00:00.000Z' })
}

function seedOrgAndProject(db: Db): void {
  // 迁移 004 已插入 id=1 的系统项目，这里另建 id=2 的普通项目。
  const insertProject = db.prepare(
    `insert into projects(id, name, description, is_system, created_by, created_at, updated_at)
     values (2, 'P1', '', 0, 1, ?, ?)`,
  )
  insertProject.run(FIXED_TIME, FIXED_TIME)
  db.prepare(
    "insert into project_members(project_id, user_id, role, created_at) values (2, 2, 'member', ?)",
  ).run(FIXED_TIME)

  db.prepare(
    `insert into org_units(id, parent_id, name, kind, path, depth, sort, status, created_at, updated_at)
     values (1, null, '公司', 'company', '/1/', 0, 0, 'active', ?, ?)`,
  ).run(FIXED_TIME, FIXED_TIME)
  db.prepare(
    `insert into user_org_memberships
       (user_id, org_unit_id, title, role, is_primary, effective_from, effective_to, created_at, updated_at)
     values (2, 1, '', 'member', 1, '2026-01-01T00:00:00.000Z', null, ?, ?)`,
  ).run(FIXED_TIME, FIXED_TIME)
}

function setup(options: { protection?: OverloadProtection } = {}): Fixture {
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

  const now = () => new Date(FIXED_TIME)
  const sessions = new SessionStore(db, 8 * 3600 * 1000, now)
  const store = new UsageStore(db, now)
  seedUsage(store)

  const app = buildApp({
    db,
    sessions,
    now,
    ...(options.protection === undefined ? {} : { protection: options.protection }),
  })
  cleanups.push(async () => {
    await app.close()
    db.close()
  })
  return { db, app, store, adminToken: sessions.create(1), aliceToken: sessions.create(2) }
}

function get(app: App, url: string, token?: string) {
  return app.inject({
    method: 'GET',
    url,
    ...(token === undefined ? {} : { headers: { cookie: `${SESSION_COOKIE}=${token}` } }),
  })
}

interface SummaryBody {
  from: string
  to: string
  tzOffsetMinutes: number
  requests: {
    total: number
    status: Record<string, number>
    users: number
    apiKeys: number
    anonymousRequests: number
    durationMsSum: number
    durationMsMax: number
  }
  runtime: {
    sessions: number
    runtimeSeconds: number
    activeUsers: number
    openSessions: number
  }
  approximation: {
    project: string | null
    org: string | null
    note: string
  } | null
}

interface ReportBody {
  groupBy: string
  rows: Array<Record<string, unknown>>
  total: number
  limit: number
  offset: number
  approximation: SummaryBody['approximation']
}

describe('usage admin API authorization', () => {
  test('rejects anonymous callers and non-admins', async () => {
    const { app, aliceToken } = setup()
    for (const url of ['/api/admin/usage/summary', '/api/admin/usage/report']) {
      expect((await get(app, url)).statusCode).toBe(401)
      const forbidden = await get(app, url, aliceToken)
      expect(forbidden.statusCode).toBe(403)
      expect(forbidden.json()).toEqual({ error: 'forbidden' })
    }
  })
})

describe('usage summary', () => {
  test('aggregates requests, identities and runtime over the window', async () => {
    const { app, adminToken } = setup()
    const response = await get(app, `/api/admin/usage/summary?${WINDOW}`, adminToken)
    expect(response.statusCode).toBe(200)
    expect(response.json() as SummaryBody).toMatchObject({
      from: '2026-12-09T00:00:00.000Z',
      to: '2026-12-10T23:59:59.999Z',
      tzOffsetMinutes: 0,
      requests: {
        total: 17,
        status: { '2xx': 14, '3xx': 0, '4xx': 1, '5xx': 2, other: 0 },
        users: 2,
        apiKeys: 1,
        anonymousRequests: 5,
        durationMsSum: 2237,
        durationMsMax: 700,
      },
      runtime: { sessions: 2, runtimeSeconds: 68400, activeUsers: 2, openSessions: 1 },
      approximation: null,
    })
  })

  test('defaults to the last seven days ending at now', async () => {
    const { app, adminToken } = setup()
    const response = await get(app, '/api/admin/usage/summary', adminToken)
    expect(response.statusCode).toBe(200)
    const body = response.json() as SummaryBody
    expect(body.from).toBe('2026-12-03T18:00:00.000Z')
    expect(body.to).toBe('2026-12-10T18:00:00.000Z')
    expect(body.requests.total).toBe(17)
  })
})

describe('usage report', () => {
  test('groups by UTC day and reports runtime per day', async () => {
    const { app, adminToken } = setup()
    const response = await get(
      app,
      `/api/admin/usage/report?${WINDOW}&groupBy=day&tzOffsetMinutes=0`,
      adminToken,
    )
    expect(response.statusCode).toBe(200)
    const body = response.json() as ReportBody
    expect(body.total).toBe(2)
    expect(
      body.rows.map((row) => [
        row.day,
        row.requests,
        (row.status as Record<string, number>)['2xx'],
        (row.status as Record<string, number>)['4xx'],
        row.runtimeSeconds,
        row.sessions,
      ]),
    ).toEqual([
      ['2026-12-09', 15, 14, 1, 3600, 1],
      ['2026-12-10', 2, 0, 0, 64800, 1],
    ])
  })

  test('splits local days and runtime at the timezone boundary', async () => {
    const { app, adminToken } = setup()
    const response = await get(
      app,
      `/api/admin/usage/report?${WINDOW}&groupBy=day&tzOffsetMinutes=480`,
      adminToken,
    )
    expect(response.statusCode).toBe(200)
    const body = response.json() as ReportBody
    expect(
      body.rows.map((row) => [row.day, row.requests, row.runtimeSeconds, row.sessions]),
    ).toEqual([
      ['2026-12-09', 11, 3600, 1],
      ['2026-12-10', 6, 57600, 1],
      // 只有运行、没有请求的本地日补 0 行（root 区间到 now，即本地 12-11 02:00）。
      ['2026-12-11', 0, 7200, 1],
    ])
  })

  test('groups by user with display names and anonymous last', async () => {
    const { app, adminToken } = setup()
    const response = await get(app, `/api/admin/usage/report?${WINDOW}&groupBy=user`, adminToken)
    expect(response.statusCode).toBe(200)
    const body = response.json() as ReportBody
    expect(
      body.rows.map((row) => [
        row.userId,
        row.username,
        row.displayName,
        row.requests,
        (row.status as Record<string, number>)['5xx'],
        row.apiKeys,
        row.runtimeSeconds,
        row.sessions,
      ]),
    ).toEqual([
      [2, 'alice', 'Alice', 8, 2, 1, 3600, 1],
      [1, 'root', 'Root', 4, 0, 0, 64800, 1],
      [0, null, null, 5, 0, 0, 0, 0],
    ])
  })

  test('groups by route class ordered by volume', async () => {
    const { app, adminToken } = setup()
    const response = await get(app, `/api/admin/usage/report?${WINDOW}&groupBy=route`, adminToken)
    expect(response.statusCode).toBe(200)
    const body = response.json() as ReportBody
    expect(body.rows.map((row) => [row.routeClass, row.requests])).toEqual([
      ['tenant', 6],
      ['health', 5],
      ['admin', 3],
      ['open_api', 2],
      ['api', 1],
    ])
  })

  test('paginates with a stable total', async () => {
    const { app, adminToken } = setup()
    const response = await get(
      app,
      `/api/admin/usage/report?${WINDOW}&groupBy=day&limit=1&offset=1`,
      adminToken,
    )
    expect(response.statusCode).toBe(200)
    const body = response.json() as ReportBody
    expect(body.total).toBe(2)
    expect(body.limit).toBe(1)
    expect(body.offset).toBe(1)
    expect(body.rows.map((row) => row.day)).toEqual(['2026-12-10'])
  })

  test('labels project and org filters as current-membership approximations', async () => {
    const { app, db, adminToken } = setup()
    seedOrgAndProject(db)

    const byProject = await get(
      app,
      `/api/admin/usage/summary?${WINDOW}&projectId=2`,
      adminToken,
    )
    expect(byProject.statusCode).toBe(200)
    const projectBody = byProject.json() as SummaryBody
    expect(projectBody.requests).toMatchObject({ total: 8, users: 1, apiKeys: 1, anonymousRequests: 0 })
    expect(projectBody.runtime).toMatchObject({ sessions: 1, runtimeSeconds: 3600, openSessions: 0 })
    expect(projectBody.approximation).toMatchObject({ project: 'current_members', org: null })
    expect(projectBody.approximation?.note).toContain('当前')

    const byOrg = await get(app, `/api/admin/usage/report?${WINDOW}&orgUnitId=1`, adminToken)
    expect(byOrg.statusCode).toBe(200)
    const orgBody = byOrg.json() as ReportBody
    expect(orgBody.rows).toHaveLength(2)
    expect(orgBody.rows.map((row) => [row.day, row.requests])).toEqual([
      ['2026-12-09', 6],
      ['2026-12-10', 2],
    ])
    expect(orgBody.approximation).toMatchObject({
      project: null,
      org: 'current_primary_post_subtree',
    })
  })
})

describe('usage query validation', () => {
  test.each([
    ['?from=2026-12-09', 'invalid_window'],
    ['?from=2026-12-10&to=2026-12-09', 'invalid_window'],
    ['?from=2026-13-01&to=2026-12-10', 'invalid_from'],
    [`?${WINDOW}&tzOffsetMinutes=900`, 'invalid_tz_offset'],
    [`?${WINDOW}&groupBy=week`, 'invalid_group_by'],
    [`?${WINDOW}&projectId=abc`, 'invalid_project_id'],
    [`?${WINDOW}&orgUnitId=0`, 'invalid_org_unit_id'],
    ['?from=2025-01-01&to=2026-12-10', 'window_too_large'],
  ])('rejects %s with %s', async (query, error) => {
    const { app, adminToken } = setup()
    const response = await get(app, `/api/admin/usage/report${query}`, adminToken)
    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error })
  })
})

describe('report gate', () => {
  test('returns 503 with Retry-After while the report gate is saturated', async () => {
    const protection = new OverloadProtection({ gateCapacities: { report: 1 } })
    const { app, adminToken } = setup({ protection })
    const release = protection.gate('report')!.tryEnter()
    expect(release).not.toBeNull()

    const blocked = await get(app, `/api/admin/usage/summary?${WINDOW}`, adminToken)
    expect(blocked.statusCode).toBe(503)
    expect(blocked.json()).toEqual({ error: 'server_overloaded' })
    expect(blocked.headers['retry-after']).toBe('5')

    release?.()
    const ok = await get(app, `/api/admin/usage/summary?${WINDOW}`, adminToken)
    expect(ok.statusCode).toBe(200)
  })
})
