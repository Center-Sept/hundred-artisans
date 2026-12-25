import { describe, expect, test } from 'vitest'
import { migrate, openDb } from '../src/db'
import { UsageStore } from '../src/usage/store'
import type { UsageMinuteRow, UsageQueryWindow } from '../src/usage/types'

const NOW = '2026-12-10T18:00:00.000Z'
const NOW_MS = Date.parse(NOW)
const FROM = '2026-12-10T00:00:00.000Z'
const TO = '2026-12-10T23:59:59.999Z'

type Db = ReturnType<typeof openDb>

function minute(iso: string): number {
  return Math.floor(Date.parse(iso) / 60_000)
}

function row(
  iso: string,
  userId: number,
  apiKeyId: number,
  routeClass: UsageMinuteRow['routeClass'],
  statusClass: UsageMinuteRow['statusClass'],
  requestCount: number,
  durationMsSum: number,
  durationMsMax: number,
): UsageMinuteRow {
  return {
    bucketMinute: minute(iso),
    userId,
    apiKeyId,
    routeClass,
    statusClass,
    requestCount,
    durationMsSum,
    durationMsMax,
  }
}

function window(overrides: Partial<UsageQueryWindow> = {}): UsageQueryWindow {
  return { fromIso: FROM, toIso: TO, tzOffsetMinutes: 480, ...overrides }
}

function setup(): { db: Db; store: UsageStore } {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  const insertUser = db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (?, ?, ?, ?, 'x', 'active', '2026-01-01T00:00:00.000Z', 0)`,
  )
  insertUser.run(1, 'root', 'Root', 1)
  insertUser.run(2, 'alice', 'Alice', 2)
  insertUser.run(3, 'bob', 'Bob', 2)

  db.prepare(
    `insert into projects(id,name,description,is_system,created_by,created_at,updated_at)
     values (101,'Alpha','','0',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`,
  ).run()
  db.prepare(
    "insert into project_members(project_id,user_id,role,created_at) values (101,1,'owner','2026-01-01T00:00:00.000Z')",
  ).run()

  db.prepare(
    `insert into org_units(id,parent_id,name,kind,path,depth,sort,status,created_at,updated_at)
     values (1,null,'集团','group','/1/',0,0,'active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z'),
            (2,1,'研发部','department','/1/2/',1,0,'active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`,
  ).run()
  db.prepare(
    `insert into user_org_memberships(user_id,org_unit_id,title,role,is_primary,effective_from,effective_to,created_at,updated_at)
     values (2,2,'','member',1,'2026-01-01T00:00:00.000Z',null,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`,
  ).run()

  return { db, store: new UsageStore(db, () => new Date(NOW)) }
}

function seedUsage(store: UsageStore): void {
  store.insertBatch([
    row('2026-12-10T08:00:00.000Z', 1, 0, 'admin', '2xx', 3, 90, 40),
    row('2026-12-10T08:00:00.000Z', 1, 0, 'admin', '2xx', 4, 60, 70),
    row('2026-12-10T09:00:00.000Z', 2, 9, 'open_api', '4xx', 2, 20, 15),
    row('2026-12-10T23:30:00.000Z', 1, 0, 'tenant', '2xx', 1, 5, 5),
    row('2026-12-10T10:00:00.000Z', 0, 0, 'health', '2xx', 5, 10, 3),
    row('2026-12-11T01:00:00.000Z', 1, 0, 'admin', '2xx', 99, 99, 99),
  ])
}

function seedSessions(db: Db): void {
  const insert = db.prepare(
    `insert into tenant_sessions(user_id,username,started_at,ended_at,end_reason,started_by,created_at,updated_at)
     values (?, ?, ?, ?, ?, null, ?, ?)`,
  )
  insert.run(1, 'root', '2026-12-09T20:00:00.000Z', '2026-12-10T02:00:00.000Z', 'stop', NOW, NOW)
  insert.run(2, 'alice', '2026-12-10T15:00:00.000Z', null, null, NOW, NOW)
  insert.run(3, 'bob', '2026-12-10T12:00:00.000Z', '2026-12-10T13:00:00.000Z', 'idle_stop', NOW, NOW)
}

describe('UsageStore aggregate writes', () => {
  test('insertBatch accumulates counts and keeps the max duration', () => {
    const { db, store } = setup()
    seedUsage(store)
    const rows = db
      .prepare(
        "select * from usage_http_minute where bucket_minute = ? and user_id = 1 and route_class = 'admin'",
      )
      .all(minute('2026-12-10T08:00:00.000Z')) as {
      request_count: number
      duration_ms_sum: number
      duration_ms_max: number
    }[]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ request_count: 7, duration_ms_sum: 150, duration_ms_max: 70 })
    db.close()
  })

  test('anonymous requests are stored with the 0 sentinel and counted apart', () => {
    const { db, store } = setup()
    seedUsage(store)
    const summary = store.summary(window())
    expect(summary.requests.anonymousRequests).toBe(5)
    expect(summary.requests.users).toBe(2)
    expect(summary.requests.apiKeys).toBe(1)
    db.close()
  })
})

