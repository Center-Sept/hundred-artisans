interface Entry {
  /** Timestamps (ms) of recent failures still inside the window. */
  failures: number[]
  /** Epoch ms at which the current lock expires. */
  lockedUntil?: number
}

export interface AttemptResult {
  allowed: boolean
  retryAfterMs: number
}

/**
 * Hard cap on tracked keys. At the cap only entries whose failures have all
 * aged out are evicted; if none are eligible, a new key is admitted untracked
 * rather than evicting a live lock (fail-open bypass) or denying every new
 * login (global DoS).
 */
const MAX_ENTRIES = 10_000

/** How many `attempt` calls between opportunistic expired-entry sweeps. */
const SWEEP_INTERVAL = 256

/**
 * In-memory, per-key failure limiter for login attempts. A key is locked once
 * it accumulates `maxFailures` failures inside `windowMs`; the lock expires
 * when the oldest counted failure falls out of the window.
 */
export class LoginRateLimiter {
  readonly #maxFailures: number
  readonly #windowMs: number
  readonly #now: () => Date
  readonly #entries = new Map<string, Entry>()
  #ops = 0

  constructor(
    maxFailures = 5,
    windowMs = 15 * 60 * 1000,
    now: () => Date = () => new Date(),
  ) {
    this.#maxFailures = maxFailures
    this.#windowMs = windowMs
    this.#now = now
  }

  /** Number of tracked keys; exposed for observability and tests. */
  get size(): number {
    return this.#entries.size
  }

  /** Drops failures that have aged out of the sliding window. */
  #prune(entry: Entry, nowMs: number): void {
    entry.failures = entry.failures.filter((at) => nowMs - at < this.#windowMs)
  }

  /** Returns the remaining lock in ms, or null when the entry is not locked. */
  #lockedRetry(entry: Entry, nowMs: number): number | null {
    if (entry.failures.length >= this.#maxFailures) {
      // The window slides with the failure timestamps, so the lock ends when
      // the oldest surviving failure expires rather than at a fixed deadline.
      const until = entry.failures[0] + this.#windowMs
      if (until > nowMs) return until - nowMs
    }
    if (entry.lockedUntil !== undefined && entry.lockedUntil > nowMs) {
      return entry.lockedUntil - nowMs
    }
    return null
  }

  /** True when an entry still protects a live lock or has failures in the window. */
  #isLive(entry: Entry, nowMs: number): boolean {
    if (entry.failures.length > 0) return true
    return entry.lockedUntil !== undefined && entry.lockedUntil > nowMs
  }

  /** Opportunistically removes entries with no live failures or lock. */
  #maybeSweep(nowMs: number): void {
    this.#ops += 1
    if (this.#ops % SWEEP_INTERVAL !== 0) return

    for (const [key, entry] of this.#entries) {
      this.#prune(entry, nowMs)
      if (!this.#isLive(entry, nowMs)) {
        this.#entries.delete(key)
      }
    }
  }

  /**
   * Ensures there is room for one more key. Only entries whose failures have
   * all aged out (and whose lock is not active) are evicted. Returns false when
   * the map is at the cap and every entry is still live, so callers can admit
   * the key untracked instead of dropping a live lock or denying all logins.
   */
  #makeRoom(nowMs: number): boolean {
    if (this.#entries.size < MAX_ENTRIES) return true
    for (const [key, entry] of this.#entries) {
      this.#prune(entry, nowMs)
      if (!this.#isLive(entry, nowMs)) {
        this.#entries.delete(key)
      }
    }
    return this.#entries.size < MAX_ENTRIES
  }

  check(key: string): AttemptResult {
    const nowMs = this.#now().getTime()
    const entry = this.#entries.get(key)
    if (entry === undefined) return { allowed: true, retryAfterMs: 0 }

    this.#prune(entry, nowMs)

    const retryAfterMs = this.#lockedRetry(entry, nowMs)
    if (retryAfterMs !== null) {
      entry.lockedUntil = nowMs + retryAfterMs
      return { allowed: false, retryAfterMs }
    }

    if (entry.failures.length === 0) {
      this.#entries.delete(key)
    }
    return { allowed: true, retryAfterMs: 0 }
  }

  /**
   * Reserves one login attempt for `key` and returns whether it may proceed.
   * The failure is recorded synchronously, before any password verification
   * awaits, so concurrent requests cannot all observe "under the limit" and
   * overshoot. Locked keys are not recorded again.
   */
  attempt(key: string): AttemptResult {
    const nowMs = this.#now().getTime()
    this.#maybeSweep(nowMs)

    const existing = this.#entries.get(key)
    if (existing === undefined && !this.#makeRoom(nowMs)) {
      // Every tracked entry is still live. Admit untracked: never evict a live
      // lock and never deny new keys globally. Tracked keys still enforce
      // their own windows and locks.
      return { allowed: true, retryAfterMs: 0 }
    }

    const entry = existing ?? { failures: [] }
    this.#prune(entry, nowMs)

    const lockedFor = this.#lockedRetry(entry, nowMs)
    if (lockedFor !== null) {
      entry.lockedUntil = nowMs + lockedFor
      this.#entries.set(key, entry)
      return { allowed: false, retryAfterMs: lockedFor }
    }

    entry.failures.push(nowMs)
    entry.lockedUntil =
      entry.failures.length >= this.#maxFailures
        ? entry.failures[0] + this.#windowMs
        : undefined
    this.#entries.set(key, entry)
    return { allowed: true, retryAfterMs: 0 }
  }

  recordFailure(key: string): void {
    const nowMs = this.#now().getTime()
    const existing = this.#entries.get(key)
    // Keep the map bounded without ever evicting a live entry; a new key that
    // cannot make room simply is not recorded (production uses `attempt`).
    if (existing === undefined && !this.#makeRoom(nowMs)) return

    const entry = existing ?? { failures: [] }
    this.#prune(entry, nowMs)
    entry.failures.push(nowMs)
    entry.lockedUntil =
      entry.failures.length >= this.#maxFailures
        ? entry.failures[0] + this.#windowMs
        : undefined
    this.#entries.set(key, entry)
  }

  /** Clears all failures for a key; call after a successful login. */
  reset(key: string): void {
    this.#entries.delete(key)
  }
}
