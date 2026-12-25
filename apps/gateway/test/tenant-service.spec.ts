/**
 * 租户服务：状态持久化 + 生命周期编排。
 *
 * 全部用内存数据库与假 `TenantRuntime`，不碰 Docker；时间通过 `now` 注入，
 * 以便断言 `markActive` 的 30 秒落库节流。`tenant_state` 的状态写入被就地包装，
 * 用来断言并发 ensure 只写一次 `running`。
 */

import { randomBytes } from 'node:crypto'
import type { Database } from 'better-sqlite3'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AuditLog } from '../src/audit.js'
import { migrate, openDb } from '../src/db.js'
import { ManagedBlockError } from '../src/secrets/managed-files.js'
import { SecretsStore } from '../src/secrets/store.js'
import { capabilitiesFingerprint, skillsFingerprint } from '../src/runtime/docker-runtime.js'
import { buildRolePatch } from '../src/runtime/role-patch.js'
import { resolveSkillsForUser } from '../src/runtime/role-skills.js'
import { ACTIVITY_PERSIST_INTERVAL_MS, ERROR_AUDIT_WINDOW_MS, TenantService } from '../src/runtime/tenant-service.js'
import type { SkillResolution, TenantContext, TenantHandle, TenantRuntime, TenantSpec } from '../src/runtime/types.js'
import type { TenantSessionRecorder } from '../src/usage/types.js'

const SECRETS_KEY_ENV = 'HA_SECRETS_KEY'
let previousSecretsKey: string | undefined

beforeEach(() => {
  previousSecretsKey = process.env[SECRETS_KEY_ENV]
  process.env[SECRETS_KEY_ENV] = randomBytes(32).toString('base64')
})

afterEach(() => {
  if (previousSecretsKey === undefined) delete process.env[SECRETS_KEY_ENV]
  else process.env[SECRETS_KEY_ENV] = previousSecretsKey
})

const IMAGE = 'hundred-artisans-runtime:0.2.2-rc.5'
const PUBLIC_URL_BASE = 'https://dsh.example'
const TRUSTED_HOSTS = ['dsh.example']
const T0 = '2026-12-01T00:00:00.000Z'

const alice = { id: 1, username: 'alice' }
const bob = { id: 2, username: 'bob' }

function createClock(start: string = T0) {
  let ms = Date.parse(start)
  return {
    now: (): Date => new Date(ms),
    advance: (deltaMs: number): void => {
      ms += deltaMs
    },
  }
}

class FakeRuntime implements TenantRuntime {
  readonly calls: string[] = []
  spec: TenantSpec | null = null
  /** `inspect` 的返回值；ensure/stop 会相应更新它，测试也可直接改写以模拟漂移。 */
  present: TenantHandle | null = null
  ensureError: unknown = null
  inspectError: unknown = null
  removeError: unknown = null
  /** 非 null 时 ensure 会等它放行，用来制造并发窗口。 */
  ensureGate: Promise<void> | null = null
  onEnsure: (() => void) | null = null
  onStop: (() => void) | null = null
  readonly stopped: Array<{ userId: number; username: string }> = []
  /** 按绝对路径模拟容器内已有文件；缺失的文件按 Docker 404 处理（返回 null）。 */
  readonly existingFiles = new Map<string, string>()
  readonly archives: Array<{ containerName: string; path: string; tar: Buffer }> = []
  readonly archiveReads: string[] = []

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

  async ensure(spec: TenantSpec): Promise<TenantHandle> {
    this.calls.push('ensure')
    this.spec = spec
    this.onEnsure?.()
    if (this.ensureGate !== null) await this.ensureGate
    if (this.ensureError !== null) throw this.ensureError
    const handle = {
      ...this.handle,
      skills: skillsFingerprint(spec.skills),
      capabilities: capabilitiesFingerprint(spec.rolePatchYaml),
      context: spec.context?.fingerprint ?? '',
    }
    this.present = handle
    return { ...handle }
  }

  async putArchive(containerName: string, path: string, tar: Buffer): Promise<void> {
    this.calls.push('putArchive')
    this.archives.push({ containerName, path, tar })
  }

  async getArchiveFile(_containerName: string, path: string): Promise<string | null> {
    this.calls.push('getArchiveFile')
    this.archiveReads.push(path)
    return this.existingFiles.get(path) ?? null
  }

  async inspect(spec: Pick<TenantSpec, 'userId' | 'username'>): Promise<TenantHandle | null> {
    this.calls.push('inspect')
    void spec
    if (this.inspectError !== null) throw this.inspectError
    return this.present
  }

  async stop(userId: number, username: string): Promise<void> {
    this.calls.push('stop')
    this.stopped.push({ userId, username })
    this.present = null
    this.onStop?.()
  }

  async remove(userId: number, username: string): Promise<void> {
    this.calls.push('remove')
    if (this.removeError !== null) throw this.removeError
    this.stopped.push({ userId, username })
  }

  async ensureAttached(): Promise<void> {
    this.calls.push('ensureAttached')
  }

  async launchToken(_userId: number, _username: string): Promise<string | null> {
    return null
  }
}

interface MutableStatement {
  run: (...args: unknown[]) => { changes: number }
}
interface MutableDatabase {
  prepare: (sql: string) => MutableStatement
}

/** 包装 `tenant_state` 的状态 upsert，记录每次写入的状态（第三个绑定参数）。 */
function instrumentStateWrites(db: Database): string[] {
  const transitions: string[] = []
  const originalPrepare = db.prepare.bind(db) as unknown as (sql: string) => MutableStatement
  ;(db as unknown as MutableDatabase).prepare = (sql: string): MutableStatement => {
    const statement = originalPrepare(sql)
    if (!sql.includes('on conflict(user_id)')) return statement
    const originalRun = statement.run.bind(statement)
    statement.run = (...args: unknown[]) => {
      transitions.push(String(args[2]))
      return originalRun(...args)
    }
    return statement
  }
  return transitions
}

function insertFixtures(db: Database): void {
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'开发','category')").run()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values " +
      "(1,'alice','Alice',1,'x','2026-01-01',0),(2,'bob','Bob',1,'x','2026-01-01',0)",
  ).run()
}

interface SetupOptions {
  publicUrlBase?: string
  /** 未提供时等价于没有 skill。 */
  skills?: string[]
  /** 提供时构造真实 SecretsStore（数据库已 migrate，含 user_secrets）。 */
  withSecrets?: boolean
  /** 自定义 resolveSkills 返回值（用于模拟未知用户、解析失败等）。 */
  resolveSkills?: (userId: number) => SkillResolution
  /** 自定义分层上下文合成（用于断言 context 透传与指纹重建）。 */
  resolveContext?: (userId: number, roleId: number | null) => TenantContext | undefined
  /** 团队只读 DB 口令；断言透传进 TenantSpec。 */
  dbqPass?: string
  /** 用量账本记录器；断言生命周期事件与吞错行为。 */
  usage?: TenantSessionRecorder
}

