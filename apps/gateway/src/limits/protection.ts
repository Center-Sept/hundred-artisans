/**
 * 过载保护总成：请求限流（IP / 用户 / 路由组）+ 并发闸门。
 *
 * 限流按「匿名看 IP、登录看用户、重活看路由组」分层：
 * - 匿名：每个 IP 每分钟上限（默认 300），挡住登录撞库与匿名扫接口。
 * - 登录用户：每个用户每分钟上限（默认 1200），管理台正常操作远低于此值。
 * - 路由组：导出（POST /api/admin/context/export，默认 6/分钟）、重活
 *   （GET /api/admin/audit/verify，默认 10/分钟），先于用户维度单独计数。
 *
 * 健康检查、/metrics 与租户入口 `/t/` 不参与限流：前两者是探活与抓取，
 * 租户入口是工作区的数据面（含长连接与静态资源），它的保护靠容器生命周期，
 * 不与管理 API 共享配额。
 *
 * 所有阈值只影响「拒绝」；被拒返回 429 + Retry-After。并发闸门满员由路由层
 * 返回 503 + Retry-After。HA_RATE_LIMIT=off 时两者都不启用。
 */
import type { MetricsRegistry } from '../metrics.js'
import { ConcurrencyGate } from './gate.js'
import { SlidingWindowLimiter } from './window.js'

export type GateName = 'export' | 'heavy' | 'supply' | 'container' | 'login' | 'report'
export type LimitScope = 'ip' | 'user' | 'export' | 'heavy'

export interface OverloadProtectionOptions {
  enabled?: boolean
  ipPerMinute?: number
  userPerMinute?: number
  exportPerMinute?: number
  heavyPerMinute?: number
  /** 各闸门容量覆盖；未给出的用默认值。 */
  gateCapacities?: Partial<Record<GateName, number>>
  metrics?: MetricsRegistry
  now?: () => Date
}

export interface RequestLimitInput {
  ip: string
  userId: number | null
  method: string
  /** 不含查询串的路径。 */
  path: string
}

export interface RequestLimitDecision {
  allowed: boolean
  scope: LimitScope | null
  retryAfterMs: number
}

const WINDOW_MS = 60_000
const DEFAULT_IP_PER_MINUTE = 300
const DEFAULT_USER_PER_MINUTE = 1200
const DEFAULT_EXPORT_PER_MINUTE = 6
const DEFAULT_HEAVY_PER_MINUTE = 10

const GATE_NAMES: readonly GateName[] = [
  'export',
  'heavy',
  'supply',
  'container',
  'login',
  'report',
]

/**
 * 闸门默认容量：导出/审计校验/用量报表串行；供给检查与容器操作允许 2 并发；
 * 登录口令校验 8 并发。
 */
const DEFAULT_GATE_CAPACITY: Record<GateName, number> = {
  export: 1,
  heavy: 1,
  supply: 2,
  container: 2,
  login: 8,
  report: 1,
}

const EXEMPT_PATHS = new Set(['/healthz', '/readyz', '/metrics'])

const EXPORT_PATHS = new Set(['/api/admin/context/export'])
const HEAVY_PATHS = new Set(['/api/admin/audit/verify'])

export interface RateLimitSnapshot {
  enabled: boolean
  limits: {
    ipPerMinute: number
    userPerMinute: number
    exportPerMinute: number
    heavyPerMinute: number
  }
  tracked: Record<LimitScope, number>
  rejected: Record<LimitScope, number>
}

export class OverloadProtection {
  readonly #enabled: boolean
  readonly #limits: RateLimitSnapshot['limits']
  readonly #metrics: MetricsRegistry | undefined
  readonly #ipLimiter: SlidingWindowLimiter
  readonly #userLimiter: SlidingWindowLimiter
  readonly #exportLimiter: SlidingWindowLimiter
  readonly #heavyLimiter: SlidingWindowLimiter
  readonly #rejected: Record<LimitScope, number> = { ip: 0, user: 0, export: 0, heavy: 0 }
  readonly #gates: Record<GateName, ConcurrencyGate>

