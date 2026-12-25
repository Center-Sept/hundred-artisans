import { describe, expect, test } from 'vitest'
import {
  clipInterval,
  epochMinute,
  localDay,
  splitIntervalByLocalDay,
  statusClassOf,
} from '../src/usage/window'

describe('usage window helpers', () => {
  test('statusClassOf maps status codes and incomplete requests', () => {
    expect(statusClassOf(204, true)).toBe('2xx')
    expect(statusClassOf(302, true)).toBe('3xx')
    expect(statusClassOf(404, true)).toBe('4xx')
    expect(statusClassOf(500, true)).toBe('5xx')
    expect(statusClassOf(100, true)).toBe('other')
    expect(statusClassOf(200, false)).toBe('other')
  })

  test('epochMinute floors milliseconds to UTC minutes', () => {
    expect(epochMinute(Date.parse('2026-12-10T08:00:59.999Z'))).toBe(
      Date.parse('2026-12-10T08:00:00Z') / 60_000,
    )
  })

  test('localDay shifts by the configured offset', () => {
    const utc = Date.parse('2026-12-10T23:30:00.000Z')
    expect(localDay(utc, 0)).toBe('2026-12-10')
    expect(localDay(utc, 480)).toBe('2026-12-11')
    expect(localDay(utc, -300)).toBe('2026-12-10')
  })

  test('splitIntervalByLocalDay splits at local midnight with positive offset', () => {
    // UTC+8：15:00Z–18:00Z = 本地 23:00–次日 02:00，跨本地午夜。
    const slices = splitIntervalByLocalDay(
      Date.parse('2026-12-10T15:00:00.000Z'),
      Date.parse('2026-12-10T18:00:00.000Z'),
      480,
    )
    expect(slices).toEqual([
      { day: '2026-12-10', seconds: 3600 },
      { day: '2026-12-11', seconds: 7200 },
    ])
  })

  test('splitIntervalByLocalDay splits with negative offset', () => {
    // UTC-5：04:00Z–06:00Z = 本地 23:00–次日 01:00。
    const slices = splitIntervalByLocalDay(
      Date.parse('2026-12-11T04:00:00.000Z'),
      Date.parse('2026-12-11T06:00:00.000Z'),
      -300,
    )
    expect(slices).toEqual([
      { day: '2026-12-10', seconds: 3600 },
      { day: '2026-12-11', seconds: 3600 },
    ])
  })

  test('splitIntervalByLocalDay handles empty and reversed intervals', () => {
    const t = Date.parse('2026-12-10T08:00:00.000Z')
    expect(splitIntervalByLocalDay(t, t, 480)).toEqual([])
    expect(splitIntervalByLocalDay(t, t - 1000, 480)).toEqual([])
  })

  test('clipInterval clips to the window and rejects no-overlap', () => {
    const start = Date.parse('2026-12-10T00:00:00.000Z')
    const end = Date.parse('2026-12-10T02:00:00.000Z')
    expect(
      clipInterval(
        Date.parse('2026-12-09T20:00:00.000Z'),
        Date.parse('2026-12-10T01:00:00.000Z'),
        start,
        end,
      ),
    ).toEqual({ startMs: start, endMs: Date.parse('2026-12-10T01:00:00.000Z') })
    expect(
      clipInterval(
        Date.parse('2026-12-09T20:00:00.000Z'),
        Date.parse('2026-12-09T22:00:00.000Z'),
        start,
        end,
      ),
    ).toBeNull()
  })
})
