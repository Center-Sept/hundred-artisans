/**
 * 零依赖的用量柱状图几何计算：把「按日请求数」换算成内联 SVG 的 rect 坐标。
 *
 * 页面只负责把结果渲染成 `<rect class="usage-bar">` 与 `<title>`；这里不碰 DOM，
 * 便于单测覆盖跨月/跨年补齐、全零与空数据这些边界。
 */

export interface UsageChartInput {
  /** 本地日期 YYYY-MM-DD（与报表 groupBy=day 的行一致）。 */
  day: string
  requests: number
}

export interface UsageChartBar {
  day: string
  requests: number
  x: number
  y: number
  width: number
  height: number
}

export interface UsageChartGeometry {
  width: number
  height: number
  plot: { x: number; y: number; width: number; height: number }
  /** 峰值；全零或空数据时为 0（页面据此决定空态）。 */
  maxRequests: number
  bars: UsageChartBar[]
}

const DEFAULT_WIDTH = 720
const DEFAULT_HEIGHT = 180
const PADDING = { top: 12, right: 12, bottom: 24, left: 36 }
const DAY_MS = 86_400_000

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

function round(value: number): number {
  return Math.round(value * 100) / 100
}

/** Parses a calendar day as a UTC midnight; null for malformed or impossible dates. */
function dayToMs(day: string): number | null {
  if (!DAY_PATTERN.test(day)) return null
  const ms = Date.parse(`${day}T00:00:00.000Z`)
  if (!Number.isFinite(ms)) return null
  return new Date(ms).toISOString().slice(0, 10) === day ? ms : null
}

function msToDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * Builds the chart geometry. Missing calendar days between the first and last
 * row are zero-filled (UTC date arithmetic, so month/year boundaries and DST
 * never skip or repeat a day). An all-zero series keeps every bar at height 0
 * — never NaN — and an empty series returns no bars.
 */
export function buildUsageChart(
  rows: readonly UsageChartInput[],
  options: { width?: number; height?: number } = {},
): UsageChartGeometry {
  const width = options.width ?? DEFAULT_WIDTH
  const height = options.height ?? DEFAULT_HEIGHT
  const plot = {
    x: PADDING.left,
    y: PADDING.top,
    width: Math.max(0, width - PADDING.left - PADDING.right),
    height: Math.max(0, height - PADDING.top - PADDING.bottom),
  }

  const byDay = new Map<string, number>()
  for (const row of rows) {
    const ms = dayToMs(row.day)
    if (ms === null) continue
    const requests = Number.isFinite(row.requests) ? Math.max(0, Math.trunc(row.requests)) : 0
    byDay.set(row.day, (byDay.get(row.day) ?? 0) + requests)
  }

  const days = [...byDay.keys()].sort()
  const geometry: UsageChartGeometry = { width, height, plot, maxRequests: 0, bars: [] }
  if (days.length === 0) return geometry

  const firstMs = dayToMs(days[0] as string)
  const lastMs = dayToMs(days[days.length - 1] as string)
  if (firstMs === null || lastMs === null) return geometry

  const series: UsageChartInput[] = []
  for (let ms = firstMs; ms <= lastMs; ms += DAY_MS) {
    const day = msToDay(ms)
    series.push({ day, requests: byDay.get(day) ?? 0 })
  }

  const maxRequests = series.reduce((max, row) => Math.max(max, row.requests), 0)
  const scale = maxRequests === 0 ? 0 : plot.height / maxRequests
  const slot = series.length === 0 ? 0 : plot.width / series.length
  const gap = Math.min(6, slot * 0.2)
  const barWidth = Math.max(1, slot - gap)

  geometry.maxRequests = maxRequests
  geometry.bars = series.map((row, index) => {
    const barHeight = row.requests * scale
    return {
      day: row.day,
      requests: row.requests,
      x: round(plot.x + index * slot + gap / 2),
      y: round(plot.y + plot.height - barHeight),
      width: round(barWidth),
      height: round(barHeight),
    }
  })
  return geometry
}

/** Screen-reader summary for the rendered chart. */
export function usageChartLabel(geometry: UsageChartGeometry): string {
  if (geometry.bars.length === 0) return '按日请求数趋势：暂无数据'
  return `按日请求数趋势：${geometry.bars.length} 天，峰值 ${geometry.maxRequests} 次请求`
}
