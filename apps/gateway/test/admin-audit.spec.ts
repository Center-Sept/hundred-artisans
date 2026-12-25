import { expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'
import { AuditLog } from '../src/audit'

// Deterministic fixture that satisfies the password policy; not a secret.
const PASSWORD = ['Audit', 'Root', '1'].join('')
const PLANTED_SECRET = ['Plant', 'ed', 'Secret', '1'].join('')

type App = ReturnType<typeof buildApp>
type Headers = { cookie: string; 'x-csrf-token': string }

async function setupApp() {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  const hash = await hashPassword(PASSWORD)
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values " +
      "(1,'root','Root',1,?,'2026-01-01',0),(2,'bob','Bob',2,?,'2026-01-01',0)",
  ).run(hash, hash)
  const sessions = new SessionStore(db)
  testSessions = sessions
  const app = buildApp({ db, sessions })
  return { db, app }
}

function rawCookies(setCookie: string | string[] | undefined): string[] {
  expect(setCookie).toBeDefined()
  return Array.isArray(setCookie) ? setCookie.map(String) : [String(setCookie)]
}

function cookieValue(cookies: string[], name: string): string | undefined {
  for (const raw of cookies) {
    const pair = raw.split(';')[0]
    const separator = pair.indexOf('=')
    if (separator === -1) continue
    if (pair.slice(0, separator) !== name) continue
    return pair.slice(separator + 1)
  }
  return undefined
}

async function login(app: App, username = 'root'): Promise<string[]> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username, password: PASSWORD },
  })
  expect(res.statusCode).toBe(200)
  return rawCookies(res.headers['set-cookie'])
}

// The audit listing tests assert exact counts over a seeded fixture. Going
// through the login route would append an `auth.login` event to every fixture
// (and shift the chain head), so mint the admin session directly instead.
// Login auditing itself is covered by auth-routes/mfa-routes specs.
let testSessions: SessionStore
const TEST_CSRF = 'test-csrf-token'

function adminHeaders(): Headers {
  const token = testSessions.create(1)
  return {
    cookie: `ha_session=${token}; ha_csrf=${TEST_CSRF}`,
    'x-csrf-token': TEST_CSRF,
  }
}

function seedEvents(db: ReturnType<typeof openDb>): AuditLog {
  let clock = Date.parse('2026-12-01T00:00:00.000Z')
  const audit = new AuditLog(db, () => new Date(clock))
  audit.record({ kind: 'user.create', actorId: 1, target: 'alice', detail: { roleId: 2 } })
  clock += 1000
  audit.record({ kind: 'user.update', actorId: 1, target: 'alice', detail: { status: 'disabled' } })
  clock += 1000
  audit.record({ kind: 'role.update', actorId: 1, target: '开发', detail: { roleId: 2 } })
  return audit
}

test('admin lists audit events newest first with pagination totals', async () => {
  const { db, app } = await setupApp()
  seedEvents(db)
  const headers = adminHeaders()

  const first = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?limit=2&offset=0',
    headers,
  })
  expect(first.statusCode).toBe(200)
  const firstBody = first.json() as {
    events: Array<Record<string, unknown>>
    total: number
  }
  expect(firstBody.total).toBe(3)
  expect(firstBody.events).toHaveLength(2)
  expect(firstBody.events.map((event) => event.kind)).toEqual(['role.update', 'user.update'])

  const second = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?limit=2&offset=2',
    headers,
  })
  expect(second.statusCode).toBe(200)
  const secondBody = second.json() as { events: Array<Record<string, unknown>>; total: number }
  expect(secondBody.total).toBe(3)
  expect(secondBody.events.map((event) => event.kind)).toEqual(['user.create'])
})

test('audit pagination defaults to limit 50 and clamps limit and offset', async () => {
  const { db, app } = await setupApp()
  seedEvents(db)
  const headers = adminHeaders()

  const defaults = await app.inject({ method: 'GET', url: '/api/admin/audit', headers })
  expect(defaults.statusCode).toBe(200)
  expect((defaults.json() as { events: unknown[] }).events).toHaveLength(3)

  const clampedLow = await app.inject({ method: 'GET', url: '/api/admin/audit?limit=0', headers })
  expect(clampedLow.statusCode).toBe(200)
  expect((clampedLow.json() as { events: unknown[] }).events).toHaveLength(1)

  const clampedHigh = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?limit=9999',
    headers,
  })
  expect(clampedHigh.statusCode).toBe(200)
  expect((clampedHigh.json() as { events: unknown[] }).events).toHaveLength(3)

  const negativeOffset = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?limit=1&offset=-5',
    headers,
  })
  expect(negativeOffset.statusCode).toBe(200)
  expect((negativeOffset.json() as { events: Array<Record<string, unknown>> }).events).toHaveLength(1)

  const garbage = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?limit=abc&offset=xyz',
    headers,
  })
  expect(garbage.statusCode).toBe(200)
  expect((garbage.json() as { events: unknown[] }).events).toHaveLength(3)
})

