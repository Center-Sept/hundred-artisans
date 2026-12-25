import { describe, expect, test, vi } from 'vitest'
import { migrate, openDb } from '../src/db'
import { UsageCollector } from '../src/usage/collector'
import { UsageStore } from '../src/usage/store'
import type { UsageEvent } from '../src/usage/types'

const NOW = '2026-12-10T18:00:00.000Z'

type Db = ReturnType<typeof openDb>

function setup(options: { maxEntries?: number; onError?: (op: string, error: unknown) => void } = {}) {
  const db = openDb(':memory:')
  migrate(db)
  const store = new UsageStore(db, () => new Date(NOW))
  const collector = new UsageCollector(store, {
    now: () => new Date(NOW),
    retentionDays: 120,
    ...options,
  })
  return { db, store, collector }
}

function event(overrides: Partial<UsageEvent> = {}): UsageEvent {
  return {
    routeClass: 'admin',
    userId: 1,
    apiKeyId: null,
    statusClass: '2xx',
    durationMs: 12,
    ...overrides,
  }
}

describe('UsageCollector', () => {
  test('aggregates equal events into a single minute row', () => {
    const { db, collector } = setup()
    collector.record(event({ durationMs: 10 }))
    collector.record(event({ durationMs: 40 }))
    collector.record(event({ durationMs: 20 }))
    collector.flush()

    const rows = db.prepare('select * from usage_http_minute').all() as {
      bucket_minute: number
      user_id: number
      api_key_id: number
      route_class: string
      status_class: string
      request_count: number
      duration_ms_sum: number
      duration_ms_max: number
    }[]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      user_id: 1,
      api_key_id: 0,
      route_class: 'admin',
      status_class: '2xx',
      request_count: 3,
      duration_ms_sum: 70,
      duration_ms_max: 40,
    })
    collector.flush()
    expect((db.prepare('select count(*) as n from usage_http_minute').get() as { n: number }).n).toBe(
      1,
    )
    db.close()
  })

  test('maps anonymous and Open API identities to sentinels', () => {
    const { db, collector } = setup()
    collector.record(event({ userId: null, apiKeyId: 9, statusClass: '4xx' }))
    collector.flush()
    const row = db.prepare('select user_id, api_key_id from usage_http_minute').get() as {
      user_id: number
      api_key_id: number
    }
    expect(row).toEqual({ user_id: 0, api_key_id: 9 })
    db.close()
  })

  test('a failed flush re-buffers the snapshot without losing counts', () => {
    let calls = 0
    const inserted: { requestCount: number }[] = []
    const store = {
      insertBatch: (rows: { requestCount: number }[]) => {
        calls += 1
        if (calls === 1) throw new Error('disk full')
        inserted.push(...rows)
      },
    } as unknown as UsageStore
    const onError = vi.fn()
    const collector = new UsageCollector(store, {
      now: () => new Date(NOW),
      onError,
    })

    collector.record(event())
    collector.record(event())
    collector.flush()
    expect(onError).toHaveBeenCalledWith('flush', expect.any(Error))
    expect(inserted).toHaveLength(0)

    collector.flush()
    expect(inserted).toHaveLength(1)
    expect(inserted[0].requestCount).toBe(2)
  })

  test('overflow drops new keys without throwing and warns once', () => {
    const store = {
      insertBatch: () => {
        throw new Error('always failing')
      },
    } as unknown as UsageStore
    const onError = vi.fn()
    const collector = new UsageCollector(store, {
      now: () => new Date(NOW),
      maxEntries: 1,
      onError,
    })

    expect(() => {
      collector.record(event({ routeClass: 'admin' }))
      collector.record(event({ routeClass: 'api' }))
      collector.record(event({ routeClass: 'auth' }))
    }).not.toThrow()

    const overflowCalls = onError.mock.calls.filter(([operation]) => operation === 'buffer_overflow')
    expect(overflowCalls).toHaveLength(1)
  })

  test('session recorder failures never propagate', () => {
    const store = {
      sessionStarted: () => {
        throw new Error('db down')
      },
      sessionEnded: () => {
        throw new Error('db down')
      },
    } as unknown as UsageStore
    const onError = vi.fn()
    const collector = new UsageCollector(store, { now: () => new Date(NOW), onError })

    expect(() =>
      collector.sessionStarted({
        userId: 1,
        username: 'root',
        startedAt: NOW,
        startedBy: null,
      }),
    ).not.toThrow()
    expect(() => collector.sessionEnded({ userId: 1, reason: 'stop', endedAt: NOW })).not.toThrow()
    expect(onError.mock.calls.map(([operation]) => operation)).toEqual([
      'session_started',
      'session_ended',
    ])
  })

  test('pruneIfDue runs at most once per day', () => {
    const pruneBefore = vi.fn()
    const store = { pruneBefore } as unknown as UsageStore
    let nowMs = Date.parse(NOW)
    const collector = new UsageCollector(store, { now: () => new Date(nowMs), retentionDays: 120 })

    collector.pruneIfDue()
    collector.pruneIfDue()
    expect(pruneBefore).toHaveBeenCalledTimes(1)
    expect(pruneBefore).toHaveBeenCalledWith(
      new Date(Date.parse(NOW) - 120 * 86_400_000).toISOString(),
    )

    nowMs += 86_400_000
    collector.pruneIfDue()
    expect(pruneBefore).toHaveBeenCalledTimes(2)
  })
})
