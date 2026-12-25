/**
 * 空闲回收（Task 8）：固定时钟 + 同形假租户服务（单测）+ 真 TenantService/内存库（集成）。
 *
 * 覆盖：超窗回收、未超窗/恰好等于窗口不动、有活跃 WS 不动、已 stopped 不在扫描列表、
 * 单户失败隔离（失败者在最前，仍未阻断后续）、错误审计一小时去重、不可重入、
 * `lastActiveAt` 与 `updated_at` 取较新者、以及「旧活跃时间 + 刚 ensure」不被误停。
 */

import type { Database } from 'better-sqlite3'
import { expect, test } from 'vitest'
import { AuditLog } from '../src/audit.js'
import { migrate, openDb } from '../src/db.js'
import { IdleReaper } from '../src/runtime/idle-reaper.js'
import { TenantService, type RunningTenant, type TenantStopOptions } from '../src/runtime/tenant-service.js'
import type { TenantHandle, TenantRuntime, TenantSpec } from '../src/runtime/types.js'

const IDLE_MS = 30 * 60 * 1000
const T0 = Date.parse('2026-12-01T00:00:00.000Z')
const IMAGE = 'hundred-artisans-runtime:0.2.2-rc.5'

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

// ---------------------------------------------------------------------------
// 单测：同形假租户服务（只记录 stop 调用，不写审计）
// ---------------------------------------------------------------------------

interface StopCall {
  userId: number
  username: string
  opts: TenantStopOptions | undefined
}

interface SetupOptions {
  /** 该用户的 stopForUser 抛错（带 code，验证只记 code 不记 message）。 */
  failFor?: number
  /** 提供后 stopForUser 会等它放行，用于制造在飞窗口。 */
  gate?: Promise<void>
}

function setup(rows: RunningTenant[], options: SetupOptions = {}) {
  const db = openDb(':memory:')
  migrate(db)

  let nowMs = T0
  const now = (): Date => new Date(nowMs)
  const audit = new AuditLog(db, now)

  let current = rows.map((row) => ({ ...row }))
  const stops: StopCall[] = []
  const tenants = {
    listRunning: (): RunningTenant[] => current.map((row) => ({ ...row })),
    stopForUser: async (
      userId: number,
      username: string,
      opts?: TenantStopOptions,
    ): Promise<void> => {
      stops.push({ userId, username, opts })
      if (options.gate !== undefined) await options.gate
      if (options.failFor === userId) {
        throw Object.assign(new Error('internal detail must not leak'), {
          code: 'tenant_stop_failed',
        })
      }
      current = current.filter((row) => row.userId !== userId)
    },
  }

  const socketCounts = new Map<number, number>()
  const reaper = new IdleReaper({
    tenants,
    audit,
    now,
    idleMs: IDLE_MS,
    activeSockets: (userId) => socketCounts.get(userId) ?? 0,
  })

  return {
    db,
    reaper,
    stops,
    socketCounts,
    advance: (deltaMs: number): void => {
      nowMs += deltaMs
    },
  }
}

interface AuditRow {
  kind: string
  actor_id: number | null
  target: string | null
  detail: Record<string, unknown>
}

function auditRows(db: Database): AuditRow[] {
  const rows = db
    .prepare('select kind, actor_id, target, detail_json from audit_events order by id')
    .all() as Array<{ kind: string; actor_id: number | null; target: string | null; detail_json: string }>
  return rows.map((row) => ({
    kind: row.kind,
    actor_id: row.actor_id,
    target: row.target,
    detail: JSON.parse(row.detail_json) as Record<string, unknown>,
  }))
}

function runningRow(
  userId: number,
  username: string,
  lastActiveAt: string | null,
  updatedAt: string = lastActiveAt ?? iso(T0),
): RunningTenant {
  return { userId, username, lastActiveAt, updatedAt }
}

test('a tenant idle for 31 minutes is stopped through the idle path', async () => {
  const { reaper, stops } = setup([runningRow(1, 'alice', iso(T0 - 31 * 60 * 1000))])

  await expect(reaper.runOnce()).resolves.toBe(1)

  expect(stops).toEqual([{ userId: 1, username: 'alice', opts: { reason: 'idle' } }])
})

