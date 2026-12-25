import type { Database } from 'better-sqlite3'
import type { FastifyInstance } from 'fastify'
import type { ReadyResult, ReadyService } from '../health.js'
import type { MetricsRegistry } from '../metrics.js'

export interface HealthRouteDeps {
  db: Database
  metrics: MetricsRegistry
  ready: ReadyService
  now: () => Date
}

/**
 * `/healthz`、`/readyz` 与 `/metrics`。
 *
 * 鉴权由 app.ts 的全局 preHandler 负责：`/healthz`、`/readyz` 公开；
 * `/metrics` 在配置 `HA_METRICS_TOKEN` 时只接受 Bearer 令牌，
 * 否则要求管理员会话（避免匿名泄露用户数与路由统计）。
 */
export function registerHealthRoutes(app: FastifyInstance, deps: HealthRouteDeps): void {
  app.get('/healthz', async () => ({ status: 'ok' }))

  app.get('/readyz', async (_request, reply) => {
    const result = await deps.ready.check()
    updateReadyGauges(deps.metrics, result)
    void reply.header('cache-control', 'no-store')
    if (result.status === 'degraded') return reply.code(503).send(result)
    return result
  })

  app.get('/metrics', async (_request, reply) => {
    const result = await deps.ready.check()
    updateReadyGauges(deps.metrics, result)
    refreshBusinessGauges(deps.metrics, deps.db, deps.now())
    return reply
      .header('cache-control', 'no-store')
      .type('text/plain; version=0.0.4; charset=utf-8')
      .send(deps.metrics.render())
  })
}

function updateReadyGauges(metrics: MetricsRegistry, result: ReadyResult): void {
  for (const [check, outcome] of Object.entries(result.checks)) {
    metrics.set(
      'ha_readyz_check',
      'Last readiness check per dependency (1 ok/disabled, 0 failed)',
      outcome.status === 'failed' ? 0 : 1,
      { check },
    )
  }
  metrics.set(
    'ha_readyz_status',
    'Overall readiness (1 ok, 0 degraded)',
    result.status === 'ok' ? 1 : 0,
  )
}

/**
 * 业务 gauge 在抓取时现算，避免另起刷新定时器；查询都是常量级
 * （users 按状态分组、未过期会话计数、SQLite page_count × page_size）。
 */
function refreshBusinessGauges(metrics: MetricsRegistry, db: Database, now: Date): void {
  const users = db
    .prepare('select status, count(*) as count from users group by status')
    .all() as Array<{ status: string; count: number }>
  for (const row of users) {
    metrics.set('ha_users', 'Users by status', row.count, { status: row.status })
  }

  const sessions = db
    .prepare('select count(*) as count from login_sessions where expires_at > ?')
    .get(now.toISOString()) as { count: number }
  metrics.set('ha_login_sessions_active', 'Active login sessions', sessions.count)

  const pageCount = db.pragma('page_count', { simple: true }) as number
  const pageSize = db.pragma('page_size', { simple: true }) as number
  metrics.set(
    'ha_db_size_bytes',
    'SQLite database size in bytes (page_count * page_size, excluding WAL)',
    pageCount * pageSize,
  )
}