function setup(options: SetupOptions = {}) {
  const db = openDb(':memory:')
  migrate(db)
  insertFixtures(db)
  const transitions = instrumentStateWrites(db)
  const clock = createClock()
  const runtime = new FakeRuntime()
  const audit = new AuditLog(db, clock.now)
  const secrets = options.withSecrets === true ? new SecretsStore(db) : null
  const service = new TenantService({
    db,
    runtime,
    audit,
    now: clock.now,
    image: IMAGE,
    publicUrlBase: options.publicUrlBase ?? PUBLIC_URL_BASE,
    trustedHosts: TRUSTED_HOSTS,
    dbqPass: options.dbqPass,
    resolveSkills: options.resolveSkills ?? (() => ({ ok: true, skills: options.skills ?? [] })),
    ...(options.resolveContext === undefined ? {} : { resolveContext: options.resolveContext }),
    secrets,
    ...(options.usage === undefined ? {} : { usage: options.usage }),
  })
  return { db, clock, runtime, service, transitions, secrets }
}

/** 读取 USTAR 归档里的普通文件（只用于断言写的路径/内容）。 */
function tarEntries(tar: Buffer): Map<string, string> {
  const readString = (block: Buffer, offset: number, length: number): string => {
    const raw = block.subarray(offset, offset + length)
    const end = raw.indexOf(0)
    return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8')
  }
  const entries = new Map<string, string>()
  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const name = readString(header, 0, 100)
    const prefix = readString(header, 345, 155)
    const size = parseInt(readString(header, 124, 12).trim(), 8)
    const type = header[156]
    const path = prefix === '' ? name : `${prefix}/${name}`
    if (type === 0x30 || type === 0x00) {
      entries.set(path, tar.subarray(offset + 512, offset + 512 + size).toString('utf8'))
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return entries
}

/** 与 buildManagedFiles 的六个 kind 对应的代表性托管路径。 */
function seedAllSecrets(secrets: SecretsStore, userId: number): void {
  secrets.set(userId, 'gitlab-pat', 'fake-gitlab-pat')
  secrets.set(userId, 'gitlab-ssh-key', '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n')
  secrets.set(userId, 'oag-pat', 'fake-oag-pat')
  secrets.set(userId, 'mail-authcode', 'fake-authcode')
  secrets.set(userId, 'tencent-meeting-token', 'fake-meeting-token')
  secrets.set(userId, 'deploy-env', 'FAKE_ENV=1\n')
}

function auditKinds(db: Database): string[] {
  return (db.prepare('select kind from audit_events order by id').all() as { kind: string }[]).map(
    (row) => row.kind,
  )
}

function auditRows(db: Database): Array<{ actor_id: number | null; detail: Record<string, unknown> }> {
  const rows = db
    .prepare('select actor_id, detail_json from audit_events order by id')
    .all() as Array<{ actor_id: number | null; detail_json: string }>
  return rows.map((row) => ({
    actor_id: row.actor_id,
    detail: JSON.parse(row.detail_json) as Record<string, unknown>,
  }))
}

function auditDetails(db: Database): Array<Record<string, unknown>> {
  return auditRows(db).map((row) => row.detail)
}

function rowLastActive(db: Database, userId: number): string | null {
  const row = db.prepare('select last_active_at from tenant_state where user_id = ?').get(userId) as
    | { last_active_at: string | null }
    | undefined
  return row?.last_active_at ?? null
}

function tenantRowCount(db: Database): number {
  return (db.prepare('select count(*) as count from tenant_state').get() as { count: number }).count
}

/**
 * 独立计算「alpha + workspace-write」角色能力的期望指纹。
 * patch 由产品函数生成，但不读取被测的 `runtime.spec`，避免拿被测输出验证自身。
 */
function roleCapabilitiesFingerprint(roleName = '后端开发'): string {
  const yaml = buildRolePatch({
    capabilities: { skills: ['alpha'], sandboxMode: 'workspace-write' },
    roleId: 7,
    roleName,
  })
  expect(yaml).toBeTypeOf('string')
  const fingerprint = capabilitiesFingerprint(yaml ?? undefined)
  expect(fingerprint).toMatch(/^[0-9a-f]{16}$/)
  return fingerprint
}

test('first ensure writes starting then running and audits tenant.start once', async () => {
  const { db, clock, runtime, service, transitions } = setup()
  let stateDuringEnsure: unknown = null
  runtime.onEnsure = () => {
    stateDuringEnsure = service.statusFor(alice.id).state
  }

  const handle = await service.ensureForUser(alice)

  expect(stateDuringEnsure).toBe('starting')
  expect(handle).toMatchObject({ containerId: 'cid-1', state: 'running' })
  expect(service.statusFor(alice.id)).toEqual({
    state: 'running',
    containerId: 'cid-1',
    lastActiveAt: clock.now().toISOString(),
  })
  expect(runtime.spec).toEqual({
    userId: 1,
    username: 'alice',
    image: IMAGE,
    publicUrl: `${PUBLIC_URL_BASE}/t/alice`,
    trustedHosts: TRUSTED_HOSTS,
    skills: [],
  })
  expect(transitions).toEqual(['starting', 'running'])
  expect(auditKinds(db)).toEqual(['tenant.start'])
  expect(auditDetails(db)[0]).toEqual({ userId: 1, username: 'alice', state: 'running' })
  // M2：进入 running 后必须有可用的活跃基线（无需等待第一次请求）。
  expect(rowLastActive(db, alice.id)).toBe(clock.now().toISOString())
})

test('publicUrlBase trailing slash is stripped', async () => {
  const { runtime, service } = setup({ publicUrlBase: `${PUBLIC_URL_BASE}/` })
  await service.ensureForUser(alice)
  expect(runtime.spec?.publicUrl).toBe(`${PUBLIC_URL_BASE}/t/alice`)
})

test('team read-only DB password flows into the TenantSpec only when configured', async () => {
  const unset = setup()
  await unset.service.ensureForUser(alice)
  // 严格相等：未配置时不能出现 dbqPass 键（空串同样视为未配置）。
  expect(unset.runtime.spec).not.toHaveProperty('dbqPass')

  const configured = setup({ dbqPass: 'ro-db-pass' })
  await configured.service.ensureForUser(alice)
  expect(configured.runtime.spec?.dbqPass).toBe('ro-db-pass')
})

test('a second ensure while running returns the handle without restarting or re-auditing', async () => {
  const { db, runtime, service } = setup()
  await service.ensureForUser(alice)
  runtime.calls.length = 0

  const handle = await service.ensureForUser(alice)

  expect(handle).toMatchObject({ containerId: 'cid-1', state: 'running' })
  expect(service.statusFor(alice.id).state).toBe('running')
  // running 快路径仍要补一次「网关已接入租户网络」（网关容器可能被重建过）。
  expect(runtime.calls).toEqual(['inspect', 'ensureAttached'])
  expect(auditKinds(db)).toEqual(['tenant.start'])
})

test('concurrent ensures share one execution: one tenant.start and one running write', async () => {
  const { db, runtime, service, transitions } = setup()
  let release!: () => void
  runtime.ensureGate = new Promise<void>((resolve) => {
    release = resolve
  })

  const first = service.ensureForUser(alice)
  const second = service.ensureForUser(alice)
  release()
  const [a, b] = await Promise.all([first, second])

  expect(a).toEqual(b)
  expect(runtime.calls.filter((call) => call === 'ensure')).toHaveLength(1)
  expect(transitions).toEqual(['starting', 'running'])
  expect(auditKinds(db)).toEqual(['tenant.start'])
  expect(service.statusFor(alice.id).state).toBe('running')
})

test('concurrent failures reject all callers with exactly one tenant.error', async () => {
  const { db, runtime, service, transitions } = setup()
  let release!: () => void
  runtime.ensureGate = new Promise<void>((resolve) => {
    release = resolve
  })
  runtime.ensureError = Object.assign(new Error('boom'), { code: 'tenant_start_timeout' })

  const first = service.ensureForUser(alice)
  const second = service.ensureForUser(alice)
  release()
  const results = await Promise.allSettled([first, second])

  expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
  expect(runtime.calls.filter((call) => call === 'ensure')).toHaveLength(1)
  expect(transitions).toEqual(['starting', 'error'])
  expect(auditKinds(db)).toEqual(['tenant.error'])
  expect(service.statusFor(alice.id).state).toBe('error')
})

test('restart queues behind an in-flight ensure and still performs a real stop and restart', async () => {
  const { db, runtime, service } = setup()
  let release!: () => void
  runtime.ensureGate = new Promise<void>((resolve) => {
    release = resolve
  })

  const start = service.ensureForUser(alice)
  const restart = service.restartForUser(alice, 7)
  release()
  const [started, restarted] = await Promise.all([start, restart])

  expect(started.state).toBe('running')
  expect(restarted.state).toBe('running')
  // ensure 先完成，restart 排队后真正执行 stop + ensure。
  expect(runtime.calls).toEqual(['ensure', 'stop', 'ensure'])
  expect(auditKinds(db)).toEqual(['tenant.start', 'tenant.restart'])
  expect(auditRows(db)[1].actor_id).toBe(7)
  expect(service.statusFor(alice.id).state).toBe('running')
})

test('stop queues behind an in-flight ensure and is not undone by it', async () => {
  const { db, runtime, service } = setup()
  let release!: () => void
  runtime.ensureGate = new Promise<void>((resolve) => {
    release = resolve
  })

  const start = service.ensureForUser(alice)
  const stop = service.stopForUser(alice.id, alice.username, { reason: 'manual', actorId: 3 })
  release()
  await Promise.all([start, stop])

  expect(service.statusFor(alice.id).state).toBe('stopped')
  expect(runtime.calls).toEqual(['ensure', 'stop'])
  expect(auditKinds(db)).toEqual(['tenant.start', 'tenant.stop'])
  expect(auditRows(db)[1].actor_id).toBe(3)
})

test('restart racing restart runs one stop and records one tenant.restart', async () => {
  const { db, runtime, service } = setup()
  await service.ensureForUser(alice)
  runtime.calls.length = 0

  let release!: () => void
  runtime.ensureGate = new Promise<void>((resolve) => {
    release = resolve
  })
  let sawStop!: () => void
  const stoppedOnce = new Promise<void>((resolve) => {
    sawStop = resolve
  })
  runtime.onStop = sawStop

  const first = service.restartForUser(alice, 7)
  await stoppedOnce
  const second = service.restartForUser(alice, 9)
  release()
  const [a, b] = await Promise.all([first, second])

  expect(a).toEqual(b)
  expect(runtime.calls).toEqual(['stop', 'ensure'])
  expect(auditKinds(db)).toEqual(['tenant.start', 'tenant.restart'])
  expect(auditRows(db)[1].actor_id).toBe(7)
  expect(service.statusFor(alice.id).state).toBe('running')
})

test('runtime failure records state=error with exactly one audit carrying the code, then recovers', async () => {
  const { db, runtime, service } = setup()
  const message = 'upstream said 10.9.9.9 and other detail'
  runtime.ensureError = Object.assign(new Error(message), { code: 'tenant_start_timeout' })

  await expect(service.ensureForUser(alice)).rejects.toThrow(message)

  expect(service.statusFor(alice.id)).toEqual({
    state: 'error',
    containerId: null,
    lastActiveAt: null,
  })
  expect(auditKinds(db)).toEqual(['tenant.error'])
  expect(auditDetails(db)[0]).toEqual({
    userId: 1,
    username: 'alice',
    state: 'error',
    code: 'tenant_start_timeout',
  })
  // 错误消息（可能含上游文本/IP）绝不落审计。
  const serialized = JSON.stringify(db.prepare('select * from audit_events').all())
  expect(serialized).not.toContain('10.9.9.9')
  expect(serialized).not.toContain('upstream said')

  runtime.ensureError = null
  const handle = await service.ensureForUser(alice)

  expect(handle.state).toBe('running')
  expect(service.statusFor(alice.id).state).toBe('running')
  expect(auditKinds(db)).toEqual(['tenant.error', 'tenant.start'])
})

test('repeated ensure failures audit tenant.error at most once per window, then again after it', async () => {
  const { db, clock, runtime, service, transitions } = setup()
  runtime.ensureError = new Error('boom')

  // 入口 503 页每 2 秒刷新：窗口内反复失败只能写一条审计，但状态每次都要落库。
  await expect(service.ensureForUser(alice)).rejects.toThrow('boom')
  await expect(service.ensureForUser(alice)).rejects.toThrow('boom')
  clock.advance(ERROR_AUDIT_WINDOW_MS - 1)
  await expect(service.ensureForUser(alice)).rejects.toThrow('boom')

  expect(auditKinds(db)).toEqual(['tenant.error'])
  expect(transitions.filter((state) => state === 'error')).toHaveLength(3)
  expect(service.statusFor(alice.id).state).toBe('error')

  // 窗口过去后允许再记一条。
  clock.advance(1)
  await expect(service.ensureForUser(alice)).rejects.toThrow('boom')
  expect(auditKinds(db)).toEqual(['tenant.error', 'tenant.error'])

  // 一次成功会重置窗口：紧随其后的失败立即重新记录。
  runtime.ensureError = null
  await service.ensureForUser(alice)
  runtime.inspectError = new Error('boom again')
  await expect(service.ensureForUser(alice)).rejects.toThrow('boom again')
  expect(auditKinds(db)).toEqual([
    'tenant.error',
    'tenant.error',
    'tenant.start',
    'tenant.error',
  ])
})

test('an error without a code audits no code field and keeps the known container id', async () => {
  const { db, clock, runtime, service } = setup()
  await service.ensureForUser(alice)

  // 运行中但 inspect 无 IP：视为不可用，走完整 ensure；此时强制失败。
  runtime.present = { ...runtime.handle, ipAddress: '' }
  runtime.ensureError = new Error('boom')

  await expect(service.ensureForUser(alice)).rejects.toThrow('boom')

  expect(service.statusFor(alice.id)).toEqual({
    state: 'error',
    containerId: 'cid-1',
    lastActiveAt: clock.now().toISOString(),
  })
  const errorDetail = auditDetails(db).at(-1)!
  expect(errorDetail).toEqual({ userId: 1, username: 'alice', state: 'error' })
  expect(auditKinds(db)).toEqual(['tenant.start', 'tenant.error'])
})

test('a failing inspect on the running fast-path also lands in error with one audit', async () => {
  const { db, clock, runtime, service } = setup()
  await service.ensureForUser(alice)

  runtime.inspectError = Object.assign(new Error('proxy unavailable'), { code: 'docker_unavailable' })
  await expect(service.ensureForUser(alice)).rejects.toThrow('proxy unavailable')

  expect(service.statusFor(alice.id)).toEqual({
    state: 'error',
    containerId: 'cid-1',
    lastActiveAt: clock.now().toISOString(),
  })
  expect(auditKinds(db)).toEqual(['tenant.start', 'tenant.error'])
  expect(auditDetails(db).at(-1)).toEqual({
    userId: 1,
    username: 'alice',
    state: 'error',
    code: 'docker_unavailable',
  })
})

test('markActive is immediately visible but persists at most once per 30 seconds', async () => {
  const { db, clock, service } = setup()
  await service.ensureForUser(alice)

  const t0 = clock.now().toISOString()
  service.markActive(alice.id)
  expect(service.statusFor(alice.id).lastActiveAt).toBe(t0)
  expect(rowLastActive(db, alice.id)).toBe(t0)

  clock.advance(10_000)
  const t10 = clock.now().toISOString()
  service.markActive(alice.id)
  expect(service.statusFor(alice.id).lastActiveAt).toBe(t10)
  expect(rowLastActive(db, alice.id)).toBe(t0)

  clock.advance(ACTIVITY_PERSIST_INTERVAL_MS)
  const t40 = clock.now().toISOString()
  service.markActive(alice.id)
  expect(service.statusFor(alice.id).lastActiveAt).toBe(t40)
  expect(rowLastActive(db, alice.id)).toBe(t40)
})

test('markActive for a user without a tenant row creates nothing and does not consume the throttle baseline', async () => {
  const { clock, db, service } = setup()

  service.markActive(bob.id)
  expect(tenantRowCount(db)).toBe(0)
  expect(service.statusFor(bob.id)).toEqual({
    state: 'absent',
    containerId: null,
    lastActiveAt: null,
  })

  await service.ensureForUser(bob)
  clock.advance(1_000)
  const t1 = clock.now().toISOString()
  service.markActive(bob.id)
  // 若未知用户那次 markActive 占用了基线，这次会被静默跳过。
  expect(rowLastActive(db, bob.id)).toBe(t1)
})

test('statusFor drops the in-memory activity once the user row is gone', async () => {
  const { db, clock, service } = setup()
  await service.ensureForUser(alice)
  clock.advance(5_000)
  service.markActive(alice.id)
  expect(service.statusFor(alice.id).lastActiveAt).toBe(clock.now().toISOString())

  db.prepare('delete from users where id = ?').run(alice.id)

  expect(service.statusFor(alice.id)).toEqual({
    state: 'absent',
    containerId: null,
    lastActiveAt: null,
  })
})

test('stopForUser audits tenant.stop for manual and tenant.idle_stop for idle', async () => {
  const { db, runtime, service } = setup()
  await service.ensureForUser(alice)

  await service.stopForUser(alice.id, alice.username)
  expect(runtime.stopped).toEqual([{ userId: 1, username: 'alice' }])
  expect(service.statusFor(alice.id)).toMatchObject({ state: 'stopped', containerId: 'cid-1' })

  await service.ensureForUser(alice)
  await service.stopForUser(alice.id, alice.username, { reason: 'idle' })
  expect(service.statusFor(alice.id).state).toBe('stopped')

  expect(auditKinds(db)).toEqual(['tenant.start', 'tenant.stop', 'tenant.start', 'tenant.idle_stop'])
})

test('stop/restart record the operator id; idle stops are system events', async () => {
  const { db, service } = setup()
  await service.ensureForUser(alice)

  await service.stopForUser(alice.id, alice.username, { reason: 'manual', actorId: 7 })
  await service.ensureForUser(alice)
  await service.stopForUser(alice.id, alice.username, { reason: 'idle' })
  await service.ensureForUser(alice)
  await service.restartForUser(alice, 7)

  const rows = auditRows(db)
  // start 由代理/系统触发为 null；manual stop 与管理端 restart 记操作者 id；idle 回收为 null。
  expect(rows.map((row) => row.actor_id)).toEqual([null, 7, null, null, null, 7])
  expect(auditKinds(db)).toEqual([
    'tenant.start',
    'tenant.stop',
    'tenant.start',
    'tenant.idle_stop',
    'tenant.start',
    'tenant.restart',
  ])
})

test('restartForUser stops then ensures and ends running with a single tenant.restart audit', async () => {
  const { db, runtime, service } = setup()
  await service.ensureForUser(alice)
  runtime.calls.length = 0

  const handle = await service.restartForUser(alice)

  expect(handle.state).toBe('running')
  expect(service.statusFor(alice.id)).toMatchObject({ state: 'running', containerId: 'cid-1' })
  expect(runtime.stopped).toEqual([{ userId: 1, username: 'alice' }])
  expect(runtime.calls).toEqual(['stop', 'ensure'])
  expect(auditKinds(db)).toEqual(['tenant.start', 'tenant.restart'])
})

test('restart refreshes last_active_at to now for a fresh idle window', async () => {
  const { clock, db, service } = setup()
  await service.ensureForUser(alice)
  const baseline = rowLastActive(db, alice.id)

  clock.advance(5_000)
  await service.restartForUser(alice)

  const refreshed = rowLastActive(db, alice.id)
  expect(refreshed).toBe(clock.now().toISOString())
  expect(refreshed).not.toBe(baseline)
})

test('statusFor returns absent with nulls when no tenant state exists', () => {
  const { service } = setup()

  expect(service.statusFor(2)).toEqual({ state: 'absent', containerId: null, lastActiveAt: null })
  expect(service.statusFor(999)).toEqual({ state: 'absent', containerId: null, lastActiveAt: null })
})

test('deleting the user cascades away the tenant state row', async () => {
  const { db, service } = setup()
  await service.ensureForUser(alice)

  db.prepare('delete from users where id = ?').run(alice.id)

  expect(tenantRowCount(db)).toBe(0)
  expect(service.statusFor(alice.id)).toEqual({
    state: 'absent',
    containerId: null,
    lastActiveAt: null,
  })
})

// ---------------------------------------------------------------------------
// 角色 skill 下发与个人凭据写入
// ---------------------------------------------------------------------------

test('ensure passes resolveSkills output to the runtime, sorted and deduplicated', async () => {
  const { runtime, service } = setup({ resolveSkills: () => ({ ok: true, skills: ['beta', 'alpha', 'alpha'] }) })

  await service.ensureForUser(alice)

  expect(runtime.spec?.skills).toEqual(['alpha', 'beta'])
  // 未解析出角色名时不带该字段（容器里也就没有 HA_ROLE_NAME）。
  expect(runtime.spec?.roleName).toBeUndefined()
})

test('ensure forwards the resolved role name to the runtime spec', async () => {
  const { runtime, service } = setup({
    resolveSkills: () => ({ ok: true, skills: ['alpha'], roleName: '后端开发' }),
  })

  await service.ensureForUser(alice)

  expect(runtime.spec?.roleName).toBe('后端开发')
})

test('ensure builds a role patch from capabilities and forwards it to the runtime spec', async () => {
  const { runtime, service } = setup({
    resolveSkills: () => ({
      ok: true,
      skills: ['alpha'],
      roleId: 7,
      roleName: '后端开发',
      capabilities: { skills: ['alpha'], sandboxMode: 'workspace-write', shell: true },
    }),
  })

  await service.ensureForUser(alice)

  const yaml = runtime.spec?.rolePatchYaml
  expect(yaml).toBeTypeOf('string')
  expect(yaml).toContain('default: "role-7"')
  expect(yaml).toContain('mode: "workspace-write"')
  expect(yaml).toContain('@deepseek-ai/dsh-tool-bash')
})

test('ensure omits the role patch when capabilities have no enforceable fields', async () => {
  const { runtime, service } = setup({
    resolveSkills: () => ({
      ok: true,
      skills: ['alpha'],
      roleId: 7,
      capabilities: { skills: ['alpha'] },
    }),
  })

  await service.ensureForUser(alice)

  expect(runtime.spec?.rolePatchYaml).toBeUndefined()
})

test('ensure does not build a role patch without both capabilities and roleId', async () => {
  const { runtime, service } = setup({
    resolveSkills: () => ({
      ok: true,
      skills: ['alpha'],
      capabilities: { sandboxMode: 'read-only' },
    }),
  })

  await service.ensureForUser(alice)

  expect(runtime.spec?.rolePatchYaml).toBeUndefined()
})

test('ensure writes every managed credential file once after the container is created', async () => {
  const { runtime, service, secrets } = setup({ withSecrets: true })
  seedAllSecrets(secrets!, alice.id)

  await service.ensureForUser(alice)

  expect(runtime.calls.filter((call) => call === 'putArchive')).toHaveLength(1)
  expect(runtime.archives[0]).toMatchObject({
    containerName: 'hundred-artisans-u-alice',
    path: '/home/artisan',
  })
  const entries = tarEntries(runtime.archives[0]!.tar)
  expect([...entries.keys()]).toEqual(
    expect.arrayContaining([
      '.git-credentials',
      '.gitconfig',
      '.ssh/hundred-artisans',
      '.ssh/config',
      '.ssh/known_hosts',
      '.oag-token',
      '.config/hundred-artisans/mail.env',
      '.config/hundred-artisans/tencent-meeting.token',
      '.enterprise-deploy.env',
    ]),
  )
  // 值确实按 kind 落到了对应文件。
  expect(entries.get('.oag-token')).toContain('fake-oag-pat')
  expect(entries.get('.git-credentials')).toContain('fake-gitlab-pat')
  expect(entries.get('.config/hundred-artisans/mail.env')).toContain('fake-authcode')
  expect(entries.get('.config/hundred-artisans/tencent-meeting.token')).toBe('fake-meeting-token\n')
  expect(entries.get('.enterprise-deploy.env')).toBe('FAKE_ENV=1\n')
  expect(entries.get('.ssh/hundred-artisans')).toContain('BEGIN OPENSSH PRIVATE KEY')
})

test('applySecretsForUser is a no-op when the tenant container is absent', async () => {
  const { runtime, service, secrets } = setup({ withSecrets: true })
  seedAllSecrets(secrets!, alice.id)
  runtime.present = null

  await expect(service.applySecretsForUser(alice.id)).resolves.toBeUndefined()

  expect(runtime.calls).toEqual(['inspect'])
  expect(runtime.archives).toHaveLength(0)
})

test('applySecretsForUser preserves existing user .gitconfig content around the managed block', async () => {
  const { runtime, service, secrets } = setup({ withSecrets: true })
  secrets!.set(alice.id, 'gitlab-pat', 'fake-gitlab-pat')
  runtime.present = { ...runtime.handle }
  runtime.existingFiles.set('/home/artisan/.gitconfig', '[user]\n\tname = Alice\n')

  await service.applySecretsForUser(alice.id)

  const entries = tarEntries(runtime.archives[0]!.tar)
  const gitconfig = entries.get('.gitconfig') ?? ''
  expect(gitconfig).toContain('[user]\n\tname = Alice\n')
  expect(gitconfig).toContain('# hundred-artisans managed begin')
  expect(gitconfig).toContain('[credential]')
})

test('corrupt managed markers make applySecretsForUser throw and skip putArchive', async () => {
  const { runtime, service, secrets } = setup({ withSecrets: true })
  secrets!.set(alice.id, 'gitlab-pat', 'fake-gitlab-pat')
  runtime.present = { ...runtime.handle }
  runtime.existingFiles.set('/home/artisan/.gitconfig', '# hundred-artisans managed begin\n')

  await expect(service.applySecretsForUser(alice.id)).rejects.toBeInstanceOf(ManagedBlockError)

  expect(runtime.calls).not.toContain('putArchive')
  expect(runtime.archives).toHaveLength(0)
})

test('an apply failure during ensure is audited as secrets_apply_failed but never fails startup', async () => {
  const { db, runtime, service, secrets } = setup({ withSecrets: true })
  seedAllSecrets(secrets!, alice.id)
  runtime.existingFiles.set('/home/artisan/.gitconfig', '# hundred-artisans managed end\n')

  const handle = await service.ensureForUser(alice)

  expect(handle.state).toBe('running')
  expect(service.statusFor(alice.id).state).toBe('running')
  expect(auditKinds(db)).toEqual(['tenant.error', 'tenant.start'])
  expect(auditDetails(db)[0]).toEqual({
    userId: 1,
    username: 'alice',
    state: 'error',
    code: 'secrets_apply_failed',
  })
})

test('deleting the last credential rewrites the managed files empty (revocation)', async () => {
  const { runtime, service, secrets } = setup({ withSecrets: true })
  secrets!.set(alice.id, 'gitlab-pat', 'fake-gitlab-pat')

  await service.ensureForUser(alice)
  expect(runtime.archives).toHaveLength(1)
  expect(tarEntries(runtime.archives[0]!.tar).get('.git-credentials')).toContain(
    'fake-gitlab-pat',
  )

  secrets!.delete(alice.id, 'gitlab-pat')
  runtime.archives.length = 0

  await service.applySecretsForUser(alice.id)

  expect(runtime.archives).toHaveLength(1)
  const entries = tarEntries(runtime.archives[0]!.tar)
  // 最后一个凭据被删除后，所有托管文件都必须被写成空内容，不能残留旧值。
  expect(entries.get('.git-credentials')).toBe('')
  expect(entries.get('.oag-token')).toBe('')
  expect(entries.get('.ssh/hundred-artisans')).toBe('')
  expect(entries.get('.config/hundred-artisans/mail.env')).toBe('')
  expect(entries.get('.enterprise-deploy.env')).toBe('')
  for (const content of entries.values()) {
    expect(content).not.toContain('fake-gitlab-pat')
  }
})

test('a healthy running fast path does not re-apply credentials', async () => {
  const { runtime, service, secrets } = setup({ withSecrets: true })
  seedAllSecrets(secrets!, alice.id)
  await service.ensureForUser(alice)
  expect(runtime.archives).toHaveLength(1)

  runtime.calls.length = 0
  runtime.archives.length = 0

  await service.ensureForUser(alice)

  expect(runtime.calls).toEqual(['inspect', 'ensureAttached'])
  expect(runtime.archives).toHaveLength(0)
})

test('all merge-managed files are read back before merging', async () => {
  const { runtime, service, secrets } = setup({ withSecrets: true })
  seedAllSecrets(secrets!, alice.id)
  runtime.present = { ...runtime.handle }

  await service.applySecretsForUser(alice.id)

  expect(runtime.archiveReads).toEqual([
    '/home/artisan/.git-credentials',
    '/home/artisan/.gitconfig',
    '/home/artisan/.ssh/config',
    '/home/artisan/.ssh/known_hosts',
  ])
})

test('apply preserves pre-existing third-party credential and known_hosts lines', async () => {
  const { runtime, service, secrets } = setup({ withSecrets: true })
  secrets!.set(alice.id, 'gitlab-pat', '{{FAKE_NEW_PAT}}')
  secrets!.set(alice.id, 'gitlab-ssh-key', '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n')
  runtime.present = { ...runtime.handle }
  runtime.existingFiles.set(
    '/home/artisan/.git-credentials',
    'https://user:{{FAKE_GITHUB_TOKEN}}@github.com\nhttps://oauth2:{{FAKE_OLD_PAT}}@git.example.com\n',
  )
  runtime.existingFiles.set(
    '/home/artisan/.ssh/known_hosts',
    'example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample\ngit.example.com ssh-ed25519 oldkey\n',
  )

  await service.applySecretsForUser(alice.id)

  const entries = tarEntries(runtime.archives[0]!.tar)
  const credentials = entries.get('.git-credentials') ?? ''
  expect(credentials).toContain('https://user:{{FAKE_GITHUB_TOKEN}}@github.com')
  expect(credentials).toContain('https://oauth2:{{FAKE_NEW_PAT}}@git.example.com')
  expect(credentials).not.toContain('{{FAKE_OLD_PAT}}')
  expect(credentials.match(/@git\.example\.com/g)).toHaveLength(1)

  const knownHosts = entries.get('.ssh/known_hosts') ?? ''
  expect(knownHosts).toContain('example.com ssh-ed25519')
  expect(knownHosts).not.toContain('oldkey')
  expect(knownHosts.split('\n').filter((line) => line.startsWith('git.example.com '))).toHaveLength(1)
})

test('ensure without secrets preserves pre-existing user credential files', async () => {
  const { runtime, service } = setup({ withSecrets: true })
  runtime.existingFiles.set(
    '/home/artisan/.git-credentials',
    'https://user:{{FAKE_GITHUB_TOKEN}}@github.com\n',
  )
  runtime.existingFiles.set(
    '/home/artisan/.ssh/known_hosts',
    'example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample\n',
  )

  await service.ensureForUser(alice)

  const entries = tarEntries(runtime.archives[0]!.tar)
  expect(entries.get('.git-credentials')).toBe('https://user:{{FAKE_GITHUB_TOKEN}}@github.com\n')
  expect(entries.get('.ssh/known_hosts')).toBe(
    'example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample\n',
  )
})

test('resolveSkillsForUser resolves inherited skills, all admin skills and [] for unknown users', () => {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin')").run()
  db.prepare("insert into roles(id,parent_id,name,kind) values (2,1,'开发','subrole')").run()
  db.prepare(
    `insert into role_capabilities(role_id, capabilities_json) values
       (1, '{"skills":["delta","alpha","charlie","bravo","echo"]}')`,
  ).run()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values " +
      "(1,'root','Root',1,'x','2026-01-01',0),(2,'dev','Dev',2,'x','2026-01-01',0)",
  ).run()

  expect(resolveSkillsForUser(db, 1)).toEqual({
    ok: true,
    skills: ['alpha', 'bravo', 'charlie', 'delta', 'echo'],
    capabilities: { skills: ['delta', 'alpha', 'charlie', 'bravo', 'echo'] },
    roleId: 1,
    roleName: '管理员',
  })
  // 子角色没有自己的 capabilities，整份继承父角色（数组整体覆盖，不拼接）。
  expect(resolveSkillsForUser(db, 2)).toEqual({
    ok: true,
    skills: ['alpha', 'bravo', 'charlie', 'delta', 'echo'],
    capabilities: { skills: ['delta', 'alpha', 'charlie', 'bravo', 'echo'] },
    roleId: 2,
    roleName: '开发',
  })
  // 未知用户是「解析成功但无 skill」，不是解析失败。
  expect(resolveSkillsForUser(db, 999)).toEqual({ ok: true, skills: [] })
})

