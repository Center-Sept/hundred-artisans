/**
 * 租户生命周期服务：把 `TenantRuntime` 驱动的一次性操作落成持久化状态与审计事件。
 *
 * HTTP 反代（Task 6）每个请求调 `ensureForUser` + `markActive`，空闲回收（Task 8）调
 * `stopForUser(..., { reason: 'idle' })`，管理端（Task 9）调 `statusFor` / `restartForUser` / `stopForUser`。
 *
 * 本类不接触 Docker：镜像、对外 URL 前缀、可信 Host 都来自构造参数，驱动通过 `TenantRuntime`
 * 接口注入。审计 detail 只放 userId / username / state（失败时加错误 code），
 * 绝不放错误消息或 IP。`actorId` 如实记录操作者：代理拉起/空闲回收为 null，管理端为管理员 id。
 */

import type { Database } from 'better-sqlite3'
import type { UsageSessionEndReason } from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import type { TenantSessionRecorder } from '../usage/types.js'
import { SECRET_KINDS, type SecretKind } from '../secrets/crypto.js'
import {
  buildManagedFiles,
  mergeGitCredentials,
  mergeKnownHosts,
  mergeManagedBlock,
} from '../secrets/managed-files.js'
import type { SecretsStore } from '../secrets/store.js'
import { buildTar } from '../secrets/tar.js'
import { capabilitiesFingerprint, contextFingerprint, skillsFingerprint } from './docker-runtime.js'
import { buildRolePatch } from './role-patch.js'
import type {
  EnsureAttachedOptions,
  LaunchTokenOptions,
  SkillResolution,
  TenantContext,
  TenantHandle,
  TenantRuntime,
  TenantSpec,
  TenantState,
} from './types.js'

/** 托管凭据的落点根：租户 home 卷。 */
const MANAGED_ROOT = '/home/artisan'
/**
 * 这些文件需要保留用户自己的内容：git 配置按托管段合并，凭据/known_hosts
 * 按主机行合并（用户其它凭据与信任条目不能因 apply 丢失）。
 */
const MERGED_FILES = new Map<string, (existing: string, body: string) => string>([
  ['.gitconfig', mergeManagedBlock],
  ['.ssh/config', mergeManagedBlock],
  ['.git-credentials', mergeGitCredentials],
  ['.ssh/known_hosts', mergeKnownHosts],
])

/** `last_active_at` 的落库节流窗口：同一用户最多每 30 秒写一次。 */
export const ACTIVITY_PERSIST_INTERVAL_MS = 30_000

/**
 * 失败审计的去重窗口：同一用户最多每 1 小时写一条 `tenant.error`。
 *
 * 入口的 503 启动页每 2 秒自动刷新，坏租户（例如镜像启动即崩）会在每次 ensure 失败时
 * 走到这里；不去重就是每小时约 1,800 条审计。状态写入仍然每次更新，只有审计被节流；
 * 一次成功 ensure 会清掉窗口，下一次失败立即重新记录。
 */
export const ERROR_AUDIT_WINDOW_MS = 60 * 60 * 1000

export type TenantStopReason = 'idle' | 'manual'

export interface TenantStopOptions {
  /** 默认 `manual`。 */
  reason?: TenantStopReason
  /** 管理端操作者 id；空闲回收/系统行为为 null。默认 null。 */
  actorId?: number | null
}

