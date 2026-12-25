import type { FastifyInstance, FastifyRequest } from 'fastify'
import {
  USAGE_DEFAULT_LIMIT,
  USAGE_DEFAULT_WINDOW_DAYS,
  USAGE_GROUP_BYS,
  USAGE_MAX_LIMIT,
  USAGE_MAX_TZ_OFFSET_MINUTES,
  USAGE_MAX_WINDOW_DAYS,
  type UsageGroupBy,
} from '@hundred-artisans/shared'
import type { ConcurrencyGate } from '../limits/gate.js'
import { withGate } from '../limits/http.js'
import type { UsageStore } from '../usage/store.js'

export interface AdminUsageRouteDeps {
  store: UsageStore
  now: () => Date
  /** 报表查询闸门（容量 1）：大窗口聚合与其它重活隔离，满员返回 503。 */
  reportGate?: ConcurrencyGate
}

const DAY_MS = 86_400_000
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
/** 带显式时区的 ISO 瞬时；无时区的时间按歧义拒绝，不做猜测。 */
const ISO_INSTANT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

function queryInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined
}

function isCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false
  const timestamp = Date.parse(`${value}T00:00:00.000Z`)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value
}

/** 日期边界：`YYYY-MM-DD`（UTC 日）或带时区的 ISO 瞬时。 */
type DateBound = { kind: 'day'; value: string } | { kind: 'instant'; value: string }

function parseBound(raw: unknown, errorCode: string): ParseResult<DateBound | undefined> {
  if (raw === undefined) return { ok: true, value: undefined }
  if (typeof raw !== 'string') return { ok: false, error: errorCode }
  if (isCalendarDate(raw)) return { ok: true, value: { kind: 'day', value: raw } }
  if (ISO_INSTANT_PATTERN.test(raw) && isCalendarDate(raw.slice(0, 10))) {
    const timestamp = Date.parse(raw)
    if (Number.isFinite(timestamp)) {
      return { ok: true, value: { kind: 'instant', value: new Date(timestamp).toISOString() } }
    }
  }
  return { ok: false, error: errorCode }
}

function parseFilterId(raw: unknown, errorCode: string): ParseResult<number | undefined> {
  if (raw === undefined) return { ok: true, value: undefined }
  const parsed = queryInteger(raw)
  if (parsed === undefined || parsed < 1) return { ok: false, error: errorCode }
  return { ok: true, value: parsed }
}

interface ParsedQuery {
  fromIso: string
  toIso: string
  tzOffsetMinutes: number
  projectId: number | null
  orgUnitId: number | null
}

/**
 * 解析窗口与过滤条件。缺省窗口 = 最近 7 天（以 now 为终点）；
 * 只给一端、倒置、跨度过大或时区越界都返回固定错误码。
 */
function parseQuery(
  request: FastifyRequest,
  now: () => Date,
): ParseResult<ParsedQuery> {
  const query = (request.query ?? {}) as Record<string, unknown>

  const tzRaw = queryInteger(query.tzOffsetMinutes)
  const tzOffsetMinutes = tzRaw ?? 0
  if (Math.abs(tzOffsetMinutes) > USAGE_MAX_TZ_OFFSET_MINUTES) {
    return { ok: false, error: 'invalid_tz_offset' }
  }

  const from = parseBound(query.from, 'invalid_from')
  if (!from.ok) return from
  const to = parseBound(query.to, 'invalid_to')
  if (!to.ok) return to
  if ((from.value === undefined) !== (to.value === undefined)) {
    return { ok: false, error: 'invalid_window' }
  }

  let fromIso: string
  let toIso: string
  if (from.value === undefined || to.value === undefined) {
    const toMs = now().getTime()
    fromIso = new Date(toMs - USAGE_DEFAULT_WINDOW_DAYS * DAY_MS).toISOString()
    toIso = new Date(toMs).toISOString()
  } else {
    fromIso =
      from.value.kind === 'day'
        ? `${from.value.value}T00:00:00.000Z`
        : from.value.value
    toIso = to.value.kind === 'day' ? `${to.value.value}T23:59:59.999Z` : to.value.value
  }

  const fromMs = Date.parse(fromIso)
  const toMs = Date.parse(toIso)
  if (fromMs > toMs) return { ok: false, error: 'invalid_window' }
  if (toMs - fromMs > USAGE_MAX_WINDOW_DAYS * DAY_MS) {
    return { ok: false, error: 'window_too_large' }
  }

  const projectId = parseFilterId(query.projectId, 'invalid_project_id')
  if (!projectId.ok) return projectId
  const orgUnitId = parseFilterId(query.orgUnitId, 'invalid_org_unit_id')
  if (!orgUnitId.ok) return orgUnitId

  return {
    ok: true,
    value: {
      fromIso,
      toIso,
      tzOffsetMinutes,
      projectId: projectId.value ?? null,
      orgUnitId: orgUnitId.value ?? null,
    },
  }
}

function parseGroupBy(raw: unknown): ParseResult<UsageGroupBy> {
  if (raw === undefined) return { ok: true, value: 'day' }
  if (typeof raw === 'string' && (USAGE_GROUP_BYS as readonly string[]).includes(raw)) {
    return { ok: true, value: raw as UsageGroupBy }
  }
  return { ok: false, error: 'invalid_group_by' }
}

function parseLimit(raw: unknown): number {
  const parsed = queryInteger(raw)
  if (parsed === undefined) return USAGE_DEFAULT_LIMIT
  return Math.min(Math.max(parsed, 1), USAGE_MAX_LIMIT)
}

function parseOffset(raw: unknown): number {
  const parsed = queryInteger(raw)
  if (parsed === undefined) return 0
  return Math.max(parsed, 0)
}

/**
 * 管理台用量报表：summary（KPI/运行时长）与 report（day/user/route 三种分组）。
 * `/api/admin` 前缀由全局 preHandler 统一要求管理员会话；两个端点都过 `report` 闸门。
 */
export function registerAdminUsageRoutes(app: FastifyInstance, deps: AdminUsageRouteDeps): void {
  app.get(
    '/api/admin/usage/summary',
    withGate(deps.reportGate, 5, async (request, reply) => {
      const parsed = parseQuery(request, deps.now)
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error })
      return deps.store.summary(parsed.value)
    }),
  )

  app.get(
    '/api/admin/usage/report',
    withGate(deps.reportGate, 5, async (request, reply) => {
      const parsed = parseQuery(request, deps.now)
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error })
      const query = (request.query ?? {}) as Record<string, unknown>
      const groupBy = parseGroupBy(query.groupBy)
      if (!groupBy.ok) return reply.code(400).send({ error: groupBy.error })
      return deps.store.report({
        ...parsed.value,
        groupBy: groupBy.value,
        limit: parseLimit(query.limit),
        offset: parseOffset(query.offset),
      })
    }),
  )
}
