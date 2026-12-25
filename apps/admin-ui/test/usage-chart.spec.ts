import { describe, expect, it } from 'vitest'
import { buildUsageChart, usageChartLabel } from '../src/pages/usage-chart'

describe('buildUsageChart', () => {
  it('zero-fills missing days across month and year boundaries', () => {
    const chart = buildUsageChart([
      { day: '2026-12-30', requests: 3 },
      { day: '2027-01-02', requests: 1 },
    ])
    expect(chart.bars.map((bar) => bar.day)).toEqual([
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
    ])
    expect(chart.bars.map((bar) => bar.requests)).toEqual([3, 0, 0, 1])
    expect(chart.maxRequests).toBe(3)
  })

  it('scales bars against the plot height with the peak at the top', () => {
    const chart = buildUsageChart(
      [
        { day: '2026-12-09', requests: 3 },
        { day: '2026-12-10', requests: 0 },
      ],
      { width: 200, height: 100 },
    )
    // plot: x=36, y=12, width=152, height=64
    expect(chart.plot).toEqual({ x: 36, y: 12, width: 152, height: 64 })
    expect(chart.bars[0]).toMatchObject({ day: '2026-12-09', requests: 3, y: 12, height: 64 })
    expect(chart.bars[1]).toMatchObject({ day: '2026-12-10', requests: 0, height: 0 })
    expect(chart.bars[1]?.y).toBe(76)
    for (const bar of chart.bars) {
      for (const value of [bar.x, bar.y, bar.width, bar.height]) {
        expect(Number.isFinite(value)).toBe(true)
      }
    }
  })

  it('keeps every bar at height 0 without NaN for an all-zero series', () => {
    const chart = buildUsageChart([
      { day: '2026-12-09', requests: 0 },
      { day: '2026-12-10', requests: 0 },
    ])
    expect(chart.maxRequests).toBe(0)
    expect(chart.bars.every((bar) => bar.height === 0)).toBe(true)
    expect(chart.bars.every((bar) => Number.isFinite(bar.y) && Number.isFinite(bar.width))).toBe(
      true,
    )
    expect(usageChartLabel(chart)).toContain('峰值 0 次请求')
  })

  it('returns an empty geometry for no rows and ignores malformed days', () => {
    expect(buildUsageChart([]).bars).toEqual([])
    expect(usageChartLabel(buildUsageChart([]))).toContain('暂无数据')

    const chart = buildUsageChart([
      { day: 'not-a-day', requests: 9 },
      { day: '2026-02-30', requests: 4 },
      { day: '2026-03-01', requests: -5 },
    ])
    expect(chart.bars.map((bar) => bar.day)).toEqual(['2026-03-01'])
    expect(chart.bars[0]?.requests).toBe(0)
  })
})
