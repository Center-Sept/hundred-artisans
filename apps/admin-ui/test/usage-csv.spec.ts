import { maskDeep } from '@hundred-artisans/shared'
import { describe, expect, it } from 'vitest'
import { buildUsageCsv } from '../src/pages/usage-csv'

const WATERMARK = {
  exportedBy: '管理员',
  exportedAt: '2026-12-10T10:20:30.000Z',
  filters: { from: '2026-12-09T00:00:00.000Z', projectId: 2 },
}

const STATUS = { '2xx': 3, '3xx': 0, '4xx': 1, '5xx': 0, other: 0 }

function lastRow(text: string): string {
  const rows = text.split('\r\n')
  return rows[rows.length - 1] as string
}

describe('buildUsageCsv', () => {
  it('writes the day header and row in the groupBy order', () => {
    const csv = buildUsageCsv('day', [
      {
        day: '2026-12-09',
        requests: 4,
        status: STATUS,
        users: 2,
        apiKeys: 1,
        durationMsSum: 400,
        durationMsMax: 150,
        runtimeSeconds: 3600,
        sessions: 1,
      },
    ])
    const [header, row] = csv.split('\r\n')
    expect(header).toBe(
      '"日期","请求数","2xx","3xx","4xx","5xx","其它","去重用户","API Key","平均耗时(ms)","最大耗时(ms)","运行时长(秒)","运行区间数"',
    )
    expect(row).toBe('"2026-12-09","4","3","0","1","0","0","2","1","100","150","3600","1"')
  })

  it('neutralizes formula prefixes in user names and quotes embedded quotes', () => {
    const csv = buildUsageCsv('user', [
      {
        userId: 2,
        username: 'alice',
        displayName: '=HYPERLINK("http://evil","x")',
        requests: 1,
        status: STATUS,
        apiKeys: 0,
        durationMsSum: 10,
        durationMsMax: 10,
        runtimeSeconds: 60,
        sessions: 1,
      },
      {
        userId: 0,
        username: null,
        displayName: null,
        requests: 1,
        status: STATUS,
        apiKeys: 0,
        durationMsSum: 10,
        durationMsMax: 10,
        runtimeSeconds: 0,
        sessions: 0,
      },
    ])
    const rows = csv.split('\r\n')
    expect(rows[1]).toContain(
      `"'=HYPERLINK(""http://evil"",""x"")"`,
    )
    expect(rows[2]).toContain('"匿名",""')
  })

  it('labels route rows with the shared class labels', () => {
    const csv = buildUsageCsv('route', [
      {
        routeClass: 'open_api',
        requests: 2,
        status: STATUS,
        users: 1,
        apiKeys: 1,
        durationMsSum: 20,
        durationMsMax: 12,
      },
    ])
    const row = csv.split('\r\n')[1] as string
    expect(row.startsWith('"Open API","open_api"')).toBe(true)
  })

  it('appends a masked watermark as the last row', () => {
    const csv = buildUsageCsv(
      'day',
      [
        {
          day: '2026-12-09',
          requests: 1,
          status: STATUS,
          users: 1,
          apiKeys: 0,
          durationMsSum: 10,
          durationMsMax: 10,
          runtimeSeconds: 0,
          sessions: 0,
        },
      ],
      WATERMARK,
    )
    const rows = csv.split('\r\n')
    expect(rows).toHaveLength(3)
    const watermark = rows[2] as string
    expect(watermark).toContain('"导出水印"')
    expect(watermark).toContain('"导出人：管理员"')
    expect(watermark).toContain(JSON.stringify(maskDeep({ ...WATERMARK.filters })).replace(/"/g, '""'))
  })
})
