import type { Database } from 'better-sqlite3'
import {
  USAGE_ROUTE_CLASSES,
  type UsageApproximation,
  type UsageDayRow,
  type UsageReport,
  type UsageReportRow,
  type UsageRouteClass,
  type UsageRouteRow,
  type UsageSessionEndReason,
  type UsageStatusCounts,
  type UsageSummary,
  type UsageUserRow,
} from '@hundred-artisans/shared'
import type {
  RunningTenantLike,
  UsageMinuteRow,
  UsageQueryWindow,
  UsageReportQuery,
} from './types.js'
import { clipInterval, epochMinute, splitIntervalByLocalDay } from './window.js'

const PRUNE_BATCH = 1000

interface AggregateRow {
  grp: string | number | null
  requests: number | null
  s_2xx: number | null
  s_3xx: number | null
  s_4xx: number | null
  s_5xx: number | null
  s_other: number | null
  duration_sum: number | null
  duration_max: number | null
  users: number | null
  api_keys: number | null
  anonymous: number | null
}

interface SessionRow {
  user_id: number
  started_at: string
  ended_at: string | null
}

interface UserRow {
  id: number
  username: string
  display_name: string
}

interface FilterClause {
  sql: string
  params: unknown[]
}

function num(value: number | null | undefined): number {
  return value ?? 0
}

function parseIso(value: string, field: string): number {
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) throw new Error(`invalid usage window: ${field} is not an ISO timestamp`)
  return ms
}

function statusCounts(row: AggregateRow): UsageStatusCounts {
  return {
    '2xx': num(row.s_2xx),
    '3xx': num(row.s_3xx),
    '4xx': num(row.s_4xx),
    '5xx': num(row.s_5xx),
    other: num(row.s_other),
  }
}

function emptyStatusCounts(): UsageStatusCounts {
  return { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 }
}

/**
 * 用量账本的读写层。
 *
 * 写路径（insertBatch / 运行区间）与读路径（summary / report）都在这里：
 * 聚合 SQL 用 0 哨兵口径（user_id/api_key_id = 0 表示匿名 / 非 Open API），
 * 成员过滤按「当前」关系回算并在响应里带上 approximation 声明。
 */
export class UsageStore {
  readonly #db: Database
  readonly #now: () => Date

  constructor(db: Database, now: () => Date = () => new Date()) {
    this.#db = db
    this.#now = now
  }

