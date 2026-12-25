import type { UsageSessionEndReason } from '@hundred-artisans/shared'
import type { UsageStore } from './store.js'
import type {
  RunningTenantLike,
  TenantSessionRecorder,
  UsageEvent,
  UsageMinuteRow,
} from './types.js'
import { epochMinute } from './window.js'

const DAY_MS = 86_400_000

export interface UsageCollectorOptions {
  now?: () => Date
  /** 内存聚合键上限；触顶先刷盘，刷盘仍失败则丢弃本事件（只告警一次）。 */
  maxEntries?: number
  /** 明细保留天数（分钟聚合与已结束区间）。 */
  retentionDays?: number
  /** 旁路失败上报；传入时不会把用量故障升级成请求故障。 */
  onError?: (operation: string, error: unknown) => void
}

const SESSION_FAILURE_NOTE = 'usage session recording failed (request path unaffected)'

/**
 * 用量采集器：HTTP 事件先在内存按五元组聚合，周期性批量落库。
 *
 * 设计约束：`record()` 在请求的 onResponse 里同步执行，**永不抛错**；
 * 用量是旁路观测数据，任何采集/落库/清理失败都只能告警，不能影响主链路。
 * 崩溃最多丢一个刷盘窗口（默认 30 秒）。
 */
export class UsageCollector implements TenantSessionRecorder {
  readonly #store: UsageStore
  readonly #now: () => Date
  readonly #maxEntries: number
  readonly #retentionDays: number
  readonly #onError: ((operation: string, error: unknown) => void) | undefined
  #buffer = new Map<string, UsageMinuteRow>()
  #lastPruneAt = 0
  #warnedOverflow = false

  constructor(store: UsageStore, options: UsageCollectorOptions = {}) {
    this.#store = store
    this.#now = options.now ?? (() => new Date())
    this.#maxEntries = options.maxEntries ?? 10_000
    this.#retentionDays = options.retentionDays ?? 120
    this.#onError = options.onError
  }

  /** 记录一次 HTTP 请求；绝不抛错。 */
  record(event: UsageEvent): void {
    try {
      const bucketMinute = epochMinute(this.#now().getTime())
      const userId = event.userId ?? 0
      const apiKeyId = event.apiKeyId ?? 0
      const key = `${bucketMinute}|${userId}|${apiKeyId}|${event.routeClass}|${event.statusClass}`
      const duration = Math.max(0, Math.round(event.durationMs))

      const existing = this.#buffer.get(key)
      if (existing !== undefined) {
        existing.requestCount += 1
        existing.durationMsSum += duration
        existing.durationMsMax = Math.max(existing.durationMsMax, duration)
        return
      }

      if (this.#buffer.size >= this.#maxEntries) {
        this.flush()
        if (this.#buffer.size >= this.#maxEntries) {
          if (!this.#warnedOverflow) {
            this.#warnedOverflow = true
            this.#onError?.(
              'buffer_overflow',
              new Error(`usage buffer is full (${this.#maxEntries} keys); dropping new events`),
            )
          }
          return
        }
      }

      this.#buffer.set(key, {
        bucketMinute,
        userId,
        apiKeyId,
        routeClass: event.routeClass,
        statusClass: event.statusClass,
        requestCount: 1,
        durationMsSum: duration,
        durationMsMax: duration,
      })
    } catch (error) {
      this.#onError?.('record', error)
    }
  }

  /** 把内存聚合刷到数据库；失败时回灌缓冲，绝不抛错。 */
  flush(): void {
    if (this.#buffer.size === 0) return
    const snapshot = this.#buffer
    this.#buffer = new Map()
    try {
      this.#store.insertBatch([...snapshot.values()])
    } catch (error) {
      for (const [key, row] of snapshot) {
        const current = this.#buffer.get(key)
        if (current === undefined) {
          this.#buffer.set(key, row)
        } else {
          current.requestCount += row.requestCount
          current.durationMsSum += row.durationMsSum
          current.durationMsMax = Math.max(current.durationMsMax, row.durationMsMax)
        }
      }
      this.#onError?.('flush', error)
    }
  }

  /** 每天最多执行一次过期清理；失败只告警。 */
  pruneIfDue(): void {
    const nowMs = this.#now().getTime()
    if (nowMs - this.#lastPruneAt < DAY_MS) return
    this.#lastPruneAt = nowMs
    try {
      this.#store.pruneBefore(new Date(nowMs - this.#retentionDays * DAY_MS).toISOString())
    } catch (error) {
      this.#onError?.('prune', error)
    }
  }

  /** 启动对账；返回实际补开/补关的区间数。 */
  reconcile(running: RunningTenantLike[]): { opened: number; closed: number } {
    try {
      return this.#store.reconcileSessions(running, this.#now().toISOString())
    } catch (error) {
      this.#onError?.('reconcile', error)
      return { opened: 0, closed: 0 }
    }
  }

  sessionStarted(input: {
    userId: number
    username: string
    startedAt: string
    startedBy: number | null
  }): void {
    try {
      this.#store.sessionStarted(input)
    } catch (error) {
      this.#onError?.('session_started', new Error(SESSION_FAILURE_NOTE, { cause: error }))
    }
  }

  sessionEnded(input: { userId: number; reason: UsageSessionEndReason; endedAt: string }): void {
    try {
      this.#store.sessionEnded(input)
    } catch (error) {
      this.#onError?.('session_ended', new Error(SESSION_FAILURE_NOTE, { cause: error }))
    }
  }
}
