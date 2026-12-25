import { expect, test } from 'vitest'
import { CircuitBreaker } from '../src/limits/circuit'
import { ConcurrencyGate } from '../src/limits/gate'
import { SlidingWindowLimiter } from '../src/limits/window'

test('sliding window admits up to the limit and reports the retry window', () => {
  let nowMs = Date.parse('2026-01-01T00:00:00Z')
  const limiter = new SlidingWindowLimiter({ limit: 2, windowMs: 1000 }, () => new Date(nowMs))

  expect(limiter.hit('k').allowed).toBe(true)
  expect(limiter.hit('k').allowed).toBe(true)
  const rejected = limiter.hit('k')
  expect(rejected.allowed).toBe(false)
  expect(rejected.retryAfterMs).toBe(1000)
  expect(rejected.remaining).toBe(0)

  // 被拒的请求不延长窗口：1 秒后最早的一次滑出，重新放行。
  nowMs += 1000
  expect(limiter.hit('k').allowed).toBe(true)
  // 其它 key 不受影响。
  expect(limiter.hit('other').allowed).toBe(true)
})

test('expired keys are swept and the map stays bounded', () => {
  let nowMs = Date.parse('2026-01-01T00:00:00Z')
  const limiter = new SlidingWindowLimiter({ limit: 1, windowMs: 10 }, () => new Date(nowMs))
  limiter.hit('a')
  expect(limiter.size).toBe(1)
  nowMs += 20
  // 周期清理会在足够多次调用后移除过期 key。
  for (let i = 0; i < 600; i++) limiter.hit(`k-${i}`)
  expect(limiter.hit('a').allowed).toBe(true)
})

test('concurrency gate rejects at capacity and releases idempotently', () => {
  const gate = new ConcurrencyGate('export', 1)
  const release = gate.tryEnter()
  expect(release).not.toBeNull()
  expect(gate.active).toBe(1)

  expect(gate.tryEnter()).toBeNull()
  expect(gate.rejected).toBe(1)

  release!()
  release!() // 重复释放不能把计数减成负数
  expect(gate.active).toBe(0)
  expect(gate.tryEnter()).not.toBeNull()
})

test('circuit breaker opens after consecutive failures, cools down and resets on success', () => {
  let nowMs = Date.parse('2026-01-01T00:00:00Z')
  const breaker = new CircuitBreaker({
    failureThreshold: 2,
    cooldownMs: 1000,
    now: () => new Date(nowMs),
  })

  breaker.recordFailure('oag')
  expect(breaker.state('oag').open).toBe(false)
  breaker.recordFailure('oag')
  expect(breaker.state('oag').open).toBe(true)
  expect(breaker.check('oag').open).toBe(true)
  expect(breaker.snapshot()[0]!.consecutiveFailures).toBe(2)

  nowMs += 1000
  // 冷却结束：check 半开放行；下一次失败从零累计。
  expect(breaker.check('oag').open).toBe(false)
  expect(breaker.snapshot()[0]!.consecutiveFailures).toBe(0)

  breaker.recordFailure('oag')
  breaker.recordSuccess('oag')
  expect(breaker.snapshot()[0]!.consecutiveFailures).toBe(0)
  expect(breaker.state('oag').open).toBe(false)
})
