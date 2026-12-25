/**
 * 滑动窗口限流器（内存实现，单网关部署；与 known-limits §6 的单副本前提一致）。
 *
 * 每个 key 只保留窗口内的命中时间戳；被拒绝的请求不再计入（与登录失败限速器
 * 同语义：已经在上限的调用方继续施压不会延长自己的窗口）。条目数有硬上限，
 * 到顶时只清理全部过期的条目；若没有可清理的，新 key 匿名放行（不驱逐活跃
 * 条目、也不因单个维度被打满而拒绝所有人），活跃 key 的窗口照常生效。
 */

export interface LimitRule {
  /** 窗口内允许的请求数。 */
  limit: number
  /** 滑动窗口长度（毫秒）。 */
  windowMs: number
}

export interface LimitDecision {
  allowed: boolean
  /** 被拒绝时距离下一次可用的毫秒数；允许时为 0。 */
  retryAfterMs: number
  /** 当前窗口内剩余额度（拒绝时为 0）。 */
  remaining: number
}

const MAX_ENTRIES = 10_000
const SWEEP_INTERVAL = 512

export class SlidingWindowLimiter {
  readonly #rule: LimitRule
  readonly #now: () => Date
  readonly #entries = new Map<string, number[]>()
  #ops = 0

  constructor(rule: LimitRule, now: () => Date = () => new Date()) {
    this.#rule = rule
    this.#now = now
  }

  /** 跟踪中的 key 数量；状态页与测试使用。 */
  get size(): number {
    return this.#entries.size
  }

  /** 机会式清理：每 SWEEP_INTERVAL 次调用扫一遍已过期的条目。 */
  #maybeSweep(nowMs: number): void {
    this.#ops += 1
    if (this.#ops % SWEEP_INTERVAL !== 0) return
    for (const [key, hits] of this.#entries) {
      const live = hits.filter((at) => nowMs - at < this.#rule.windowMs)
      if (live.length === 0) this.#entries.delete(key)
      else this.#entries.set(key, live)
    }
  }

  hit(key: string): LimitDecision {
    const nowMs = this.#now().getTime()
    this.#maybeSweep(nowMs)

    const existing = this.#entries.get(key)
    const hits =
      existing === undefined
        ? []
        : existing.filter((at) => nowMs - at < this.#rule.windowMs)

    if (hits.length >= this.#rule.limit) {
      // 窗口内最早的命中滑出后才有额度。
      const retryAfterMs = Math.max(1, hits[0]! + this.#rule.windowMs - nowMs)
      this.#entries.set(key, hits)
      return { allowed: false, retryAfterMs, remaining: 0 }
    }

    if (existing === undefined && this.#entries.size >= MAX_ENTRIES) {
      const cleared = this.#cleanup(nowMs)
      if (!cleared) {
        // 所有条目都还活跃：放行但不跟踪，绝不驱逐别人的窗口。
        return { allowed: true, retryAfterMs: 0, remaining: this.#rule.limit - hits.length }
      }
    }

    hits.push(nowMs)
    this.#entries.set(key, hits)
    return {
      allowed: true,
      retryAfterMs: 0,
      remaining: this.#rule.limit - hits.length,
    }
  }

  /** 清理所有过期条目；返回是否腾出了位置。 */
  #cleanup(nowMs: number): boolean {
    for (const [key, hits] of this.#entries) {
      const live = hits.filter((at) => nowMs - at < this.#rule.windowMs)
      if (live.length === 0) this.#entries.delete(key)
      else this.#entries.set(key, live)
    }
    return this.#entries.size < MAX_ENTRIES
  }
}