export interface TenantServiceDeps {
  db: Database
  runtime: TenantRuntime
  audit: AuditLog
  now: () => Date
  /** 运行时镜像（`hundred-artisans-runtime:<tag>`），取自配置。 */
  image: string
  /** 入口前缀（无末尾斜杠），容器 publicUrl = `${base}/t/${username}`。 */
  publicUrlBase: string
  /** 原样透传给运行时镜像的 `HA_TRUSTED_HOSTS`。 */
  trustedHosts: string[]
  /** 可选：base64 的模型配置覆盖层，透传给每个租户容器（见 TenantSpec.modelPatchB64）。 */
  modelPatchB64?: string
  /** 可选：模型网关 apiKey，透传给每个租户容器（见 TenantSpec.modelApiKey）。 */
  modelApiKey?: string
  /** 可选：团队只读 DB 口令，透传给每个租户容器（见 TenantSpec.dbqPass）。 */
  dbqPass?: string
  /**
   * 返回该用户角色允许的 skill 列表（排序、去重由服务层兜底）。
   * `ok === false` 表示角色解析暂时失败，不能当作「没有 skill」触发容器重建。
   * 缺省视为可解析但无 skill，便于不关心角色能力的用例。
   */
  resolveSkills?: (userId: number) => SkillResolution
  /**
   * 可选：合成该用户当前的分层上下文（system → role → project → user）。
   * 每次 ensure 都会重新调用：笔记变化体现在指纹里，驱动据此决定是否重建容器。
   * 返回 undefined 表示无上下文（容器不注入 `HA_CONTEXT_B64`）。
   * 缺省视为无上下文，便于不关心上下文的用例。`roleId` 为 null 表示角色未知。
   */
  resolveContext?: (userId: number, roleId: number | null) => TenantContext | undefined
  /** 个人凭据存储；缺省/null 表示尚未接入，ensure 时不写凭据。 */
  secrets?: SecretsStore | null
  /**
   * 用量账本的运行区间记录器；缺省不记录。实现方必须自行吞错——
   * 用量是旁路观测数据，绝不能影响租户生命周期。
   */
  usage?: TenantSessionRecorder | null
}

export interface TenantStatus {
  state: TenantState
  containerId: string | null
  lastActiveAt: string | null
}

/**
 * 空闲回收（Task 8）扫描到的一条运行中租户。
 *
 * `lastActiveAt` 已优先取进程内活跃时间、其次取库里的 `last_active_at`；
 * 两者都为空（迁入 running 前遗留的行）时，回收器以 `updatedAt`（进入 running 的时刻）为基线。
 */
export interface RunningTenant {
  userId: number
  username: string
  lastActiveAt: string | null
  /** 行的 `updated_at`：最近一次状态迁移/活跃落库的时刻，作为空活跃时间的兜底基线。 */
  updatedAt: string
}

interface TenantStateRow {
  container_id: string | null
  state: TenantState
  last_active_at: string | null
  updated_at: string
}

interface ActivityEntry {
  /** 内存中的最后活跃时间，`statusFor` 立即可见。 */
  lastActiveAt: string
  /** 上次落库的墙钟毫秒；null 表示尚未落库。 */
  persistedAt: number | null
}

interface RecordOptions {
  actorId?: number | null
  code?: string
}

/** 每个用户至多一个在飞操作；kind 决定谁能安全地合并进来。 */
type SlotKind = 'ensure' | 'restart' | 'stop'

interface Slot {
  kind: SlotKind
  promise: Promise<unknown>
}

/** 错误对象上可安全记录的错误码（如 `tenant_start_timeout`）；不读 message。 */
function errorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

export class TenantService {
  readonly #db: Database
  readonly #runtime: TenantRuntime
  readonly #audit: AuditLog
  readonly #now: () => Date
  readonly #image: string
  readonly #publicUrlBase: string
  readonly #trustedHosts: string[]
  readonly #modelPatchB64: string | undefined
  readonly #modelApiKey: string | undefined
  readonly #dbqPass: string | undefined
  readonly #resolveSkills: (userId: number) => SkillResolution
  readonly #resolveContext: (userId: number, roleId: number | null) => TenantContext | undefined
  readonly #secrets: SecretsStore | null
  /** 用量账本记录器；实现方吞错，这里再兜一层 try/catch（旁路数据不阻断生命周期）。 */
  readonly #usage: TenantSessionRecorder | null
  /** 上下文合成失败只告警一次（同一进程），避免每个反代请求都刷日志。 */
  #contextWarned = false
  /** 活跃时间的进程内视图，键为 userId；行不存在时会被清理。 */
  readonly #activity = new Map<number, ActivityEntry>()
  /** 每个用户最近一次写 `tenant.error` 的时间（毫秒）；成功 ensure 时清除。 */
  readonly #lastErrorAuditAt = new Map<number, number>()
  /**
   * 按 userId 的操作槽：反代对每个请求都会 ensure，冷启动时 HTML/静态资源/WS 并发进来，
   * 只能在服务层也只跑一次完整 ensure（驱动自身的单飞只覆盖同进程的 runtime.ensure 调用）。
   * 槽带 kind：ensure 可并入 ensure/restart，restart 只并入 restart；
   * 其余情况排队等前一个操作结束——管理员的 restart/stop 绝不能被在飞的 ensure 吞掉。
   */
  readonly #slots = new Map<number, Slot>()