test('resolveSkillsForUser reports ok=false when the role tree is corrupt', () => {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'坏角色','category')").run()
  // 环：解析继承链时抛错（外键要求父角色先存在，插入后再连成环）。
  db.prepare("insert into roles(id,parent_id,name,kind) values (2,1,'环','subrole')").run()
  db.prepare('update roles set parent_id = 2 where id = 1').run()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values " +
      "(1,'orphan','Orphan',2,'x','2026-01-01',0)",
  ).run()

  expect(resolveSkillsForUser(db, 1)).toEqual({ ok: false, skills: [] })
})

test('resolveSkillsForUser reports ok=false when the users query itself fails', () => {
  const db = openDb(':memory:')
  migrate(db)
  db.close()

  expect(resolveSkillsForUser(db, 1)).toEqual({ ok: false, skills: [] })
})

test('a transient role resolution failure keeps the existing container unchanged', async () => {
  let resolution: SkillResolution = { ok: true, skills: ['alpha'] }
  const { db, runtime, service } = setup({ resolveSkills: () => resolution })
  await service.ensureForUser(alice)
  const containerId = service.statusFor(alice.id).containerId
  runtime.calls.length = 0

  resolution = { ok: false, skills: [] }
  const handle = await service.ensureForUser(alice)

  expect(handle.containerId).toBe(containerId)
  // 不比较 skill 指纹，也就不走重建；只补一次网关接入。
  expect(runtime.calls).toEqual(['inspect', 'ensureAttached'])
  expect(service.statusFor(alice.id)).toMatchObject({ state: 'running', containerId })
  expect(auditKinds(db)).toEqual(['tenant.start'])
})

