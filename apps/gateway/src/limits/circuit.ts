/**
 * 按 key 的连续失败熔断器。
 *
 * 当前唯一使用方是集成探测（ProbeService）：某个外部系统连续探测失败后，
 * 冷却期内不再发起真实外呼，直接返回 circuit_open，避免每个管理员点击都把
 * 1.5s 超时重新走一遍。冷却结束后自动半开放行，下一次探测成功即复位。
 *
 * key 集合是固定的集成键，条目不设上限。
 */
import type { MetricsRegistry } from '../metrics.js'

export interface CircuitBreakerOptions {
  /** 连续失败多少次后熔断（默认 3）。 */
  failureThreshold?: number
  /** 熔断冷却时长（毫秒，默认 60s）。 */
  cooldownMs?: number
  now?: () => Date
  metrics?: MetricsRegistry
}

export interface CircuitCheck {
  open: boolean
  retryAfterMs: number
  /** 最近一次真实失败的时间（ISO）；从未失败为 null。 */
  lastFailureAt: string | null
}

export interface CircuitEntryView extends CircuitCheck {
  key: string
  consecutiveFailures: number
}

interface Entry {
  consecutiveFailures: number
  /** 熔断截止时间（epoch ms）；未熔断为 null。 */
  openedUntil: number | null
  lastFailureAt: number | null
}

const DEFAULT_FAILURE_THRESHOLD = 3
const DEFAULT_COOLDOWN_MS = 60_000

export class CircuitBreaker {
  readonly #threshold: number
  readonly #cooldownMs: number
  readonly #now: () => Date
  readonly #metrics: MetricsRegistry | undefined
  readonly #entries = new Map<string, Entry>()

  constructor(options: CircuitBreakerOptions = {}) {
    this.#threshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD
    this.#cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS
    this.#now = options.now ?? (() => new Date())
    this.#metrics = options.metrics
  }

  #entry(key: string): Entry {
    const existing = this.#entries.get(key)
    if (existing !== undefined) return existing
    const entry: Entry = { consecutiveFailures: 0, openedUntil: null, lastFailureAt: null }
    this.#entries.set(key, entry)
    return entry
  }

  /** 只读状态：冷却是否已到期也按当前时间判断，但不复位计数。 */
  state(key: string): CircuitCheck {
    const entry = this.#entries.get(key)
    if (entry === undefined || entry.openedUntil === null) {
      return { open: false, retryAfterMs: 0, lastFailureAt: null }
    }
    const nowMs = this.#now().getTime()
    const retryAfterMs = entry.openedUntil - nowMs
    return {
      open: retryAfterMs > 0,
      retryAfterMs: Math.max(0, retryAfterMs),
      lastFailureAt: entry.lastFailureAt === null ? null : new Date(entry.lastFailureAt).toISOString(),
    }
  }

  /**
   * 探测前调用：冷却已到期时复位熔断并放行（半开），否则返回 open。
   */
  check(key: string): CircuitCheck {
    const entry = this.#entries.get(key)
    if (entry === undefined || entry.openedUntil === null) {
      return { open: false, retryAfterMs: 0, lastFailureAt: null }
    }
    const nowMs = this.#now().getTime()
    if (entry.openedUntil <= nowMs) {
      // 冷却结束：清空计数，下一次真实探测决定是否重新熔断。
      entry.openedUntil = null
      entry.consecutiveFailures = 0
      this.#metrics?.set(
        'ha_probe_circuit_state',
        'Integration probe circuit (1 open, 0 closed)',
        0,
        { integration: key },
      )
      return {
        open: false,
        retryAfterMs: 0,
        lastFailureAt:
          entry.lastFailureAt === null ? null : new Date(entry.lastFailureAt).toISOString(),
      }
    }
    return {
      open: true,
      retryAfterMs: entry.openedUntil - nowMs,
      lastFailureAt:
        entry.lastFailureAt === null ? null : new Date(entry.lastFailureAt).toISOString(),
    }
  }

  recordSuccess(key: string): void {
    const entry = this.#entry(key)
    entry.consecutiveFailures = 0
    entry.openedUntil = null
    this.#metrics?.set(
      'ha_probe_circuit_state',
      'Integration probe circuit (1 open, 0 closed)',
      0,
      { integration: key },
    )
  }

  recordFailure(key: string): void {
    const entry = this.#entry(key)
    const nowMs = this.#now().getTime()
    entry.consecutiveFailures += 1
    entry.lastFailureAt = nowMs
    if (entry.openedUntil === null && entry.consecutiveFailures >= this.#threshold) {
      entry.openedUntil = nowMs + this.#cooldownMs
      this.#metrics?.inc(
        'ha_probe_circuit_open_total',
        'Integration probe circuit opened after consecutive failures',
        { integration: key },
      )
      this.#metrics?.set(
        'ha_probe_circuit_state',
        'Integration probe circuit (1 open, 0 closed)',
        1,
        { integration: key },
      )
    }
  }

  /** 状态页使用：返回所有有记录的集成及其熔断状态。 */
  snapshot(): CircuitEntryView[] {
    return [...this.#entries.entries()]
      .map(([key, entry]) => {
        const check = this.state(key)
        return {
          key,
          open: check.open,
          retryAfterMs: check.retryAfterMs,
          lastFailureAt: check.lastFailureAt,
          consecutiveFailures: entry.consecutiveFailures,
        }
      })
      .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
  }
}