  constructor(deps: TenantServiceDeps) {
    this.#db = deps.db
    this.#runtime = deps.runtime
    this.#audit = deps.audit
    this.#now = deps.now
    this.#image = deps.image
    // 只去掉末尾斜杠；调用方保证是全 URL 前缀。
    this.#publicUrlBase = deps.publicUrlBase.replace(/\/+$/, '')
    this.#trustedHosts = [...deps.trustedHosts]
    this.#modelPatchB64 = deps.modelPatchB64
    this.#modelApiKey = deps.modelApiKey
    this.#dbqPass = deps.dbqPass
    this.#resolveSkills = deps.resolveSkills ?? (() => ({ ok: true, skills: [] }))
    this.#resolveContext = deps.resolveContext ?? (() => undefined)
    this.#usage = deps.usage ?? null
    this.#secrets = deps.secrets ?? null
  }

  /**
   * 确保租户容器可用并返回句柄。
   *
   * 并发语义（服务层按 kind 的单飞）：
   * - 已有在飞的 ensure/restart：并入它们，共享同一个结果（含失败）；
   * - 在飞的是 stop：排队等它结束（忽略其失败）后再 ensure。
   *
   * 已在 running 且 inspect 显示可用（有 IP）时直接返回，不再写状态、不重复审计
   * `tenant.start`。失败时状态落为 `error`（保留已知的 container_id），
   * 记录**一条** `tenant.error` 并把原错误抛回给所有等待者。
   */
  async ensureForUser(user: { id: number; username: string }): Promise<TenantHandle> {
    return this.#runSlot(
      user.id,
      'ensure',
      (kind) => kind === 'ensure' || kind === 'restart',
      () => this.#ensure(user, true),
    )
  }

  /** 立即读到最新活跃时间；落库按每用户 30 秒节流一次。未知用户不建行、不占用节流基线。 */
  markActive(userId: number): void {
    if (this.#row(userId) === undefined) {
      this.#activity.delete(userId)
      return
    }

    const now = this.#now()
    const lastActiveAt = now.toISOString()
    const wallClock = now.getTime()
    const previous = this.#activity.get(userId)
    const dueForPersist =
      previous === undefined ||
      previous.persistedAt === null ||
      wallClock - previous.persistedAt >= ACTIVITY_PERSIST_INTERVAL_MS

    let persistedAt = previous?.persistedAt ?? null
    if (dueForPersist) {
      const result = this.#db
        .prepare('update tenant_state set last_active_at = ?, updated_at = ? where user_id = ?')
        .run(lastActiveAt, lastActiveAt, userId)
      // 只有真正写到行才启用节流基线；否则下一次 markActive 仍会尝试落库。
      if (result.changes === 1) persistedAt = wallClock
    }
    this.#activity.set(userId, { lastActiveAt, persistedAt })
  }

  /**
   * 停止租户。`opts.reason` 决定审计 kind：`idle` → `tenant.idle_stop`，`manual` → `tenant.stop`。
   * 容器不存在时驱动侧为空操作，状态仍落为 `stopped`。
   *
   * stop 不与任何在飞操作合并：先排在它后面（忽略其失败），再执行真正的 stop，
   * 保证不会被并发 ensure 的结果覆盖，审计顺序也反映真实发生顺序。
   */
  async stopForUser(
    userId: number,
    username: string,
    opts: TenantStopOptions = {},
  ): Promise<void> {
    const reason = opts.reason ?? 'manual'
    return this.#runSlot(userId, 'stop', () => false, async () => {
      const previous = this.#row(userId)
      await this.#runtime.stop(userId, username)
      this.#upsertState(userId, 'stopped', previous?.container_id ?? null)
      this.#activity.delete(userId)
      this.#record(
        reason === 'idle' ? 'tenant.idle_stop' : 'tenant.stop',
        userId,
        username,
        'stopped',
        { actorId: opts.actorId ?? null },
      )
      this.#usageEnded(userId, reason === 'idle' ? 'idle_stop' : 'stop')
    })
  }

  /**
   * 删除用户的租户容器（home 卷保留）。用于管理员删除账号：调用方通常先
   * `stopForUser`；这里再走一遍驱动 `remove` 作为幂等兜底。失败向上抛，由调用方
   * 决定是否降级为告警。
   *
   * 与 stop 使用同一类操作槽：排在在飞的 ensure/restart 之后，避免删除过程中
   * 被并发的 ensure 重新拉起容器。
   */
  async removeForUser(userId: number, username: string): Promise<void> {
    return this.#runSlot(userId, 'stop', () => false, async () => {
      await this.#runtime.remove(userId, username)
      this.#activity.delete(userId)
      this.#lastErrorAuditAt.delete(userId)
      this.#usageEnded(userId, 'remove')
    })
  }

  /**
   * 先停后起，结束时为 running；只审计一条 `tenant.restart`（内部启动不重复记 start）。
   *
   * 只与在飞的 restart 合并；在飞的是 ensure/stop 时排队等它结束（忽略失败）再自己执行，
   * 因此管理员对卡住的租户发起重启不会被并发的 ensure 吞掉。重启会刷新活跃时间。
   */
  async restartForUser(
    user: { id: number; username: string },
    actorId: number | null = null,
  ): Promise<TenantHandle> {
    return this.#runSlot(
      user.id,
      'restart',
      (kind) => kind === 'restart',
      async () => {
        const previous = this.#row(user.id)
        await this.#runtime.stop(user.id, user.username)
        this.#upsertState(user.id, 'stopped', previous?.container_id ?? null)
        this.#activity.delete(user.id)
        // 先结束旧区间（restart），#ensure 成功后会用新 started_at 重开；失败则记为 error。
        this.#usageEnded(user.id, 'restart')

        const handle = await this.#ensure(user, false)
        // 管理端重启开启新的空闲窗口：新容器不能一上线就被回收。
        this.#setActiveNow(user.id)
        this.#record('tenant.restart', user.id, user.username, handle.state, { actorId })
        return handle
      },
    )
  }

  /**
   * 确保网关已接入租户网络。`force` 用于交换失败后的修复：网关容器可能刚被重建，
   * 进程内缓存仍认为「已接入」。
   */
  async ensureAttachedForUser(
    user: { id: number; username: string },
    options: EnsureAttachedOptions = {},
  ): Promise<void> {
    return this.#runtime.ensureAttached(
      { userId: user.id, username: user.username },
      options,
    )
  }

  /**
   * 启动令牌透传到驱动（只读、无状态变更）。**只**允许出现在 302 的 Location，
   * 调用方不得记录、审计或回显它；取不到时返回 null（按「正在启动」处理）。
   */
  async launchToken(
    userId: number,
    username: string,
    options: LaunchTokenOptions = {},
  ): Promise<string | null> {
    return this.#runtime.launchToken(userId, username, options)
  }

  /**
   * 把该用户已保存的个人凭据写入其租户 home 卷。
   *
   * - 未接入凭据存储、用户不存在、容器不存在时都是空操作；
   * - 没有任何凭据时**不是**空操作：仍写一遍全空的托管文件，删除最后一个凭据
   *   必须能撤销容器里残留的值（Docker archive 只会覆盖，不会删除）；
   * - `.gitconfig` / `.ssh/config` 先读回再与托管段合并，保留用户自己的内容；
   *   `.git-credentials` / `.ssh/known_hosts` 按 `git.example.com` 主机行合并，其它条目原样保留；
   * - 标记损坏（`ManagedBlockError`）向上抛，供路由映射为 409；其它错误同样向上抛。
   *
   * 任何分支都不记录凭据值。
   */
  async applySecretsForUser(userId: number): Promise<void> {
    if (this.#secrets === null) return
    const user = this.#db
      .prepare('select username from users where id = ?')
      .get(userId) as { username: string } | undefined
    if (user === undefined) return

    const existing = await this.#runtime.inspect({ userId, username: user.username })
    if (existing === null) return

    const values: Partial<Record<SecretKind, string>> = {}
    for (const kind of SECRET_KINDS) {
      const value = this.#secrets.get(userId, kind)
      if (value !== undefined) values[kind] = value
    }

    const files = await Promise.all(
      buildManagedFiles(values).map(async (file) => {
        const merge = MERGED_FILES.get(file.path)
        if (merge === undefined) return file
        const current = await this.#runtime.getArchiveFile(
          existing.containerName,
          `${MANAGED_ROOT}/${file.path}`,
        )
        return { ...file, content: merge(current ?? '', file.content) }
      }),
    )

    await this.#runtime.putArchive(existing.containerName, MANAGED_ROOT, buildTar(files))
  }

  /**
   * 只读巡查某个用户的租户容器。
   *
   * 与 ensureForUser 隔离：不申请操作槽、不写 tenant_state、不审计、不启动/重启、
   * 不应用密钥、不重建。供项目「能力供给状态」显式检查使用；失败原样抛给调用方，
   * 由调用方映射为固定的 unknown 原因码。
   */
  async inspectForUser(user: { id: number; username: string }): Promise<TenantHandle | null> {
    return this.#runtime.inspect({ userId: user.id, username: user.username })
  }

  /** 无状态行的用户返回 `absent` + 全 null；仅在行存在时采用内存里的活跃时间。 */
  statusFor(userId: number): TenantStatus {
    const row = this.#row(userId)
    if (row === undefined) {
      this.#activity.delete(userId)
      return { state: 'absent', containerId: null, lastActiveAt: null }
    }
    const activity = this.#activity.get(userId)
    return {
      state: row.state,
      containerId: row.container_id,
      lastActiveAt: activity?.lastActiveAt ?? row.last_active_at,
    }
  }

  /**
   * 列出所有 `state = 'running'` 的租户，供空闲回收（Task 8）扫描。
   *
   * `last_active_at` 依次取进程内活跃时间、库值；`updated_at` 原样返回，
   * 让回收器在活跃时间为空时用进入 running 的时刻兜底。不改动 `statusFor` 的契约。
   */
  listRunning(): RunningTenant[] {
    const rows = this.#db
      .prepare(
        `select t.user_id as user_id, u.username as username,
                t.last_active_at as last_active_at, t.updated_at as updated_at
         from tenant_state t
         join users u on u.id = t.user_id
         where t.state = 'running'
         order by t.user_id`,
      )
      .all() as Array<{
      user_id: number
      username: string
      last_active_at: string | null
      updated_at: string
    }>

    return rows.map((row) => ({
      userId: row.user_id,
      username: row.username,
      lastActiveAt: this.#activity.get(row.user_id)?.lastActiveAt ?? row.last_active_at,
      updatedAt: row.updated_at,
    }))
  }

  /**
   * 取得用户操作槽并执行 `run`；按 `join` 判断能否并入在飞操作。
   *
   * 兼容的在飞操作直接共享结果；不兼容的先等它结束（吞掉失败）再重新竞争空槽。
   * 先登记 promise 再执行（`Promise.resolve().then`），同步重入也不会重复启动。
   */
  async #runSlot<T>(
    userId: number,
    kind: SlotKind,
    join: (kind: SlotKind) => boolean,
    run: () => Promise<T>,
  ): Promise<T> {
    for (;;) {
      const existing = this.#slots.get(userId)
      if (existing === undefined) {
        const promise = Promise.resolve().then(run)
        this.#slots.set(userId, { kind, promise })
        void promise.then(
          () => this.#release(userId, promise),
          () => this.#release(userId, promise),
        )
        return promise
      }
      if (join(existing.kind)) return existing.promise as Promise<T>
      // 不兼容的在飞操作：等它结束（无论成败）再重新竞争槽位。
      await existing.promise.then(
        () => undefined,
        () => undefined,
      )
    }
  }

  /** 只清理仍属于自己的槽位，避免误删更新的操作。 */
  #release(userId: number, promise: Promise<unknown>): void {
    if (this.#slots.get(userId)?.promise === promise) this.#slots.delete(userId)
  }

  async #ensure(
    user: { id: number; username: string },
    recordStart: boolean,
  ): Promise<TenantHandle> {
    const resolution = this.#resolveSkills(user.id)
    const previous = this.#row(user.id)

    try {
      // 角色解析暂时失败时不能把空 skill 当作「角色被改成无 skill」：那会让驱动
      // 按指纹差异重建容器并清掉已安装的 skill。有容器就原样复用，没有就报错，
      // 走既有的 tenant.error 审计路径，绝不创建一个标注错误的容器。
      if (!resolution.ok) {
        const target = { userId: user.id, username: user.username }
        const existing = await this.#runtime.inspect(target)
        if (existing === null) {
          const error = new Error('role resolution failed') as Error & { code: string }
          error.code = 'role_resolve_failed'
          throw error
        }
        await this.#runtime.ensureAttached(target)
        this.#touchActiveIfEmpty(user.id)
        this.#lastErrorAuditAt.delete(user.id)
        this.#usageStarted(user)
        return existing
      }

      const spec = this.#spec(user, resolution)
      if (previous?.state === 'running') {
        const existing = await this.#runtime.inspect(spec)
        // 运行中但没有 IP 的句柄不可反代，按驱动语义视为不可用，走完整 ensure。
        // 角色 skill 列表变化时容器标签的指纹也会不同：走完整 ensure 让驱动重建容器。
        if (
          existing !== null &&
          existing.state === 'running' &&
          existing.ipAddress !== '' &&
          existing.skills === skillsFingerprint(spec.skills) &&
          existing.capabilities === capabilitiesFingerprint(spec.rolePatchYaml) &&
          existing.context === contextFingerprint(spec.context) &&
          // 镜像 ID 不一致（tag 未变但镜像被重建）时不能走快路径，交给驱动重建容器。
          existing.imageCurrent === true
        ) {
          // 网关容器可能被重建过：即使租户已在 running，也要确保网关重新接入租户网络。
          // 驱动按网关进程缓存接入结果，正常请求只有本进程首次会真正查 Docker。
          await this.#runtime.ensureAttached(spec)
          // 迁入 running 前遗留的 null 活跃时间也要补上，保证空闲回收有基线。
          this.#touchActiveIfEmpty(user.id)
          this.#lastErrorAuditAt.delete(user.id)
          this.#usageStarted(user)
          return existing
        }
      }

      this.#upsertState(user.id, 'starting', previous?.container_id ?? null)
      const handle = await this.#runtime.ensure(spec)
      // 只在真正 create/restart 之后写凭据（运行中快路径的保存由路由热应用）。
      // 失败不影响启动：只记一条固定错误码，绝不记录异常消息或凭据值。
      try {
        await this.applySecretsForUser(user.id)
      } catch {
        this.#record('tenant.error', user.id, user.username, 'error', {
          code: 'secrets_apply_failed',
        })
      }
      this.#upsertState(user.id, 'running', handle.containerId || (previous?.container_id ?? null))
      // 新建/重启后从未被访问的容器也必须能被空闲回收：进入 running 时要有活跃基线。
      // 从非 running 迁入（stopped/error/absent）是新的空闲窗口起点，必须刷新为 now——
      // 否则会沿用上一次运行遗留的旧 `last_active_at`，首个 tick 就可能把刚拉起的容器停掉。
      if (previous?.state === 'running') this.#touchActiveIfEmpty(user.id)
      else this.#setActiveNow(user.id)
      if (recordStart) this.#record('tenant.start', user.id, user.username, 'running')
      this.#lastErrorAuditAt.delete(user.id)
      this.#usageStarted(user)
      return handle
    } catch (err) {
      const row = this.#row(user.id)
      this.#upsertState(user.id, 'error', row?.container_id ?? previous?.container_id ?? null)
      // 每次 ensure 失败都会到这里；入口的 2 秒自动刷新不能把审计表刷爆。
      // 状态写入不做去重（管理端要看到最新状态），只有 tenant.error 审计按用户 1 小时一条。
      const nowMs = this.#now().getTime()
      const lastAudit = this.#lastErrorAuditAt.get(user.id)
      if (lastAudit === undefined || nowMs - lastAudit >= ERROR_AUDIT_WINDOW_MS) {
        this.#lastErrorAuditAt.set(user.id, nowMs)
        this.#record('tenant.error', user.id, user.username, 'error', {
          code: errorCode(err),
        })
      }
      this.#usageEnded(user.id, 'error')
      throw err
    }
  }

  #spec(user: { id: number; username: string }, resolution: SkillResolution): TenantSpec {
    // 角色能力 → dsh 角色 patch；可施加字段全缺省时 buildRolePatch 返回 null（不注入）。
    const rolePatchYaml =
      resolution.capabilities !== undefined && resolution.roleId !== undefined
        ? buildRolePatch({
            capabilities: resolution.capabilities,
            roleId: resolution.roleId,
            ...(resolution.roleName === undefined ? {} : { roleName: resolution.roleName }),
          })
        : null
    const context = this.#contextForUser(user.id, resolution.roleId ?? null)
    return {
      userId: user.id,
      username: user.username,
      image: this.#image,
      publicUrl: `${this.#publicUrlBase}/t/${user.username}`,
      trustedHosts: [...this.#trustedHosts],
      // 排序去重放在这里兜底，驱动按指纹比较，重复/乱序不应触发重建。
      skills: [...new Set(resolution.skills)].sort(),
      ...(resolution.roleName === undefined ? {} : { roleName: resolution.roleName }),
      ...(rolePatchYaml === null ? {} : { rolePatchYaml }),
      ...(context === undefined ? {} : { context }),
      ...(this.#modelPatchB64 === undefined ? {} : { modelPatchB64: this.#modelPatchB64 }),
      ...(this.#modelApiKey === undefined ? {} : { modelApiKey: this.#modelApiKey }),
      ...(this.#dbqPass === undefined ? {} : { dbqPass: this.#dbqPass }),
    }
  }

  /**
   * 合成失败不阻断租户可用性：按「无上下文」处理并告警一次。
   * 告警只写固定文案，绝不打印笔记内容或异常消息（可能含正文片段）。
   */
  #contextForUser(userId: number, roleId: number | null): TenantContext | undefined {
    try {
      return this.#resolveContext(userId, roleId)
    } catch {
      if (!this.#contextWarned) {
        this.#contextWarned = true
        console.warn('[context] 分层上下文合成失败，本次按无上下文处理')
      }
      return undefined
    }
  }

  #row(userId: number): TenantStateRow | undefined {
    return this.#db
      .prepare('select container_id, state, last_active_at, updated_at from tenant_state where user_id = ?')
      .get(userId) as TenantStateRow | undefined
  }

  /** 写状态迁移；更新时保留既有 last_active_at。 */
  #upsertState(userId: number, state: TenantState, containerId: string | null): void {
    this.#db
      .prepare(
        `insert into tenant_state (user_id, container_id, state, last_active_at, updated_at)
         values (?, ?, ?, null, ?)
         on conflict(user_id) do update set
           container_id = excluded.container_id,
           state = excluded.state,
           updated_at = excluded.updated_at`,
      )
      .run(userId, containerId, state, this.#now().toISOString())
  }

  /** 进入 running 时若 last_active_at 仍为空则置为 now；已有值不覆盖。 */
  #touchActiveIfEmpty(userId: number): void {
    const now = this.#now().toISOString()
    this.#db
      .prepare(
        `update tenant_state set last_active_at = ?, updated_at = ?
         where user_id = ? and last_active_at is null`,
      )
      .run(now, now, userId)
  }

  /** 无条件把 last_active_at 刷新为 now（管理端重启开启新的空闲窗口）。 */
  #setActiveNow(userId: number): void {
    const now = this.#now().toISOString()
    this.#db
      .prepare('update tenant_state set last_active_at = ?, updated_at = ? where user_id = ?')
      .run(now, now, userId)
  }

  /** 用量账本：开区间。幂等（已有未结束区间时不重复插入），异常一律吞掉。 */
  #usageStarted(user: { id: number; username: string }, startedBy: number | null = null): void {
    if (this.#usage === null) return
    try {
      this.#usage.sessionStarted({
        userId: user.id,
        username: user.username,
        startedAt: this.#now().toISOString(),
        startedBy,
      })
    } catch {
      // 旁路观测：绝不向生命周期主流程抛错。
    }
  }

  /** 用量账本：关区间。没有未结束区间时为空操作。 */
  #usageEnded(userId: number, reason: UsageSessionEndReason): void {
    if (this.#usage === null) return
    try {
      this.#usage.sessionEnded({ userId, reason, endedAt: this.#now().toISOString() })
    } catch {
      // 同上。
    }
  }

  #record(
    kind: string,
    userId: number,
    username: string,
    state: TenantState,
    options: RecordOptions = {},
  ): void {
    const detail: Record<string, unknown> = { userId, username, state }
    if (options.code !== undefined) detail.code = options.code
    this.#audit.record({
      kind,
      actorId: options.actorId ?? null,
      target: username,
      detail,
    })
  }
}