test('a transient role resolution failure with no container rejects without creating one', async () => {
  const { db, runtime, service } = setup({ resolveSkills: () => ({ ok: false, skills: [] }) })
  runtime.present = null

  await expect(service.ensureForUser(alice)).rejects.toThrow('role resolution failed')

  expect(runtime.calls).toEqual(['inspect'])
  expect(runtime.archives).toHaveLength(0)
  expect(service.statusFor(alice.id).state).toBe('error')
  expect(auditKinds(db)).toEqual(['tenant.error'])
  expect(auditDetails(db)[0]).toEqual({
    userId: 1,
    username: 'alice',
    state: 'error',
    code: 'role_resolve_failed',
  })
})

test('a transient role resolution failure also leaves a container that carries a capabilities fingerprint untouched', async () => {
  let resolution: SkillResolution = {
    ok: true,
    skills: ['alpha'],
    roleId: 7,
    roleName: '后端开发',
    capabilities: { skills: ['alpha'], sandboxMode: 'workspace-write' },
  }
  const { db, runtime, service } = setup({ resolveSkills: () => resolution })
  const firstHandle = await service.ensureForUser(alice)
  const expectedCapabilities = roleCapabilitiesFingerprint()
  expect(capabilitiesFingerprint(runtime.spec?.rolePatchYaml)).toBe(expectedCapabilities)
  expect(runtime.present?.capabilities).toBe(expectedCapabilities)
  runtime.calls.length = 0

  resolution = { ok: false, skills: [] }
  const handle = await service.ensureForUser(alice)

  // 解析失败时不比较 fingerprint，保留带能力标签的容器，只补网关接入。
  expect(runtime.calls).toEqual(['inspect', 'ensureAttached'])
  expect(handle).toEqual(firstHandle)
  expect(handle.capabilities).toBe(expectedCapabilities)
  expect(auditKinds(db)).toEqual(['tenant.start'])
})