  constructor(options: OverloadProtectionOptions = {}) {
    this.#enabled = options.enabled ?? true
    this.#metrics = options.metrics
    this.#limits = {
      ipPerMinute: options.ipPerMinute ?? DEFAULT_IP_PER_MINUTE,
      userPerMinute: options.userPerMinute ?? DEFAULT_USER_PER_MINUTE,
      exportPerMinute: options.exportPerMinute ?? DEFAULT_EXPORT_PER_MINUTE,
      heavyPerMinute: options.heavyPerMinute ?? DEFAULT_HEAVY_PER_MINUTE,
    }
    const now = options.now
    const rule = (limit: number) => ({ limit, windowMs: WINDOW_MS })
    this.#ipLimiter = new SlidingWindowLimiter(rule(this.#limits.ipPerMinute), now)
    this.#userLimiter = new SlidingWindowLimiter(rule(this.#limits.userPerMinute), now)
    this.#exportLimiter = new SlidingWindowLimiter(rule(this.#limits.exportPerMinute), now)
    this.#heavyLimiter = new SlidingWindowLimiter(rule(this.#limits.heavyPerMinute), now)

    this.#gates = {} as Record<GateName, ConcurrencyGate>
    for (const name of GATE_NAMES) {
      const capacity = options.gateCapacities?.[name] ?? DEFAULT_GATE_CAPACITY[name]
      this.#gates[name] = new ConcurrencyGate(name, capacity, {
        onEnter: (active) =>
          this.#metrics?.set('ha_gate_active', 'Overload gate in-flight requests', active, {
            gate: name,
          }),
        onExit: (active) =>
          this.#metrics?.set('ha_gate_active', 'Overload gate in-flight requests', active, {
            gate: name,
          }),
        onReject: () =>
          this.#metrics?.inc('ha_overload_rejected_total', 'Requests rejected by overload gates', {
            gate: name,
          }),
      })
      this.#metrics?.set(
        'ha_gate_capacity',
        'Configured overload gate capacity',
        capacity,
        { gate: name },
      )
    }
  }

  get enabled(): boolean {
    return this.#enabled
  }

  /** 闸门；关闭过载保护时返回 undefined，路由层因此完全不做并发控制。 */
  gate(name: GateName): ConcurrencyGate | undefined {
    return this.#enabled ? this.#gates[name] : undefined
  }

  /** 状态页用：即使关闭也返回配置与计数。 */
  gateSnapshot(): Array<{ name: string; capacity: number; active: number; rejected: number }> {
    return GATE_NAMES.map((name) => this.#gates[name].snapshot())
  }

  checkRequest(input: RequestLimitInput): RequestLimitDecision {
    if (!this.#enabled) return { allowed: true, scope: null, retryAfterMs: 0 }
    if (EXEMPT_PATHS.has(input.path)) return { allowed: true, scope: null, retryAfterMs: 0 }
    // 租户入口是数据面：工作区 UI 的静态资源与长连接不占管理 API 配额。
    if (input.path.startsWith('/t/')) return { allowed: true, scope: null, retryAfterMs: 0 }

    let scope: LimitScope
    let decision
    if (input.userId !== null && input.method === 'POST' && EXPORT_PATHS.has(input.path)) {
      scope = 'export'
      decision = this.#exportLimiter.hit(`u:${input.userId}`)
    } else if (input.userId !== null && input.method === 'GET' && HEAVY_PATHS.has(input.path)) {
      scope = 'heavy'
      decision = this.#heavyLimiter.hit(`u:${input.userId}`)
    } else if (input.userId === null) {
      scope = 'ip'
      decision = this.#ipLimiter.hit(`ip:${input.ip}`)
    } else {
      scope = 'user'
      decision = this.#userLimiter.hit(`u:${input.userId}`)
    }

    if (decision.allowed) {
      return { allowed: true, scope, retryAfterMs: 0 }
    }
    this.#rejected[scope] += 1
    this.#metrics?.inc('ha_rate_limited_total', 'Requests rejected by the rate limiter', {
      scope,
    })
    return { allowed: false, scope, retryAfterMs: decision.retryAfterMs }
  }

  rateLimitSnapshot(): RateLimitSnapshot {
    return {
      enabled: this.#enabled,
      limits: { ...this.#limits },
      tracked: {
        ip: this.#ipLimiter.size,
        user: this.#userLimiter.size,
        export: this.#exportLimiter.size,
        heavy: this.#heavyLimiter.size,
      },
      rejected: { ...this.#rejected },
    }
  }
}
