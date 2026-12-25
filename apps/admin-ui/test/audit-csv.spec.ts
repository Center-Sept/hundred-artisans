import { describe, expect, it, vi } from 'vitest'
import { buildAuditCsv, formatAuditTime } from '../src/pages/audit-csv'
import type { AuditEvent } from '../src/api'

const HEADER = '"时间","事件","事件代码","操作者","对象","详情"'

/** Same local-time formatting the page applies to stored UTC timestamps. */
function localTimestamp(iso: string): string {
  const date = new Date(iso)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}

function event(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id: 1,
    kind: 'user.update',
    actorId: 1,
    target: 'bob',
    detail: { roleId: 3, status: 'disabled' },
    ip: null,
    userAgent: null,
    requestId: null,
    before: null,
    after: null,
    createdAt: '2026-12-01T09:00:00.000Z',
    ...overrides,
  }
}

describe('buildAuditCsv', () => {
  it('writes a quoted header and one quoted row per event', () => {
    const csv = buildAuditCsv([event()], () => '管理员（root）')
    const lines = csv.split('\r\n')

    expect(lines).toHaveLength(2)
    expect(lines[0]).toBe(HEADER)
    expect(lines[1]).toBe(
      [
        `"${localTimestamp('2026-12-01T09:00:00.000Z')}"`,
        '"更新用户"',
        '"user.update"',
        '"管理员（root）"',
        '"bob"',
        '"{""roleId"":3,""status"":""disabled""}"',
      ].join(','),
    )
    // The builder never adds the BOM; the download helper does.
    expect(csv.charCodeAt(0)).not.toBe(0xfeff)
  })

  it('falls back to the raw kind, resolves actors through the callback and blanks null targets', () => {
    const actorLabel = vi.fn((actorId: number | null) => (actorId === null ? '系统' : `用户${actorId}`))
    const csv = buildAuditCsv(
      [
        event({ kind: 'mystery.event', actorId: null, target: null, detail: {} }),
        event({ id: 2, kind: 'tenant.idle_stop', actorId: 42, detail: { reason: 'idle' } }),
      ],
      actorLabel,
    )
    const lines = csv.split('\r\n')

    expect(lines[1]).toContain('"mystery.event","mystery.event","系统",""')
    expect(lines[2]).toContain('"空闲停止租户","tenant.idle_stop","用户42","bob"')
    expect(actorLabel).toHaveBeenCalledWith(null)
    expect(actorLabel).toHaveBeenCalledWith(42)
  })

  it('escapes quotes, commas and newlines inside quoted fields', () => {
    const csv = buildAuditCsv(
      [
        event({
          kind: 'mystery.event',
          actorId: null,
          target: 'a,"b"\nc',
          detail: { note: 'x,y' },
        }),
      ],
      () => '系统',
    )
    const row = csv.split('\r\n')[1]

    // The newline stays inside the quoted field, so the document still has
    // exactly two logical lines (header + row).
    expect(csv.split('\r\n')).toHaveLength(2)
    expect(row).toContain('"a,""b""\nc"')
    expect(row).toContain('"{""note"":""x,y""}"')
  })

  it('neutralizes spreadsheet formula prefixes in user-controlled fields', () => {
    const csv = buildAuditCsv(
      [
        event({
          kind: 'mystery.event',
          target: '=HYPERLINK("http://evil.example","click")',
          detail: { note: '@SUM(1+1)' },
        }),
        event({ id: 2, kind: 'mystery.event', target: '+cmd', detail: {} }),
        event({ id: 3, kind: 'mystery.event', target: '-1', detail: {} }),
        event({ id: 4, kind: 'mystery.event', target: '\n=SUM(1+1)', detail: {} }),
        event({ id: 5, kind: 'mystery.event', target: '  +cmd', detail: {} }),
      ],
      () => '=root',
    )
    const rows = csv.split('\r\n')

    // A leading apostrophe stops Excel/LibreOffice from evaluating the cell.
    expect(rows[1]).toContain(`"'=root"`)
    expect(rows[1]).toContain(`"'=HYPERLINK(""http://evil.example"",""click"")"`)
    // Inside JSON the @ is not the first character of the field, so it is safe.
    expect(rows[1]).toContain(`"{""note"":""@SUM(1+1)""}"`)
    expect(rows[2]).toContain(`"'+cmd"`)
    expect(rows[3]).toContain(`"'-1"`)
    // A newline or leading whitespace before the formula trigger is neutralized too.
    expect(rows[4]).toContain(`"'\n=SUM(1+1)"`)
    expect(rows[5]).toContain(`"'  +cmd"`)
  })

  it('returns only the header for an empty result set', () => {
    expect(buildAuditCsv([], () => '系统')).toBe(HEADER)
  })

  it('applies the shared masking rules to the detail column', () => {
    const csv = buildAuditCsv(
      [
        event({
          detail: {
            email: 'alice@example.com',
            phone: ['138', '0012', '3456'].join(''),
            employee_no: 'EMP-0012',
            password: 'hunter2',
          },
        }),
      ],
      () => '管理员',
    )

    expect(csv).toContain('a***@example.com')
    expect(csv).toContain('138****3456')
    expect(csv).toContain('***12')
    expect(csv).not.toContain('hunter2')
    expect(csv).not.toContain('"password"')
    expect(csv).not.toContain('alice@example.com')
  })

  it('appends a watermark row with exporter, time, purpose and filters', () => {
    const csv = buildAuditCsv([event()], () => '系统', {
      exportedBy: '管理员（root）',
      exportedAt: '2026-12-09T10:00:00.000Z',
      purpose: '审计核查',
      filters: { kind: 'user.create', actor: 1, from: '2026-12-01T00:00:00.000Z' },
    })
    const rows = csv.split('\r\n')
    expect(rows).toHaveLength(3)
    const watermark = rows[2]!
    expect(watermark).toContain('"导出水印","export.watermark","管理员（root）","审计核查"')
    expect(watermark).toContain('user.create')
    expect(watermark).toContain('2026-12-01T00:00:00.000Z')
  })

  it('formats times in local time and leaves unparsable input unchanged', () => {
    expect(formatAuditTime('2026-12-01T09:00:00.000Z')).toBe(
      localTimestamp('2026-12-01T09:00:00.000Z'),
    )
    expect(formatAuditTime('not-a-date')).toBe('not-a-date')
  })
})