describe('UsageStore summary', () => {
  test('totals are window-bounded and internally consistent', () => {
    const { db, store } = setup()
    seedUsage(store)
    seedSessions(db)
    const summary = store.summary(window())
    expect(summary.requests.total).toBe(15)
    expect(summary.requests.status).toEqual({ '2xx': 13, '3xx': 0, '4xx': 2, '5xx': 0, other: 0 })
    expect(summary.requests.durationMsSum).toBe(185)
    expect(summary.requests.durationMsMax).toBe(70)
    expect(summary.runtime).toEqual({
      sessions: 3,
      runtimeSeconds: 7200 + 10800 + 3600,
      activeUsers: 3,
      openSessions: 1,
    })
    expect(summary.approximation).toBeNull()
    db.close()
  })

  test('project filter uses current members and flags the approximation', () => {
    const { db, store } = setup()
    seedUsage(store)
    seedSessions(db)
    const summary = store.summary(window({ projectId: 101 }))
    expect(summary.requests.total).toBe(8)
    expect(summary.requests.users).toBe(1)
    expect(summary.requests.anonymousRequests).toBe(0)
    expect(summary.runtime).toEqual({ sessions: 1, runtimeSeconds: 7200, activeUsers: 1, openSessions: 0 })
    expect(summary.approximation?.project).toBe('current_members')
    db.close()
  })

  test('org filter follows current primary post subtree', () => {
    const { db, store } = setup()
    seedUsage(store)
    seedSessions(db)
    const summary = store.summary(window({ orgUnitId: 1 }))
    expect(summary.requests.total).toBe(2)
    expect(summary.requests.users).toBe(1)
    expect(summary.runtime).toEqual({ sessions: 1, runtimeSeconds: 10800, activeUsers: 1, openSessions: 1 })
    expect(summary.approximation?.org).toBe('current_primary_post_subtree')
    db.close()
  })

  test('rejects invalid windows', () => {
    const { db, store } = setup()
    expect(() => store.summary(window({ fromIso: 'not-a-date' }))).toThrow(/invalid usage window/)
    expect(() => store.summary(window({ fromIso: TO, toIso: FROM }))).toThrow(/invalid usage window/)
    db.close()
  })
})

describe('UsageStore report', () => {
  test('day rows use the local timezone and split runtime across midnight', () => {
    const { db, store } = setup()
    seedUsage(store)
    seedSessions(db)
    const report = store.report({ ...window(), groupBy: 'day', limit: 50, offset: 0 })
    expect(report.total).toBe(2)
    const [first, second] = report.rows as unknown as {
      day: string
      requests: number
      runtimeSeconds: number
      sessions: number
      status: Record<string, number>
    }[]
    expect(first).toMatchObject({
      day: '2026-12-10',
      requests: 14,
      runtimeSeconds: 7200 + 3600 + 3600,
      sessions: 3,
    })
    expect(second).toMatchObject({
      day: '2026-12-11',
      requests: 1,
      runtimeSeconds: 7200,
      sessions: 1,
    })
    expect(first.status['2xx']).toBe(12)
    expect(first.status['4xx']).toBe(2)
    db.close()
  })

  test('user rows merge sessions, label users and put anonymous last', () => {
    const { db, store } = setup()
    seedUsage(store)
    seedSessions(db)
    const report = store.report({ ...window(), groupBy: 'user', limit: 50, offset: 0 })
    expect(report.total).toBe(4)
    const rows = report.rows as unknown as {
      userId: number
      username: string | null
      displayName: string | null
      requests: number
      runtimeSeconds: number
      sessions: number
    }[]
    expect(rows.map((r) => r.userId)).toEqual([1, 2, 3, 0])
    expect(rows[0]).toMatchObject({
      username: 'root',
      displayName: 'Root',
      requests: 8,
      runtimeSeconds: 7200,
      sessions: 1,
    })
    expect(rows[1]).toMatchObject({ username: 'alice', requests: 2, runtimeSeconds: 10800 })
    expect(rows[2]).toMatchObject({ username: 'bob', requests: 0, runtimeSeconds: 3600 })
    expect(rows[3]).toMatchObject({ userId: 0, username: null, requests: 5 })
    db.close()
  })

  test('user report paginates after building the full row set', () => {
    const { db, store } = setup()
    seedUsage(store)
    seedSessions(db)
    const report = store.report({ ...window(), groupBy: 'user', limit: 2, offset: 1 })
    expect(report.total).toBe(4)
    expect((report.rows as unknown as { userId: number }[]).map((r) => r.userId)).toEqual([2, 3])
    db.close()
  })

  test('route rows sort by request volume', () => {
    const { db, store } = setup()
    seedUsage(store)
    const report = store.report({ ...window(), groupBy: 'route', limit: 50, offset: 0 })
    const rows = report.rows as unknown as { routeClass: string; requests: number }[]
    expect(rows.map((r) => r.routeClass)).toEqual(['admin', 'health', 'open_api', 'tenant'])
    expect(rows[0].requests).toBe(7)
    db.close()
  })
})