test('a stale skills label on the running fast path falls through to a full runtime.ensure', async () => {
  const { runtime, service } = setup({ skills: ['alpha'] })
  await service.ensureForUser(alice)
  runtime.calls.length = 0
  // 角色被改：容器上的旧指纹与当前 spec 不一致。
  runtime.present = { ...runtime.handle, skills: 'stale' }

  await service.ensureForUser(alice)

  expect(runtime.calls).toEqual(['inspect', 'ensure'])
  expect(runtime.spec?.skills).toEqual(['alpha'])
})

test('a stale capabilities label on the running fast path falls through to a full runtime.ensure', async () => {
  const resolution: SkillResolution = {
    ok: true,
    skills: ['alpha'],
    roleId: 7,
    roleName: '后端开发',
    capabilities: { skills: ['alpha'], sandboxMode: 'workspace-write' },
  }
  const { runtime, service } = setup({ resolveSkills: () => resolution })
  await service.ensureForUser(alice)
  const expectedCapabilities = roleCapabilitiesFingerprint()
  expect(runtime.present?.skills).toBe('alpha')
  expect(runtime.present?.capabilities).toBe(expectedCapabilities)
  runtime.calls.length = 0
  // 只把能力标签改 stale：skills 指纹仍然匹配。
  runtime.present = { ...runtime.present!, capabilities: 'stale' }

  await service.ensureForUser(alice)

  expect(runtime.calls).toEqual(['inspect', 'ensure'])
  // 重建后的容器恢复两类指纹。
  expect(runtime.present?.skills).toBe('alpha')
  expect(runtime.present?.capabilities).toBe(expectedCapabilities)
})