test('non-admin users cannot read the audit trail', async () => {
  const { db, app } = await setupApp()
  seedEvents(db)
  const bobCookies = await login(app, 'bob')
  const res = await app.inject({
    method: 'GET',
    url: '/api/admin/audit',
    headers: { cookie: bobCookies.map((raw) => raw.split(';')[0]).join('; ') },
  })
  expect(res.statusCode).toBe(403)
  expect(res.json()).toEqual({ error: 'forbidden' })
})

test('anonymous requests are rejected with 401', async () => {
  const { app } = await setupApp()
  const res = await app.inject({ method: 'GET', url: '/api/admin/audit' })
  expect(res.statusCode).toBe(401)
  expect(res.json()).toEqual({ error: 'unauthorized' })
})

test('the audit listing never exposes secrets', async () => {
  const { db, app } = await setupApp()
  const audit = seedEvents(db)
  audit.record({
    kind: 'user.reset_password',
    actorId: 1,
    target: 'bob',
    detail: { userId: 2, password: PLANTED_SECRET, token: PLANTED_SECRET },
  })
  const headers = adminHeaders()

  const res = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?limit=500',
    headers,
  })
  expect(res.statusCode).toBe(200)
  const serialized = JSON.stringify(res.json())
  expect(serialized).not.toContain(PLANTED_SECRET)
  expect(serialized).not.toContain('password_hash')
  expect(serialized).not.toContain('detail_json')
})

test('filters audit events by kind and reports the filtered total', async () => {
  const { db, app } = await setupApp()
  seedEvents(db)
  const headers = adminHeaders()

  const res = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?kind=user.update',
    headers,
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { events: Array<Record<string, unknown>>; total: number }
  expect(body.total).toBe(1)
  expect(body.events.map((event) => event.kind)).toEqual(['user.update'])

  const missing = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?kind=tenant.error',
    headers,
  })
  expect(missing.statusCode).toBe(200)
  expect(missing.json()).toEqual({ events: [], total: 0 })
})

test('filters audit events by actor, including system-initiated events', async () => {
  const { db, app } = await setupApp()
  const audit = seedEvents(db)
  audit.record({ kind: 'tenant.idle_stop', actorId: null, target: 'bob', detail: {} })
  const headers = adminHeaders()

  const system = await app.inject({ method: 'GET', url: '/api/admin/audit?actor=system', headers })
  expect(system.statusCode).toBe(200)
  const systemBody = system.json() as {
    events: Array<Record<string, unknown>>
    total: number
  }
  expect(systemBody.total).toBe(1)
  expect(systemBody.events.map((event) => event.kind)).toEqual(['tenant.idle_stop'])
  expect(systemBody.events[0].actorId).toBeNull()

  const numeric = await app.inject({ method: 'GET', url: '/api/admin/audit?actor=1', headers })
  expect(numeric.statusCode).toBe(200)
  const numericBody = numeric.json() as {
    events: Array<Record<string, unknown>>
    total: number
  }
  expect(numericBody.total).toBe(3)
  expect(numericBody.events).toHaveLength(3)
  expect(numericBody.events.every((event) => event.actorId === 1)).toBe(true)

  const unknown = await app.inject({ method: 'GET', url: '/api/admin/audit?actor=2', headers })
  expect(unknown.statusCode).toBe(200)
  expect(unknown.json()).toEqual({ events: [], total: 0 })
})

test('pagination applies within the filtered result set', async () => {
  const { db, app } = await setupApp()
  seedEvents(db)
  const headers = adminHeaders()

  const first = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?actor=1&limit=2&offset=0',
    headers,
  })
  expect(first.statusCode).toBe(200)
  const firstBody = first.json() as { events: Array<Record<string, unknown>>; total: number }
  expect(firstBody.total).toBe(3)
  expect(firstBody.events.map((event) => event.kind)).toEqual(['role.update', 'user.update'])

  const second = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?actor=1&limit=2&offset=2',
    headers,
  })
  expect(second.statusCode).toBe(200)
  const secondBody = second.json() as { events: Array<Record<string, unknown>>; total: number }
  expect(secondBody.total).toBe(3)
  expect(secondBody.events.map((event) => event.kind)).toEqual(['user.create'])
})