test('a tenant idle for 29 minutes is left untouched', async () => {
  const { db, reaper, stops } = setup([runningRow(1, 'alice', iso(T0 - 29 * 60 * 1000))])

  await expect(reaper.runOnce()).resolves.toBe(0)

  expect(stops).toHaveLength(0)
  expect(auditRows(db)).toHaveLength(0)
})

test('a tenant exactly at the idle window is not stopped (strict >)', async () => {
  const { reaper, stops } = setup([runningRow(1, 'alice', iso(T0 - IDLE_MS))])

  await expect(reaper.runOnce()).resolves.toBe(0)

  expect(stops).toHaveLength(0)
})

test('an idle tenant with an open WebSocket is not stopped', async () => {
  const { db, reaper, stops, socketCounts } = setup([
    runningRow(1, 'alice', iso(T0 - 31 * 60 * 1000)),
  ])
  socketCounts.set(1, 1)

  await expect(reaper.runOnce()).resolves.toBe(0)

  expect(stops).toHaveLength(0)
  expect(auditRows(db)).toHaveLength(0)
})

test('a tenant already stopped (absent from listRunning) is never stopped', async () => {
  const { db, reaper, stops } = setup([])

  await expect(reaper.runOnce()).resolves.toBe(0)

  expect(stops).toHaveLength(0)
  expect(auditRows(db)).toHaveLength(0)
})

test('the failing tenant is first yet the following tenant is still stopped', async () => {
  const idleAt = iso(T0 - 31 * 60 * 1000)
  // bob（会失败）排在最前：证明失败后循环继续，而不是断言顺序掩盖问题。
  const { db, reaper, stops } = setup(
    [runningRow(2, 'bob', idleAt), runningRow(1, 'alice', idleAt)],
    { failFor: 2 },
  )

  await expect(reaper.runOnce()).resolves.toBe(1)

  expect(stops.map((call) => call.userId)).toEqual([2, 1])
  const rows = auditRows(db)
  expect(rows.filter((row) => row.kind === 'tenant.error')).toHaveLength(1)

  const error = rows.find((row) => row.kind === 'tenant.error')
  expect(error).toMatchObject({
    actor_id: null,
    target: 'bob',
    detail: { userId: 2, username: 'bob', state: 'running', code: 'tenant_stop_failed' },
  })
  // 绝不落错误 message。
  expect(JSON.stringify(error?.detail)).not.toContain('internal detail')
})

test('repeated failures for one tenant are audited once per hour', async () => {
  const { db, reaper, advance } = setup([runningRow(1, 'alice', iso(T0 - 31 * 60 * 1000))], {
    failFor: 1,
  })

  await expect(reaper.runOnce()).resolves.toBe(0)
  await expect(reaper.runOnce()).resolves.toBe(0)
  expect(auditRows(db).filter((row) => row.kind === 'tenant.error')).toHaveLength(1)

  // 一小时后再次失败 → 允许再记一条。
  advance(60 * 60 * 1000)
  await expect(reaper.runOnce()).resolves.toBe(0)
  expect(auditRows(db).filter((row) => row.kind === 'tenant.error')).toHaveLength(2)
})

test('runOnce is not reentrant: a concurrent call resolves 0 without double-stopping', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const { reaper, stops } = setup([runningRow(1, 'alice', iso(T0 - 31 * 60 * 1000))], { gate })

  const first = reaper.runOnce()
  // 让第一个 runOnce 推进到 stopForUser 的 await gate。
  await Promise.resolve()
  expect(stops).toHaveLength(1)

  await expect(reaper.runOnce()).resolves.toBe(0)
  expect(stops).toHaveLength(1)

  release()
  await expect(first).resolves.toBe(1)
  expect(stops).toHaveLength(1)
})

test('null lastActiveAt falls back to updated_at (newest baseline wins)', async () => {
  const { reaper, stops } = setup([
    runningRow(1, 'alice', null, iso(T0 - 31 * 60 * 1000)),
    runningRow(2, 'bob', null, iso(T0 - 29 * 60 * 1000)),
  ])

  await expect(reaper.runOnce()).resolves.toBe(1)

  expect(stops.map((call) => call.userId)).toEqual([1])
})

test('a fresher updated_at overrides a stale lastActiveAt', async () => {
  // 旧活跃时间 2 小时前，但状态迁移发生在 1 分钟前：不能被当成空闲。
  const { reaper, stops } = setup([
    runningRow(1, 'alice', iso(T0 - 2 * 60 * 60 * 1000), iso(T0 - 60 * 1000)),
  ])

  await expect(reaper.runOnce()).resolves.toBe(0)

  expect(stops).toHaveLength(0)
})