describe('UsageStore sessions', () => {
  test('reconcile closes stale sessions and opens missing ones with audit time', () => {
    const { db, store } = setup()
    const insert = db.prepare(
      `insert into tenant_sessions(user_id,username,started_at,ended_at,end_reason,started_by,created_at,updated_at)
       values (?, ?, ?, ?, ?, null, ?, ?)`,
    )
    // 账本认为 user1/user3 还在运行，实际只有 user2 在跑（网关停机期间的变化）。
    insert.run(1, 'root', '2026-12-10T01:00:00.000Z', null, null, NOW, NOW)
    insert.run(3, 'bob', '2026-12-10T02:00:00.000Z', null, null, NOW, NOW)
    insert.run(2, 'alice', '2026-12-10T03:00:00.000Z', '2026-12-10T04:00:00.000Z', 'stop', NOW, NOW)
    db.prepare(
      `insert into audit_events(kind, actor_id, target, detail_json, created_at)
       values ('tenant.start', 1, 'alice', '{}', '2026-12-10T08:00:00.000Z')`,
    ).run()
    const result = store.reconcileSessions([{ userId: 2, username: 'alice' }], NOW)
    expect(result).toEqual({ opened: 1, closed: 2 })

    const open = db
      .prepare('select user_id, username, started_at from tenant_sessions where ended_at is null')
      .all() as { user_id: number; username: string; started_at: string }[]
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({
      user_id: 2,
      username: 'alice',
      started_at: '2026-12-10T08:00:00.000Z',
    })
    const closed = db
      .prepare("select user_id, end_reason, ended_at from tenant_sessions where end_reason = 'reconcile'")
      .all() as { user_id: number; end_reason: string; ended_at: string }[]
    expect(closed.map((r) => r.user_id).sort()).toEqual([1, 3])
    expect(closed[0].ended_at).toBe(NOW)
    db.close()
  })

  test('sessionStarted is idempotent while a session is open', () => {
    const { db, store } = setup()
    expect(
      store.sessionStarted({ userId: 1, username: 'root', startedAt: NOW, startedBy: 1 }),
    ).toBe(true)
    expect(
      store.sessionStarted({ userId: 1, username: 'root', startedAt: NOW, startedBy: 1 }),
    ).toBe(false)
    expect(store.sessionEnded({ userId: 1, reason: 'stop', endedAt: NOW })).toBe(true)
    expect(store.sessionEnded({ userId: 1, reason: 'stop', endedAt: NOW })).toBe(false)
    db.close()
  })

  test('pruneBefore removes old minutes and closed sessions but keeps open ones', () => {
    const { db, store } = setup()
    store.insertBatch([
      row('2026-07-01T00:00:00.000Z', 1, 0, 'admin', '2xx', 1, 1, 1),
      row('2026-12-01T00:00:00.000Z', 1, 0, 'admin', '2xx', 1, 1, 1),
    ])
    const insert = db.prepare(
      `insert into tenant_sessions(user_id,username,started_at,ended_at,end_reason,started_by,created_at,updated_at)
       values (?, ?, ?, ?, ?, null, ?, ?)`,
    )
    insert.run(1, 'root', '2026-01-01T00:00:00.000Z', null, null, NOW, NOW)
    insert.run(2, 'alice', '2026-06-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', 'stop', NOW, NOW)

    const pruned = store.pruneBefore('2026-08-12T00:00:00.000Z')
    expect(pruned).toEqual({ minutes: 1, sessions: 1 })
    expect(
      (db.prepare('select count(*) as n from usage_http_minute').get() as { n: number }).n,
    ).toBe(1)
    const sessions = db.prepare('select user_id from tenant_sessions').all() as { user_id: number }[]
    expect(sessions.map((r) => r.user_id)).toEqual([1])
    db.close()
  })
})