test('a running container with both fingerprints matching takes the ensureAttached fast path', async () => {
  const resolution: SkillResolution = {
    ok: true,
    skills: ['alpha'],
    roleId: 7,
    roleName: '后端开发',
    capabilities: { skills: ['alpha'], sandboxMode: 'workspace-write' },
  }
  const { db, runtime, service } = setup({ resolveSkills: () => resolution })
  await service.ensureForUser(alice)
  const expectedCapabilities = roleCapabilitiesFingerprint()
  // FakeRuntime 按 spec 更新 present：第二次调用才能观察到快路径。
  expect(runtime.present?.skills).toBe('alpha')
  expect(runtime.present?.capabilities).toBe(expectedCapabilities)
  runtime.calls.length = 0

  const handle = await service.ensureForUser(alice)

  expect(runtime.calls).toEqual(['inspect', 'ensureAttached'])
  expect(handle.skills).toBe('alpha')
  expect(handle.capabilities).toBe(expectedCapabilities)
  // 快路径不重复记 tenant.start。
  expect(auditKinds(db)).toEqual(['tenant.start'])
})

test('changing the composed context rebuilds the container; unchanged context stays on the fast path', async () => {
  let context: TenantContext = { markdown: '# ctx v1\n', fingerprint: 'f1' }
  const { runtime, service } = setup({ resolveContext: () => context })
  await service.ensureForUser(alice)
  expect(runtime.spec?.context).toEqual(context)
  expect(runtime.present?.context).toBe('f1')
  runtime.calls.length = 0

  // 指纹不变：运行中快路径只补 ensureAttached。
  await service.ensureForUser(alice)
  expect(runtime.calls).toEqual(['inspect', 'ensureAttached'])

  runtime.calls.length = 0
  context = { markdown: '# ctx v2\n', fingerprint: 'f2' }
  await service.ensureForUser(alice)
  expect(runtime.calls).toEqual(['inspect', 'ensure'])
  expect(runtime.spec?.context).toEqual(context)
  expect(runtime.present?.context).toBe('f2')
})