test('filters audit events by an inclusive, UTC-based from/to range', async () => {
  const { db, app } = await setupApp()
  let clock = Date.parse('2026-12-01T00:00:00.000Z')
  const audit = new AuditLog(db, () => new Date(clock))
  audit.record({ kind: 'role.create', actorId: 1, target: 'ops', detail: {} })
  clock = Date.parse('2026-12-01T23:59:59.999Z')
  audit.record({ kind: 'user.create', actorId: 1, target: 'bob', detail: {} })
  clock = Date.parse('2026-12-02T00:00:00.000Z')
  audit.record({ kind: 'user.update', actorId: 1, target: 'bob', detail: {} })
  const headers = adminHeaders()

  // Both ends of the day are included, midnight of the next day is not.
  const sameDay = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?from=2026-12-01&to=2026-12-01',
    headers,
  })
  expect(sameDay.statusCode).toBe(200)
  const sameDayBody = sameDay.json() as {
    events: Array<Record<string, unknown>>
    total: number
  }
  expect(sameDayBody.total).toBe(2)
  expect(sameDayBody.events.map((event) => event.kind)).toEqual(['user.create', 'role.create'])

  const fromOnly = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?from=2026-12-02',
    headers,
  })
  expect(fromOnly.statusCode).toBe(200)
  const fromBody = fromOnly.json() as { events: Array<Record<string, unknown>>; total: number }
  expect(fromBody.total).toBe(1)
  expect(fromBody.events.map((event) => event.kind)).toEqual(['user.update'])

  const beforeRange = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?to=2026-11-30',
    headers,
  })
  expect(beforeRange.statusCode).toBe(200)
  expect(beforeRange.json()).toEqual({ events: [], total: 0 })

  // An inverted range is valid input that simply matches nothing.
  const inverted = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?from=2026-12-02&to=2026-12-01',
    headers,
  })
  expect(inverted.statusCode).toBe(200)
  expect(inverted.json()).toEqual({ events: [], total: 0 })
})

test('accepts ISO-8601 instants with explicit zones and uses them as-is', async () => {
  const { db, app } = await setupApp()
  let clock = Date.parse('2026-12-04T15:59:59.999Z')
  const audit = new AuditLog(db, () => new Date(clock))
  audit.record({ kind: 'role.create', actorId: 1, target: 'before', detail: {} })
  clock = Date.parse('2026-12-04T16:00:00.000Z')
  audit.record({ kind: 'user.create', actorId: 1, target: 'boundary', detail: {} })
  clock = Date.parse('2026-12-04T16:00:00.001Z')
  audit.record({ kind: 'user.update', actorId: 1, target: 'after', detail: {} })
  const headers = adminHeaders()

  // `2026-12-05T00:00:00+08:00` is exactly `2026-12-04T16:00:00.000Z`.
  const offsetFrom = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?from=2026-12-05T00:00:00%2B08:00',
    headers,
  })
  expect(offsetFrom.statusCode).toBe(200)
  expect(offsetFrom.json()).toEqual({
    events: expect.any(Array),
    total: 2,
  })

  // The instant is used as-is: no end-of-day expansion like date-only `to`.
  const exactTo = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?to=2026-12-04T16:00:00.000Z',
    headers,
  })
  expect(exactTo.statusCode).toBe(200)
  const exactToBody = exactTo.json() as {
    events: Array<Record<string, unknown>>
    total: number
  }
  expect(exactToBody.total).toBe(2)
  expect(exactToBody.events.map((event) => event.kind)).toEqual(['user.create', 'role.create'])

  const inclusive = await app.inject({
    method: 'GET',
    url:
      '/api/admin/audit?from=2026-12-04T16:00:00.000Z' +
      '&to=2026-12-05T00:00:00%2B08:00',
    headers,
  })
  expect(inclusive.statusCode).toBe(200)
  const inclusiveBody = inclusive.json() as {
    events: Array<Record<string, unknown>>
    total: number
  }
  expect(inclusiveBody.total).toBe(1)
  expect(inclusiveBody.events.map((event) => event.kind)).toEqual(['user.create'])
})

test('legacy date-only filters keep their UTC day semantics', async () => {
  const { db, app } = await setupApp()
  let clock = Date.parse('2026-12-04T23:59:59.999Z')
  const audit = new AuditLog(db, () => new Date(clock))
  audit.record({ kind: 'role.create', actorId: 1, target: 'late', detail: {} })
  clock = Date.parse('2026-12-05T00:00:00.000Z')
  audit.record({ kind: 'user.create', actorId: 1, target: 'midnight', detail: {} })
  const headers = adminHeaders()

  const sameDay = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?from=2026-12-04&to=2026-12-04',
    headers,
  })
  expect(sameDay.statusCode).toBe(200)
  const body = sameDay.json() as { events: Array<Record<string, unknown>>; total: number }
  expect(body.total).toBe(1)
  expect(body.events.map((event) => event.kind)).toEqual(['role.create'])
})

