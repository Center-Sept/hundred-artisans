import { expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'
import { MetricsRegistry } from '../src/metrics'

const PASSWORD = 'Metrics-Test-Pass-1'

interface SetupOptions {
  metricsToken?: string
  probeDocker?: () => Promise<boolean>
}

async function setup(options: SetupOptions = {}) {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'admin','admin')").run()
  const passwordHash = await hashPassword(PASSWORD)
  db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (1,'alice','Alice',1,?,'active','2026-01-01',0)`,
  ).run(passwordHash)
  const metrics = new MetricsRegistry()
  const app = buildApp({
    db,
    sessions: new SessionStore(db),
    metrics,
    metricsToken: options.metricsToken,
    probeDocker: options.probeDocker,
  })
  return { db, app, metrics }
}

async function login(app: ReturnType<typeof buildApp>): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'alice', password: PASSWORD },
  })
  expect(res.statusCode).toBe(200)
  return String(res.headers['set-cookie']).split(';')[0]!
}

test('registry renders counters, gauges and cumulative histograms with escaped labels', () => {
  const metrics = new MetricsRegistry()
  metrics.inc('ha_http_requests_total', 'requests', {
    method: 'GET',
    route: '/a"b',
    status: '200',
  })
  metrics.inc(
    'ha_http_requests_total',
    'requests',
    { method: 'GET', route: '/a"b', status: '200' },
    2,
  )
  metrics.set('ha_up', 'up', 1)
  metrics.observe('ha_http_request_duration_seconds', 'duration', 0.03, {
    method: 'GET',
    route: '/a',
  })

  const text = metrics.render()
  expect(text).toContain('# TYPE ha_http_requests_total counter')
  expect(text).toContain(
    'ha_http_requests_total{method="GET",route="/a\\"b",status="200"} 3',
  )
  expect(text).toContain('ha_up 1')
  expect(text).toContain(
    'ha_http_request_duration_seconds_bucket{method="GET",route="/a",le="0.025"} 0',
  )
  expect(text).toContain(
    'ha_http_request_duration_seconds_bucket{method="GET",route="/a",le="0.05"} 1',
  )
  expect(text).toContain(
    'ha_http_request_duration_seconds_bucket{method="GET",route="/a",le="+Inf"} 1',
  )
  expect(text).toContain(
    'ha_http_request_duration_seconds_sum{method="GET",route="/a"} 0.03',
  )
  expect(text).toContain(
    'ha_http_request_duration_seconds_count{method="GET",route="/a"} 1',
  )
})

test('/readyz reports db ok and optional checks disabled', async () => {
  const { app } = await setup()
  const res = await app.inject({ method: 'GET', url: '/readyz' })
  expect(res.statusCode).toBe(200)
  const body = res.json() as {
    status: string
    checks: Record<string, { status: string }>
  }
  expect(body.status).toBe('ok')
  expect(body.checks.db).toMatchObject({ status: 'ok' })
  expect(['ok', 'disabled']).toContain(body.checks.secrets?.status)
  expect(body.checks.docker).toMatchObject({ status: 'disabled' })
})

test('/readyz fails when the docker proxy probe fails', async () => {
  const { app } = await setup({ probeDocker: async () => false })
  const res = await app.inject({ method: 'GET', url: '/readyz' })
  expect(res.statusCode).toBe(503)
  const body = res.json() as {
    status: string
    checks: Record<string, { status: string; detail?: string }>
  }
  expect(body.status).toBe('degraded')
  expect(body.checks.docker).toEqual({
    status: 'failed',
    detail: 'docker_proxy_unreachable',
  })
})

test('/readyz fails when the database is not writable', async () => {
  const { app, db } = await setup()
  db.close()
  const res = await app.inject({ method: 'GET', url: '/readyz' })
  expect(res.statusCode).toBe(503)
  const body = res.json() as { checks: Record<string, { status: string }> }
  expect(body.checks.db).toMatchObject({ status: 'failed' })
  await app.close()
})

test('/metrics requires an admin session when no token is configured', async () => {
  const { app } = await setup()
  const anonymous = await app.inject({ method: 'GET', url: '/metrics' })
  expect(anonymous.statusCode).toBe(401)

  const cookie = await login(app)
  const res = await app.inject({ method: 'GET', url: '/metrics', headers: { cookie } })
  expect(res.statusCode).toBe(200)
  expect(res.headers['content-type']).toContain('text/plain')
  expect(res.body).toContain('# TYPE ha_http_requests_total counter')
  expect(res.body).toContain('ha_login_attempts_total{result="success"} 1')
  expect(res.body).toContain('ha_users{status="active"} 1')
  expect(res.body).toContain('ha_db_size_bytes')
  expect(res.body).toContain('ha_readyz_check{check="db"} 1')
})

test('/metrics accepts the configured bearer token without a session', async () => {
  const token = 'metrics-token-for-test'
  const { app } = await setup({ metricsToken: token })
  const denied = await app.inject({ method: 'GET', url: '/metrics' })
  expect(denied.statusCode).toBe(401)
  const wrong = await app.inject({
    method: 'GET',
    url: '/metrics',
    headers: { authorization: 'Bearer nope' },
  })
  expect(wrong.statusCode).toBe(401)
  const ok = await app.inject({
    method: 'GET',
    url: '/metrics',
    headers: { authorization: `Bearer ${token}` },
  })
  expect(ok.statusCode).toBe(200)
})

test('HTTP metrics count requests by route and status', async () => {
  const { app } = await setup()
  const cookie = await login(app)
  await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })
  const res = await app.inject({ method: 'GET', url: '/metrics', headers: { cookie } })
  expect(res.statusCode).toBe(200)
  expect(res.body).toContain(
    'ha_http_requests_total{method="GET",route="/api/auth/me",status="200"} 1',
  )
  expect(res.body).toContain(
    'ha_http_requests_total{method="POST",route="/api/auth/login",status="200"} 1',
  )
  expect(res.body).toContain(
    'ha_http_request_duration_seconds_count{method="GET",route="/api/auth/me"} 1',
  )
})
