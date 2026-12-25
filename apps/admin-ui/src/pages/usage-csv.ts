import {
  USAGE_ROUTE_CLASS_LABELS,
  maskDeep,
  type UsageDayRow,
  type UsageGroupBy,
  type UsageReportRow,
  type UsageRouteRow,
  type UsageUserRow,
} from '@hundred-artisans/shared'
import { csvField } from './csv'

/** 导出水印：与审计 CSV 同口径，记录导出人、时间与筛选条件摘要。 */
export interface UsageCsvWatermark {
  exportedBy: string
  /** ISO-8601 时间戳，写进水印行时按本地时区展示。 */
  exportedAt: string
  /** 导出时的筛选条件快照。 */
  filters: object
}

/** Formats a stored UTC timestamp in the viewer's local timezone. */
function formatLocalTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (value: number): string => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}

function averageMs(sum: number, requests: number): number {
  return requests > 0 ? Math.round(sum / requests) : 0
}

function statusCells(row: UsageReportRow): string[] {
  return [
    String(row.requests),
    String(row.status['2xx']),
    String(row.status['3xx']),
    String(row.status['4xx']),
    String(row.status['5xx']),
    String(row.status.other),
  ]
}

function dayCells(row: UsageDayRow): string[] {
  return [
    row.day,
    ...statusCells(row),
    String(row.users),
    String(row.apiKeys),
    String(averageMs(row.durationMsSum, row.requests)),
    String(row.durationMsMax),
    String(row.runtimeSeconds),
    String(row.sessions),
  ]
}

function userCells(row: UsageUserRow): string[] {
  const name =
    row.userId === 0 ? '匿名' : (row.displayName ?? row.username ?? `#${row.userId}`)
  return [
    name,
    row.username ?? '',
    ...statusCells(row),
    String(row.apiKeys),
    String(averageMs(row.durationMsSum, row.requests)),
    String(row.durationMsMax),
    String(row.runtimeSeconds),
    String(row.sessions),
  ]
}

function routeCells(row: UsageRouteRow): string[] {
  return [
    USAGE_ROUTE_CLASS_LABELS[row.routeClass] ?? row.routeClass,
    row.routeClass,
    ...statusCells(row),
    String(row.users),
    String(row.apiKeys),
    String(averageMs(row.durationMsSum, row.requests)),
    String(row.durationMsMax),
  ]
}

const HEADERS: Record<UsageGroupBy, string[]> = {
  day: [
    '日期',
    '请求数',
    '2xx',
    '3xx',
    '4xx',
    '5xx',
    '其它',
    '去重用户',
    'API Key',
    '平均耗时(ms)',
    '最大耗时(ms)',
    '运行时长(秒)',
    '运行区间数',
  ],
  user: [
    '用户',
    '用户名',
    '请求数',
    '2xx',
    '3xx',
    '4xx',
    '5xx',
    '其它',
    'API Key',
    '平均耗时(ms)',
    '最大耗时(ms)',
    '运行时长(秒)',
    '运行区间数',
  ],
  route: [
    '路由分类',
    '分类代码',
    '请求数',
    '2xx',
    '3xx',
    '4xx',
    '5xx',
    '其它',
    '去重用户',
    'API Key',
    '平均耗时(ms)',
    '最大耗时(ms)',
  ],
}

/**
 * Builds the CSV document for a usage report. Columns follow the groupBy in
 * use; every field goes through {@link csvField}, and the optional watermark
 * row makes the file traceable to a person, time and filter set. The returned
 * text has no BOM; the download helper adds one.
 */
export function buildUsageCsv(
  groupBy: UsageGroupBy,
  rows: readonly UsageReportRow[],
  watermark?: UsageCsvWatermark,
): string {
  const header = HEADERS[groupBy]
  const lines = [header.map(csvField).join(',')]
  for (const row of rows) {
    const cells =
      groupBy === 'day'
        ? dayCells(row as UsageDayRow)
        : groupBy === 'user'
          ? userCells(row as UsageUserRow)
          : routeCells(row as UsageRouteRow)
    lines.push(cells.map(csvField).join(','))
  }
  if (watermark !== undefined) {
    const cells = ['导出水印', formatLocalTime(watermark.exportedAt)]
    while (cells.length < header.length - 2) cells.push('')
    cells.push(`导出人：${watermark.exportedBy}`)
    cells.push(`筛选：${JSON.stringify(maskDeep(watermark.filters))}`)
    while (cells.length < header.length) cells.push('')
    lines.push(cells.slice(0, header.length).map(csvField).join(','))
  }
  return lines.join('\r\n')
}