test('a failing context resolver degrades to no context instead of failing ensure', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const { runtime, service } = setup({
      resolveContext: () => {
        throw new Error('compose exploded')
      },
    })
    await expect(service.ensureForUser(alice)).resolves.toMatchObject({ state: 'running' })
    expect(runtime.spec?.context).toBeUndefined()
    expect(runtime.present?.context).toBe('')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('分层上下文合成失败')
  } finally {
    warn.mockRestore()
  }
})

test('the context resolver receives the resolved role id, or null when unknown', async () => {
  const seen: Array<number | null> = []
  const { service } = setup({
    resolveSkills: () => ({ ok: true, skills: [] }),
    resolveContext: (_userId: number, roleId: number | null) => {
      seen.push(roleId)
      return undefined
    },
  })
  await service.ensureForUser(alice)
  expect(seen).toEqual([null])
})

test('changing only the role name changes the patch fingerprint and rebuilds the container', async () => {
  let resolution: SkillResolution = {
    ok: true,
    skills: ['alpha'],
    roleId: 7,
    roleName: '后端开发',
    capabilities: { skills: ['alpha'], sandboxMode: 'workspace-write' },
  }
  const firstFingerprint = roleCapabilitiesFingerprint()
  const secondFingerprint = roleCapabilitiesFingerprint('前端开发')
  expect(secondFingerprint).not.toBe(firstFingerprint)
  const { runtime, service } = setup({ resolveSkills: () => resolution })
  await service.ensureForUser(alice)
  const firstPatch = runtime.spec?.rolePatchYaml
  expect(firstPatch).toContain('后端开发')
  expect(capabilitiesFingerprint(firstPatch)).toBe(firstFingerprint)
  runtime.calls.length = 0

  // 同一 roleId/能力，仅显示名变化：patch 里的 preset name 变化 → 指纹变化。
  resolution = { ...resolution, roleName: '前端开发' }
  await service.ensureForUser(alice)

  expect(runtime.calls).toEqual(['inspect', 'ensure'])
  const secondPatch = runtime.spec?.rolePatchYaml
  expect(secondPatch).toContain('前端开发')
  expect(capabilitiesFingerprint(secondPatch)).toBe(secondFingerprint)
  expect(runtime.present?.capabilities).toBe(secondFingerprint)
})

