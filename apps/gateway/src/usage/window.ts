import type { UsageStatusClass } from '@hundred-artisans/shared'

/** epoch 毫秒 → epoch 分钟（UTC，向下取整）。 */
export function epochMinute(ms: number): number {
  return Math.floor(ms / 60_000)
}

/** HTTP 状态码 → 统计状态类；请求未完整结束（客户端中断等）记为 other。 */
export function statusClassOf(statusCode: number, completed: boolean): UsageStatusClass {
  if (!completed) return 'other'
  if (statusCode >= 200 && statusCode < 300) return '2xx'
  if (statusCode >= 300 && statusCode < 400) return '3xx'
  if (statusCode >= 400 && statusCode < 500) return '4xx'
  if (statusCode >= 500 && statusCode < 600) return '5xx'
  return 'other'
}

/** 时间戳按本地时区偏移换算出的日期（YYYY-MM-DD），与 SQL 的 date(x,'unixepoch') 同构。 */
export function localDay(ms: number, tzOffsetMinutes: number): string {
  return new Date(ms + tzOffsetMinutes * 60_000).toISOString().slice(0, 10)
}

/** 下一个本地午夜对应的 UTC 毫秒。 */
function nextLocalMidnight(ms: number, tzOffsetMinutes: number): number {
  const shifted = ms + tzOffsetMinutes * 60_000
  const shiftedNext = (Math.floor(shifted / 86_400_000) + 1) * 86_400_000
  return shiftedNext - tzOffsetMinutes * 60_000
}

export interface LocalDaySlice {
  day: string
  seconds: number
}

/**
 * 把一个运行区间按本地日切分并换算为秒。区间端点使用毫秒，
 * 半开区间 [start, end)：长度为 0 或倒置时返回空数组。
 */
export function splitIntervalByLocalDay(
  startMs: number,
  endMs: number,
  tzOffsetMinutes: number,
): LocalDaySlice[] {
  if (!(endMs > startMs)) return []
  const slices: LocalDaySlice[] = []
  let cursor = startMs
  while (cursor < endMs) {
    const boundary = Math.min(endMs, nextLocalMidnight(cursor, tzOffsetMinutes))
    const seconds = (boundary - cursor) / 1000
    if (seconds > 0) slices.push({ day: localDay(cursor, tzOffsetMinutes), seconds })
    cursor = boundary
  }
  return slices
}

/** 把 [start,end) 裁剪到窗口内；无交集返回 null。 */
export function clipInterval(
  startMs: number,
  endMs: number,
  windowStartMs: number,
  windowEndMs: number,
): { startMs: number; endMs: number } | null {
  const start = Math.max(startMs, windowStartMs)
  const end = Math.min(endMs, windowEndMs)
  return end > start ? { startMs: start, endMs: end } : null
}
