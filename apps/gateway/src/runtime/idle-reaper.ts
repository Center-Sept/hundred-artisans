/**
 * 空闲回收（Task 8）：定期把长时间无活动且没有活跃 WebSocket 的租户停掉。
 *
 * 判定基线取 `lastActiveAt`（内存优先、其次库值）与 `updatedAt` 中**较新**的一个：
 * `updated_at` 在每次状态迁移和 `markActive` 的节流落库时都会前移，取较新者保证
 * 「刚迁入 running」不会被更旧的活跃时间误判为空闲。两者都不可解析时跳过该户。
 * 停止走 `TenantService.stopForUser(..., { reason: 'idle' })`，由服务层审计
 * `tenant.idle_stop`（actorId 为 null）。
 *
 * 单个用户停止失败只记录一条 `tenant.error`（detail 仅 userId/username/state/code，
 * actorId null），不影响其余用户；同一用户一小时内只记一次，成功停止后清除节流。
 * `runOnce` 不可重入——在飞时再次调用直接返回 0。
 */

import type { AuditLog, AuditRecordInput } from '../audit.js'
import type { RunningTenant, TenantStopOptions } from './tenant-service.js'

/** 同一用户重复失败的 `tenant.error` 审计节流窗口：一小时。 */
const ERROR_AUDIT_INTERVAL_MS = 60 * 60 * 1000

/** 回收器只依赖租户服务的两个方法，测试可注入同形对象。 */
export interface IdleReaperTenants {
  listRunning(): RunningTenant[]
  stopForUser(userId: number, username: string, opts?: TenantStopOptions): Promise<void>
}

export interface IdleReaperDeps {
  tenants: IdleReaperTenants
  audit: Pick<AuditLog, 'record'>
  now: () => Date
  /** 空闲窗口（毫秒）：`now - baseline > idleMs` 才回收。 */
  idleMs: number
  /** 该用户当前活跃的已代理 WS 连接数。 */
  activeSockets: (userId: number) => number
}

/** 错误对象上可安全记录的错误码；不读 message（可能含令牌/IP/内部细节）。 */
function errorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

export class IdleReaper {
  readonly #tenants: IdleReaperTenants
  readonly #audit: Pick<AuditLog, 'record'>
  readonly #now: () => Date
  readonly #idleMs: number
  readonly #activeSockets: (userId: number) => number
  /** 在飞标志。异步方法体在首个 await 之前同步执行，因此第二次进入可立即看到 true。 */
  #inFlight = false
  /** 每用户上次记录 `tenant.error` 的时刻（毫秒），用于一小时内去重；成功后删除。 */
  readonly #lastErrorAt = new Map<number, number>()

  constructor(deps: IdleReaperDeps) {
    this.#tenants = deps.tenants
    this.#audit = deps.audit
    this.#now = deps.now
    this.#idleMs = deps.idleMs
    this.#activeSockets = deps.activeSockets
  }

  /**
   * 扫描一轮并停止空闲租户，返回成功停止的数量。
   *
   * 非重入策略：若上一轮尚未结束，本轮**立即返回 0**（不排队、不重复停止）。
   * 这样定时器每次 tick 都能快速返回，也不会把同一租户停两次。
   */
  async runOnce(): Promise<number> {
    if (this.#inFlight) return 0
    this.#inFlight = true
    try {
      const nowMs = this.#now().getTime()
      let stopped = 0
      // 先取快照；本轮内停止成功的租户仍留在快照里，但每户只会在循环中处理一次。
      for (const tenant of this.#tenants.listRunning()) {
        if (!this.#isIdle(tenant, nowMs)) continue
        if (this.#activeSockets(tenant.userId) !== 0) continue

        try {
          await this.#tenants.stopForUser(tenant.userId, tenant.username, { reason: 'idle' })
          this.#lastErrorAt.delete(tenant.userId)
          stopped += 1
        } catch (err) {
          if (this.#errorDue(tenant.userId, nowMs)) {
            this.#audit.record(this.#errorEvent(tenant, err))
            this.#lastErrorAt.set(tenant.userId, nowMs)
          }
        }
      }
      return stopped
    } finally {
      this.#inFlight = false
    }
  }

  #isIdle(tenant: RunningTenant, nowMs: number): boolean {
    const baselineMs = this.#baselineMs(tenant)
    // 不可解析的基线宁可不回收，也绝不因为坏数据误停一个有人用的租户。
    if (baselineMs === null) return false
    return nowMs - baselineMs > this.#idleMs
  }

  /**
   * 取最新可信基线：`lastActiveAt`（内存优先、其次库值）与 `updatedAt` 中较大的一个。
   * 这样一次刚发生的状态迁移（`updated_at` 前移）永不会被更旧的活跃时间覆盖。
   */
  #baselineMs(tenant: RunningTenant): number | null {
    let newest: number | null = null
    for (const raw of [tenant.lastActiveAt, tenant.updatedAt]) {
      if (raw === null || raw === '') continue
      const ms = Date.parse(raw)
      if (!Number.isFinite(ms)) continue
      if (newest === null || ms > newest) newest = ms
    }
    return newest
  }

  /** 同一用户一小时内只记一次失败审计，避免持续失败刷屏。 */
  #errorDue(userId: number, nowMs: number): boolean {
    const last = this.#lastErrorAt.get(userId)
    return last === undefined || nowMs - last >= ERROR_AUDIT_INTERVAL_MS
  }

  #errorEvent(tenant: RunningTenant, err: unknown): AuditRecordInput {
    const detail: Record<string, unknown> = {
      userId: tenant.userId,
      username: tenant.username,
      state: 'running',
    }
    const code = errorCode(err)
    if (code !== undefined) detail.code = code
    return {
      kind: 'tenant.error',
      actorId: null,
      target: tenant.username,
      detail,
    }
  }
}