test('toggling the role patch on and off rebuilds the container on every transition', async () => {
  const withPatch: SkillResolution = {
    ok: true,
    skills: ['alpha'],
    roleId: 7,
    roleName: '后端开发',
    capabilities: { skills: ['alpha'], sandboxMode: 'workspace-write' },
  }
  const withoutPatch: SkillResolution = {
    ok: true,
    skills: ['alpha'],
    roleId: 7,
    roleName: '后端开发',
    capabilities: { skills: ['alpha'] },
  }
  const patchFingerprint = roleCapabilitiesFingerprint()
  let resolution = withPatch
  const { runtime, service } = setup({ resolveSkills: () => resolution })
  await service.ensureForUser(alice)
  expect(capabilitiesFingerprint(runtime.spec?.rolePatchYaml)).toBe(patchFingerprint)
  expect(runtime.present?.capabilities).toBe(patchFingerprint)

  runtime.calls.length = 0
  resolution = withoutPatch
  await service.ensureForUser(alice)
  expect(runtime.calls).toEqual(['inspect', 'ensure'])
  expect(runtime.spec?.rolePatchYaml).toBeUndefined()
  expect(runtime.present?.capabilities).toBe('')

  runtime.calls.length = 0
  resolution = withPatch
  await service.ensureForUser(alice)
  expect(runtime.calls).toEqual(['inspect', 'ensure'])
  expect(capabilitiesFingerprint(runtime.spec?.rolePatchYaml)).toBe(patchFingerprint)
  expect(runtime.present?.capabilities).toBe(patchFingerprint)
})

test('a stale image on the running fast path falls through to a full runtime.ensure', async () => {
  const { runtime, service } = setup()
  await service.ensureForUser(alice)
  runtime.calls.length = 0
  // 镜像 tag 未变但镜像 ID 已更新：inspect 的 imageCurrent 为 false。
  runtime.present = { ...runtime.handle, imageCurrent: false }

  await service.ensureForUser(alice)

  expect(runtime.calls).toEqual(['inspect', 'ensure'])
})

test('removeForUser removes the container and clears in-memory activity', async () => {
  const { clock, runtime, service } = setup()
  await service.ensureForUser(alice)
  service.markActive(alice.id)
  clock.advance(1_000)
  service.markActive(alice.id)
  const inMemory = service.statusFor(alice.id).lastActiveAt
  expect(inMemory).toBe(new Date(Date.parse(T0) + 1_000).toISOString())

  runtime.calls.length = 0
  await service.removeForUser(alice.id, 'alice')

  expect(runtime.calls).toEqual(['remove'])
  // 内存活跃时间已清除，statusFor 回落到库里较旧的 last_active_at。
  expect(service.statusFor(alice.id).lastActiveAt).not.toBe(inMemory)
})

test('removeForUser propagates runtime failures to the caller', async () => {
  const { runtime, service } = setup()
  runtime.removeError = Object.assign(new Error('docker down'), { code: 'tenant_operation_failed' })

  await expect(service.removeForUser(alice.id, 'alice')).rejects.toMatchObject({
    code: 'tenant_operation_failed',
  })
})

test('listRunning joins users, filters running, orders by user_id and prefers in-memory activity', () => {
  const { db, service } = setup()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values " +
      "(3,'carol','Carol',1,'x','2026-01-01',0)",
  ).run()
  const insert = db.prepare(
    `insert into tenant_state (user_id, container_id, state, last_active_at, updated_at)
     values (?, null, ?, ?, ?)`,
  )
  insert.run(2, 'running', 'bob-db', '2026-11-30T00:00:00.000Z')
  insert.run(1, 'running', 'alice-db', '2026-11-30T01:00:00.000Z')
  insert.run(3, 'stopped', 'carol-db', '2026-11-30T02:00:00.000Z')

  // 内存值优先于库值：markActive 后把库里的 last_active_at 改旧，返回仍取内存。
  service.markActive(1)
  db.prepare("update tenant_state set last_active_at = 'db-overwritten' where user_id = 1").run()

  expect(service.listRunning()).toEqual([
    { userId: 1, username: 'alice', lastActiveAt: T0, updatedAt: T0 },
    { userId: 2, username: 'bob', lastActiveAt: 'bob-db', updatedAt: '2026-11-30T00:00:00.000Z' },
  ])
})

interface RecordedUsageStart {
  userId: number
  username: string
  startedAt: string
  startedBy: number | null
}

class RecordingUsage implements TenantSessionRecorder {
  readonly started: RecordedUsageStart[] = []
  readonly ended: Array<{ userId: number; reason: string; endedAt: string }> = []

  sessionStarted(input: RecordedUsageStart): void {
    this.started.push(input)
  }

  sessionEnded(input: { userId: number; reason: string; endedAt: string }): void {
    this.ended.push(input)
  }
}

test('usage recorder observes ensure/stop/idle/restart/remove/error lifecycle', async () => {
  const usage = new RecordingUsage()
  const { service, runtime, clock } = setup({ usage })

  await service.ensureForUser(alice)
  expect(usage.started).toHaveLength(1)
  expect(usage.started[0]).toMatchObject({
    userId: 1,
    username: 'alice',
    startedAt: T0,
    startedBy: null,
  })

  clock.advance(60_000)
  await service.stopForUser(alice.id, alice.username, { reason: 'idle' })
  expect(usage.ended.at(-1)).toMatchObject({
    userId: 1,
    reason: 'idle_stop',
    endedAt: '2026-12-01T00:01:00.000Z',
  })

  await service.ensureForUser(bob)
  clock.advance(60_000)
  await service.restartForUser(bob)
  expect(usage.ended.at(-1)).toMatchObject({ userId: 2, reason: 'restart' })
  expect(usage.started.at(-1)).toMatchObject({ userId: 2, username: 'bob' })

  await service.removeForUser(alice.id, alice.username)
  expect(usage.ended.at(-1)).toMatchObject({ userId: 1, reason: 'remove' })

  // 容器消失 + ensure 失败 → error 结束（若此时有未结束区间）。
  runtime.present = null
  runtime.ensureError = Object.assign(new Error('boom'), { code: 'tenant_start_timeout' })
  await expect(service.ensureForUser(bob)).rejects.toMatchObject({ code: 'tenant_start_timeout' })
  expect(usage.ended.at(-1)).toMatchObject({ userId: 2, reason: 'error' })
})

test('a throwing usage recorder never breaks lifecycle operations', async () => {
  const usage: TenantSessionRecorder = {
    sessionStarted: () => {
      throw new Error('usage down')
    },
    sessionEnded: () => {
      throw new Error('usage down')
    },
  }
  const { service } = setup({ usage })
  await expect(service.ensureForUser(alice)).resolves.toBeDefined()
  await expect(service.stopForUser(alice.id, 'alice')).resolves.toBeUndefined()
})