test('combines kind, actor and date filters', async () => {
  const { db, app } = await setupApp()
  seedEvents(db)
  const headers = adminHeaders()

  const match = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?kind=user.update&actor=1&from=2026-12-01&to=2026-12-01',
    headers,
  })
  expect(match.statusCode).toBe(200)
  const matchBody = match.json() as { events: Array<Record<string, unknown>>; total: number }
  expect(matchBody.total).toBe(1)
  expect(matchBody.events.map((event) => event.kind)).toEqual(['user.update'])

  const wrongActor = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?kind=user.update&actor=2',
    headers,
  })
  expect(wrongActor.json()).toEqual({ events: [], total: 0 })

  const wrongDay = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?kind=user.update&from=2026-12-02',
    headers,
  })
  expect(wrongDay.json()).toEqual({ events: [], total: 0 })
})

test('rejects malformed audit filters with 400 and a stable error code', async () => {
  const { app } = await setupApp()
  const headers = adminHeaders()

  const cases: Array<[string, string]> = [
    ['kind=', 'invalid_kind'],
    ['kind=user.create&kind=user.update', 'invalid_kind'],
    ['actor=', 'invalid_actor'],
    ['actor=0', 'invalid_actor'],
    ['actor=-1', 'invalid_actor'],
    ['actor=1.5', 'invalid_actor'],
    ['actor=abc', 'invalid_actor'],
    ['actor=9007199254740993000', 'invalid_actor'],
    ['from=2026-13-01', 'invalid_from'],
    ['from=2026-02-30', 'invalid_from'],
    ['from=12-01-2026', 'invalid_from'],
    ['to=not-a-date', 'invalid_to'],
    // ISO instants must carry an explicit zone and be calendar-valid.
    ['from=2026-12-01T00:00:00', 'invalid_from'],
    ['from=2026-12-01T00:00:00.000', 'invalid_from'],
    ['from=2026-12-01T00:00:00.000%2B0800', 'invalid_from'],
    ['from=2026-12-01T24:00:00.000Z', 'invalid_from'],
    ['from=2026-02-30T00:00:00.000Z', 'invalid_from'],
    ['to=2026-12-01T00:00:00.000z', 'invalid_to'],
    ['to=2026-12-01T00:00:00.1234Z', 'invalid_to'],
    ['to=2026-12-01T00:00', 'invalid_to'],
  ]

  for (const [query, code] of cases) {
    const res = await app.inject({ method: 'GET', url: `/api/admin/audit?${query}`, headers })
    expect(res.statusCode, query).toBe(400)
    expect(res.json(), query).toEqual({ error: code })
  }
})

test('admin verifies the audit hash chain and the list exposes request metadata fields', async () => {
  const { db, app } = await setupApp()
  seedEvents(db)
  const headers = adminHeaders()

  const verify = await app.inject({ method: 'GET', url: '/api/admin/audit/verify', headers })
  expect(verify.statusCode).toBe(200)
  const result = verify.json() as {
    ok: boolean
    checked: number
    head: { id: number }
  }
  expect(result.ok).toBe(true)
  expect(result.checked).toBe(3)
  expect(result.head.id).toBe(3)

  const list = await app.inject({ method: 'GET', url: '/api/admin/audit?limit=1', headers })
  const event = (list.json() as { events: Array<Record<string, unknown>> }).events[0]!
  expect(event).toMatchObject({
    requestId: null,
    ip: null,
    userAgent: null,
    before: null,
    after: null,
  })
})

test('verify reports the first tampered row instead of enriching it', async () => {
  const { db, app } = await setupApp()
  seedEvents(db)
  db.prepare("update audit_events set target = 'mallory' where id = 2").run()
  const headers = adminHeaders()

  const res = await app.inject({ method: 'GET', url: '/api/admin/audit/verify', headers })
  expect(res.statusCode).toBe(200)
  expect(res.json()).toMatchObject({
    ok: false,
    checked: 1,
    error: { id: 2, reason: 'hash_mismatch' },
  })
})

test('verify is admin-only', async () => {
  const { db, app } = await setupApp()
  seedEvents(db)
  const anonymous = await app.inject({ method: 'GET', url: '/api/admin/audit/verify' })
  expect(anonymous.statusCode).toBe(401)

  const bobCookies = await login(app, 'bob')
  const bob = await app.inject({
    method: 'GET',
    url: '/api/admin/audit/verify',
    headers: { cookie: bobCookies.map((raw) => raw.split(';')[0]).join('; ') },
  })
  expect(bob.statusCode).toBe(403)
})