// ---------------------------------------------------------------------------
// 集成：真 TenantService + 内存库 + 假运行时（覆盖真实审计与服务层基线维护）
// ---------------------------------------------------------------------------

class FakeRuntime implements TenantRuntime {
  present: TenantHandle | null = null
  removed = 0

  readonly handle: TenantHandle = {
    containerId: 'cid-1',
    containerName: 'hundred-artisans-u-alice',
    networkName: 'hundred-artisans-u1',
    ipAddress: '10.0.0.2',
    state: 'running',
    skills: '',
    capabilities: '',
    context: '',
    imageCurrent: true,
  }

  async ensure(_spec: TenantSpec): Promise<TenantHandle> {
    this.present = { ...this.handle }
    return { ...this.handle }
  }

  async inspect(_spec: Pick<TenantSpec, 'userId' | 'username'>): Promise<TenantHandle | null> {
    return this.present
  }

  async stop(_userId: number, _username: string): Promise<void> {
    this.present = null
  }

  async remove(_userId: number, _username: string): Promise<void> {
    this.present = null
    this.removed += 1
  }

  async ensureAttached(): Promise<void> {}

  async putArchive(): Promise<void> {}

  async getArchiveFile(): Promise<string | null> {
    return null
  }

  async launchToken(_userId: number, _username: string): Promise<string | null> {
    return null
  }
}

const alice = { id: 1, username: 'alice' }

function insertFixtures(db: Database): void {
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'开发','category')").run()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values " +
      "(1,'alice','Alice',1,'x','2026-01-01',0),(2,'bob','Bob',1,'x','2026-01-01',0)",
  ).run()
}

function realSetup() {
  const db = openDb(':memory:')
  migrate(db)
  insertFixtures(db)

  let nowMs = T0
  const now = (): Date => new Date(nowMs)
  const audit = new AuditLog(db, now)
  const runtime = new FakeRuntime()
  const service = new TenantService({
    db,
    runtime,
    audit,
    now,
    image: IMAGE,
    publicUrlBase: 'https://dsh.example',
    trustedHosts: ['dsh.example'],
  })
  const reaper = new IdleReaper({
    tenants: service,
    audit,
    now,
    idleMs: IDLE_MS,
    activeSockets: () => 0,
  })
  return {
    db,
    reaper,
    service,
    advance: (deltaMs: number): void => {
      nowMs += deltaMs
    },
  }
}

function tenantRow(db: Database, userId: number): { state: string; last_active_at: string | null } {
  return db
    .prepare('select state, last_active_at from tenant_state where user_id = ?')
    .get(userId) as { state: string; last_active_at: string | null }
}

test('integration: a real idle tenant is stopped and audited with tenant.idle_stop (actorId null)', async () => {
  const { db, reaper, service, advance } = realSetup()
  await service.ensureForUser(alice)

  advance(31 * 60 * 1000)
  await expect(reaper.runOnce()).resolves.toBe(1)

  expect(tenantRow(db, alice.id).state).toBe('stopped')
  const events = auditRows(db)
  expect(events.filter((row) => row.kind === 'tenant.idle_stop')).toHaveLength(1)
  expect(events.find((row) => row.kind === 'tenant.idle_stop')).toMatchObject({
    actor_id: null,
    target: 'alice',
    detail: { userId: alice.id, username: 'alice', state: 'stopped' },
  })
})

test('integration: ensure from a stopped row with stale activity is not reaped immediately', async () => {
  const { db, reaper, service } = realSetup()
  const staleAt = iso(T0 - 2 * 60 * 60 * 1000)
  db.prepare(
    `insert into tenant_state (user_id, container_id, state, last_active_at, updated_at)
     values (?, null, 'stopped', ?, ?)`,
  ).run(alice.id, staleAt, staleAt)

  await service.ensureForUser(alice)

  // 迁入 running 必须刷新活跃时间，而不是沿用旧的 last_active_at。
  expect(tenantRow(db, alice.id).last_active_at).toBe(iso(T0))

  await expect(reaper.runOnce()).resolves.toBe(0)
  expect(tenantRow(db, alice.id).state).toBe('running')
})