  insertBatch(rows: UsageMinuteRow[]): void {
    if (rows.length === 0) return
    const stmt = this.#db.prepare(`
      insert into usage_http_minute
        (bucket_minute, user_id, api_key_id, route_class, status_class,
         request_count, duration_ms_sum, duration_ms_max)
      values
        (@bucketMinute, @userId, @apiKeyId, @routeClass, @statusClass,
         @requestCount, @durationMsSum, @durationMsMax)
      on conflict (bucket_minute, user_id, api_key_id, route_class, status_class) do update set
        request_count = request_count + excluded.request_count,
        duration_ms_sum = duration_ms_sum + excluded.duration_ms_sum,
        duration_ms_max = max(duration_ms_max, excluded.duration_ms_max)
    `)
    // 整批一个事务：采集缓冲最多 1 万个键，失败时整批回滚，
    // 收集器才能安全地把快照回灌（部分提交会导致重复计数）。
    const apply = this.#db.transaction((batch: UsageMinuteRow[]) => {
      for (const row of batch) stmt.run(row)
    })
    apply(rows)
  }

  /** 开启运行区间；已有未结束区间时幂等返回 false。 */
  sessionStarted(input: {
    userId: number
    username: string
    startedAt: string
    startedBy: number | null
  }): boolean {
    const nowIso = this.#now().toISOString()
    const info = this.#db
      .prepare(
        `insert into tenant_sessions
           (user_id, username, started_at, ended_at, end_reason, started_by, created_at, updated_at)
         select @userId, @username, @startedAt, null, null, @startedBy, @nowIso, @nowIso
         where not exists (
           select 1 from tenant_sessions where user_id = @userId and ended_at is null
         )`,
      )
      .run({ ...input, nowIso })
    return info.changes > 0
  }

  /** 结束运行区间；没有未结束区间时返回 false。 */
  sessionEnded(input: {
    userId: number
    reason: UsageSessionEndReason
    endedAt: string
  }): boolean {
    const info = this.#db
      .prepare(
        `update tenant_sessions
            set ended_at = @endedAt, end_reason = @reason, updated_at = @endedAt
          where user_id = @userId and ended_at is null`,
      )
      .run(input)
    return info.changes > 0
  }

  /**
   * 启动对账：账本里未结束但容器已不在运行的区间补结束（reconcile），
   * 运行中但账本缺区间的按最近一次 tenant.start/tenant.restart 审计时间补开。
   * 网关停机期间的变化只能这样近似，文档按网关口径说明。
   */
  reconcileSessions(running: RunningTenantLike[], nowIso: string): {
    opened: number
    closed: number
  } {
    const openRows = this.#db
      .prepare('select user_id, username, started_at from tenant_sessions where ended_at is null')
      .all() as { user_id: number; username: string; started_at: string }[]
    const runningIds = new Set(running.map((tenant) => tenant.userId))
    let closed = 0
    for (const row of openRows) {
      if (!runningIds.has(row.user_id)) {
        if (this.sessionEnded({ userId: row.user_id, reason: 'reconcile', endedAt: nowIso })) {
          closed += 1
        }
      }
    }

    const openIds = new Set(openRows.map((row) => row.user_id))
    let opened = 0
    for (const tenant of running) {
      if (openIds.has(tenant.userId)) continue
      const start = this.#db
        .prepare(
          `select created_at from audit_events
            where kind in ('tenant.start','tenant.restart') and target = ?
            order by id desc limit 1`,
        )
        .get(tenant.username) as { created_at: string } | undefined
      const startedAt = start?.created_at ?? nowIso
      if (
        this.sessionStarted({
          userId: tenant.userId,
          username: tenant.username,
          startedAt,
          startedBy: null,
        })
      ) {
        opened += 1
      }
    }
    return { opened, closed }
  }

  /** 清理过期用量：分钟聚合按桶时间、运行区间按结束时间。分批删除避免长事务。 */
  pruneBefore(beforeIso: string, batchSize = PRUNE_BATCH): { minutes: number; sessions: number } {
    const thresholdMinute = epochMinute(parseIso(beforeIso, 'before'))
    let minutes = 0
    for (;;) {
      const info = this.#db
        .prepare(
          `delete from usage_http_minute where rowid in (
             select rowid from usage_http_minute where bucket_minute < ? limit ?
           )`,
        )
        .run(thresholdMinute, batchSize)
      minutes += info.changes
      if (info.changes < batchSize) break
    }

    let sessions = 0
    for (;;) {
      const info = this.#db
        .prepare(
          `delete from tenant_sessions where id in (
             select id from tenant_sessions
              where ended_at is not null and ended_at < ? limit ?
           )`,
        )
        .run(beforeIso, batchSize)
      sessions += info.changes
      if (info.changes < batchSize) break
    }
    return { minutes, sessions }
  }

  summary(window: UsageQueryWindow): UsageSummary {
    const windowStartMs = parseIso(window.fromIso, 'from')
    const windowEndMs = parseIso(window.toIso, 'to')
    if (windowEndMs < windowStartMs) throw new Error('invalid usage window: to < from')

    const aggregate = this.#aggregate(window, null)[0]
    const sessions = this.#sessionRows(window)
    const runtime = this.#runtimeTotals(sessions, windowStartMs, windowEndMs)

    const filter = this.#userFilter(window)
    const openRow = this.#db
      .prepare(
        `select count(*) as n from tenant_sessions where ended_at is null${
          filter === null ? '' : ` and ${filter.sql}`
        }`,
      )
      .get(...(filter?.params ?? [])) as { n: number }

    return {
      from: window.fromIso,
      to: window.toIso,
      tzOffsetMinutes: window.tzOffsetMinutes,
      requests: {
        total: num(aggregate?.requests),
        status: aggregate === undefined ? emptyStatusCounts() : statusCounts(aggregate),
        users: num(aggregate?.users),
        apiKeys: num(aggregate?.api_keys),
        anonymousRequests: num(aggregate?.anonymous),
        durationMsSum: num(aggregate?.duration_sum),
        durationMsMax: num(aggregate?.duration_max),
      },
      runtime: {
        sessions: runtime.sessions,
        runtimeSeconds: runtime.runtimeSeconds,
        activeUsers: runtime.activeUsers,
        openSessions: num(openRow.n),
      },
      approximation: this.#approximation(window),
    }
  }

  report(query: UsageReportQuery): UsageReport {
    const windowStartMs = parseIso(query.fromIso, 'from')
    const windowEndMs = parseIso(query.toIso, 'to')
    if (windowEndMs < windowStartMs) throw new Error('invalid usage window: to < from')

    const allRows =
      query.groupBy === 'day'
        ? this.#dayRows(query, windowStartMs, windowEndMs)
        : query.groupBy === 'user'
          ? this.#userRows(query, windowStartMs, windowEndMs)
          : this.#routeRows(query)

    return {
      groupBy: query.groupBy,
      from: query.fromIso,
      to: query.toIso,
      tzOffsetMinutes: query.tzOffsetMinutes,
      rows: allRows.slice(query.offset, query.offset + query.limit),
      total: allRows.length,
      limit: query.limit,
      offset: query.offset,
      approximation: this.#approximation(query),
    }
  }

  #dayRows(query: UsageReportQuery, windowStartMs: number, windowEndMs: number): UsageDayRow[] {
    const byDay = new Map<string, UsageDayRow>()
    for (const aggregate of this.#aggregate(query, 'day')) {
      const day = String(aggregate.grp ?? '')
      byDay.set(day, {
        day,
        requests: num(aggregate.requests),
        status: statusCounts(aggregate),
        users: num(aggregate.users),
        apiKeys: num(aggregate.api_keys),
        durationMsSum: num(aggregate.duration_sum),
        durationMsMax: num(aggregate.duration_max),
        runtimeSeconds: 0,
        sessions: 0,
      })
    }

    for (const session of this.#sessionRows(query)) {
      const clipped = clipInterval(
        parseIso(session.started_at, 'started_at'),
        session.ended_at === null ? this.#now().getTime() : parseIso(session.ended_at, 'ended_at'),
        windowStartMs,
        windowEndMs,
      )
      if (clipped === null) continue
      for (const slice of splitIntervalByLocalDay(
        clipped.startMs,
        clipped.endMs,
        query.tzOffsetMinutes,
      )) {
        let row = byDay.get(slice.day)
        if (row === undefined) {
          row = {
            day: slice.day,
            requests: 0,
            status: emptyStatusCounts(),
            users: 0,
            apiKeys: 0,
            durationMsSum: 0,
            durationMsMax: 0,
            runtimeSeconds: 0,
            sessions: 0,
          }
          byDay.set(slice.day, row)
        }
        row.runtimeSeconds += slice.seconds
        row.sessions += 1
      }
    }

    return [...byDay.values()]
      .map((row) => ({ ...row, runtimeSeconds: Math.round(row.runtimeSeconds) }))
      .sort((left, right) => left.day.localeCompare(right.day))
  }

  #userRows(query: UsageReportQuery, windowStartMs: number, windowEndMs: number): UsageUserRow[] {
    const byUser = new Map<number, UsageUserRow>()
    for (const aggregate of this.#aggregate(query, 'user')) {
      const userId = num(aggregate.grp as number)
      byUser.set(userId, {
        userId,
        username: null,
        displayName: null,
        requests: num(aggregate.requests),
        status: statusCounts(aggregate),
        apiKeys: num(aggregate.api_keys),
        durationMsSum: num(aggregate.duration_sum),
        durationMsMax: num(aggregate.duration_max),
        runtimeSeconds: 0,
        sessions: 0,
      })
    }

    const runtimeMs = new Map<number, number>()
    for (const session of this.#sessionRows(query)) {
      const clipped = clipInterval(
        parseIso(session.started_at, 'started_at'),
        session.ended_at === null ? this.#now().getTime() : parseIso(session.ended_at, 'ended_at'),
        windowStartMs,
        windowEndMs,
      )
      if (clipped === null) continue
      runtimeMs.set(session.user_id, (runtimeMs.get(session.user_id) ?? 0) + (clipped.endMs - clipped.startMs))
      let row = byUser.get(session.user_id)
      if (row === undefined) {
        row = {
          userId: session.user_id,
          username: null,
          displayName: null,
          requests: 0,
          status: emptyStatusCounts(),
          apiKeys: 0,
          durationMsSum: 0,
          durationMsMax: 0,
          runtimeSeconds: 0,
          sessions: 0,
        }
        byUser.set(session.user_id, row)
      }
      row.sessions += 1
    }

    const ids = [...byUser.keys()].filter((id) => id !== 0)
    if (ids.length > 0) {
      const placeholders = ids.map(() => '?').join(',')
      const users = this.#db
        .prepare(`select id, username, display_name from users where id in (${placeholders})`)
        .all(...ids) as UserRow[]
      for (const user of users) {
        const row = byUser.get(user.id)
        if (row !== undefined) {
          row.username = user.username
          row.displayName = user.display_name
        }
      }
    }

    return [...byUser.values()]
      .map((row) => ({
        ...row,
        runtimeSeconds: Math.round((runtimeMs.get(row.userId) ?? 0) / 1000),
      }))
      .sort((left, right) => {
        const anonymous = (left.userId === 0 ? 1 : 0) - (right.userId === 0 ? 1 : 0)
        if (anonymous !== 0) return anonymous
        if (right.requests !== left.requests) return right.requests - left.requests
        return left.userId - right.userId
      })
  }

  #routeRows(query: UsageReportQuery): UsageRouteRow[] {
    const order = new Map<UsageRouteClass, number>(
      USAGE_ROUTE_CLASSES.map((routeClass, index) => [routeClass, index]),
    )
    return this.#aggregate(query, 'route')
      .map((aggregate) => ({
        routeClass: String(aggregate.grp ?? 'other') as UsageRouteClass,
        requests: num(aggregate.requests),
        status: statusCounts(aggregate),
        users: num(aggregate.users),
        apiKeys: num(aggregate.api_keys),
        durationMsSum: num(aggregate.duration_sum),
        durationMsMax: num(aggregate.duration_max),
      }))
      .sort((left, right) => {
        if (right.requests !== left.requests) return right.requests - left.requests
        return (order.get(left.routeClass) ?? 99) - (order.get(right.routeClass) ?? 99)
      })
  }

  #aggregate(window: UsageQueryWindow, groupBy: 'day' | 'user' | 'route' | null): AggregateRow[] {
    const filter = this.#userFilter(window)
    const fromMinute = epochMinute(parseIso(window.fromIso, 'from'))
    const toMinute = epochMinute(parseIso(window.toIso, 'to'))

    let selectParams: unknown[] = []
    let groupExpr = "''"
    let groupClause = ''
    if (groupBy === 'day') {
      groupExpr = "date(bucket_minute * 60 + ? * 60, 'unixepoch')"
      selectParams = [window.tzOffsetMinutes]
      groupClause = ' group by grp'
    } else if (groupBy === 'user') {
      groupExpr = 'user_id'
      groupClause = ' group by grp'
    } else if (groupBy === 'route') {
      groupExpr = 'route_class'
      groupClause = ' group by grp'
    }

    const where = ['bucket_minute between ? and ?']
    const params: unknown[] = [...selectParams, fromMinute, toMinute]
    if (filter !== null) {
      where.push(filter.sql)
      params.push(...filter.params)
    }

    return this.#db
      .prepare(
        `select ${groupExpr} as grp,
                sum(request_count) as requests,
                sum(case when status_class = '2xx' then request_count else 0 end) as s_2xx,
                sum(case when status_class = '3xx' then request_count else 0 end) as s_3xx,
                sum(case when status_class = '4xx' then request_count else 0 end) as s_4xx,
                sum(case when status_class = '5xx' then request_count else 0 end) as s_5xx,
                sum(case when status_class = 'other' then request_count else 0 end) as s_other,
                sum(duration_ms_sum) as duration_sum,
                max(duration_ms_max) as duration_max,
                count(distinct case when user_id <> 0 then user_id end) as users,
                count(distinct case when api_key_id <> 0 then api_key_id end) as api_keys,
                sum(case when user_id = 0 then request_count else 0 end) as anonymous
           from usage_http_minute
          where ${where.join(' and ')}${groupClause}`,
      )
      .all(...params) as AggregateRow[]
  }

  #sessionRows(window: UsageQueryWindow): SessionRow[] {
    const filter = this.#userFilter(window)
    const where = ['started_at <= ?', '(ended_at is null or ended_at >= ?)']
    const params: unknown[] = [window.toIso, window.fromIso]
    if (filter !== null) {
      where.push(filter.sql)
      params.push(...filter.params)
    }
    return this.#db
      .prepare(
        `select user_id, started_at, ended_at from tenant_sessions where ${where.join(' and ')}`,
      )
      .all(...params) as SessionRow[]
  }

  #runtimeTotals(
    sessions: SessionRow[],
    windowStartMs: number,
    windowEndMs: number,
  ): { sessions: number; runtimeSeconds: number; activeUsers: number } {
    const nowMs = this.#now().getTime()
    const users = new Set<number>()
    let totalMs = 0
    let count = 0
    for (const session of sessions) {
      const clipped = clipInterval(
        parseIso(session.started_at, 'started_at'),
        session.ended_at === null ? nowMs : parseIso(session.ended_at, 'ended_at'),
        windowStartMs,
        windowEndMs,
      )
      if (clipped === null) continue
      count += 1
      users.add(session.user_id)
      totalMs += clipped.endMs - clipped.startMs
    }
    return { sessions: count, runtimeSeconds: Math.round(totalMs / 1000), activeUsers: users.size }
  }

  /**
   * 成员过滤：项目按当前成员、组织按当前主岗所在子树（活动单元）。
   * 两个过滤条件是 AND 关系；匿名（user_id = 0）自然被排除。
   */
  #userFilter(window: UsageQueryWindow): FilterClause | null {
    const clauses: string[] = []
    const params: unknown[] = []
    if (window.projectId !== null && window.projectId !== undefined) {
      clauses.push('user_id in (select user_id from project_members where project_id = ?)')
      params.push(window.projectId)
    }
    if (window.orgUnitId !== null && window.orgUnitId !== undefined) {
      const nowIso = this.#now().toISOString()
      clauses.push(`user_id in (
        select m.user_id
          from user_org_memberships m
          join org_units u on u.id = m.org_unit_id
         where m.is_primary = 1
           and u.status = 'active'
           and u.path like (select path from org_units where id = ?) || '%'
           and m.effective_from <= ?
           and (m.effective_to is null or m.effective_to > ?)
      )`)
      params.push(window.orgUnitId, nowIso, nowIso)
    }
    if (clauses.length === 0) return null
    return { sql: clauses.join(' and '), params }
  }

  #approximation(window: UsageQueryWindow): UsageApproximation | null {
    const project = window.projectId != null ? 'current_members' : null
    const org = window.orgUnitId != null ? 'current_primary_post_subtree' : null
    if (project === null && org === null) return null
    return {
      project,
      org,
      note: '项目/组织归属按当前成员关系与当前主岗回算；历史窗口内的成员变化不会还原。',
    }
  }
}

export type { UsageReportRow }
