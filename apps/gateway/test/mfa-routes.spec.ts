import { expect, test } from 'vitest'
import type { LightMyRequestResponse } from 'fastify'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'
import { MfaStore } from '../src/auth/mfa'
import { base32Decode, hotp } from '../src/auth/totp'

const PASSWORD = 'AlicePassw0rd'

interface Clock {
  now: () => Date
  nowMs: () => number
  advance: (ms: number) => void
}

function clock(startMs = 1_000_000_000_000): Clock {
  let ms = startMs
  return {
    now: () => new Date(ms),
    nowMs: () => ms,
    advance: (delta: number) => {
      ms += delta
    },
  }
}

interface SetupOptions {
  mfaRequired?: 'off' | 'admins' | 'all'
  withKey?: boolean
}

async function setup(options: SetupOptions = {}) {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'admin','admin')").run()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password) values (1,'alice','Alice',1,?,'active','2026-01-01',0)",
  ).run(await hashPassword(PASSWORD))
  const time = clock()
  const mfa = new MfaStore(
    db,
    options.withKey === false ? null : Buffer.alloc(32, 7),
    time.now,
  )
  const app = buildApp({
    db,
    sessions: new SessionStore(db, undefined, time.now),
    mfa,
    now: time.now,
    mfaRequired: options.mfaRequired ?? 'off',
  })
  return { app, db, time, mfa }
}

function setCookies(res: LightMyRequestResponse): string[] {
  const raw = res.headers['set-cookie']
  if (raw === undefined) return []
  return Array.isArray(raw) ? raw.map(String) : [String(raw)]
}

function cookieHeader(res: LightMyRequestResponse): string {
  return setCookies(res)
    .map((cookie) => cookie.split(';')[0])
    .join('; ')
}

function csrfToken(res: LightMyRequestResponse): string {
  const pair = setCookies(res)
    .map((cookie) => cookie.split(';')[0])
    .find((item) => item.startsWith('ha_csrf='))
  expect(pair).toBeDefined()
  return pair!.slice('ha_csrf='.length)
}

function writeHeaders(res: LightMyRequestResponse): Record<string, string> {
  return { cookie: cookieHeader(res), 'x-csrf-token': csrfToken(res) }
}

function codeAt(secret: string, time: Clock): string {
  return hotp(base32Decode(secret), Math.floor(time.nowMs() / 30_000))
}

async function login(app: Awaited<ReturnType<typeof setup>>['app']) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'alice', password: PASSWORD },
  })
}

async function enrollAndConfirm(
  app: Awaited<ReturnType<typeof setup>>['app'],
  sessionResponse: LightMyRequestResponse,
  time: Clock,
): Promise<{ secret: string; recoveryCodes: string[] }> {
  const enroll = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/enroll',
    headers: writeHeaders(sessionResponse),
  })
  expect(enroll.statusCode).toBe(200)
  const secret = enroll.json().secret as string
  const confirm = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/confirm',
    headers: writeHeaders(sessionResponse),
    payload: { code: codeAt(secret, time) },
  })
  expect(confirm.statusCode).toBe(200)
  return { secret, recoveryCodes: confirm.json().recoveryCodes as string[] }
}

test('enroll + confirm returns recovery codes once and enables MFA', async () => {
  const { app, time } = await setup()
  const session = await login(app)
  expect(session.statusCode).toBe(200)

  const enroll = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/enroll',
    headers: writeHeaders(session),
  })
  expect(enroll.statusCode).toBe(200)
  expect(enroll.json().secret).toMatch(/^[A-Z2-7]{32}$/)
  expect(enroll.json().otpauthUri).toContain('otpauth://totp/')

  const confirm = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/confirm',
    headers: writeHeaders(session),
    payload: { code: codeAt(enroll.json().secret, time) },
  })
  expect(confirm.statusCode).toBe(200)
  const codes: string[] = confirm.json().recoveryCodes
  expect(codes).toHaveLength(10)
  expect(codes[0]).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/)

  const status = await app.inject({
    method: 'GET',
    url: '/api/auth/mfa',
    headers: { cookie: cookieHeader(session) },
  })
  expect(status.json()).toMatchObject({
    available: true,
    enabled: true,
    recoveryCodesRemaining: 10,
    required: false,
  })

  // A second enroll while confirmed is refused.
  const again = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/enroll',
    headers: writeHeaders(session),
  })
  expect(again.statusCode).toBe(409)
  expect(again.json()).toEqual({ error: 'mfa_already_enabled' })
})

test('login with MFA requires a challenge and a valid code; replay is rejected', async () => {
  const { app, time } = await setup()
  const session = await login(app)
  const { secret } = await enrollAndConfirm(app, session, time)
  // Confirmation consumed the current step; a login must use a fresh one.
  time.advance(30_000)

  const first = await login(app)
  expect(first.statusCode).toBe(200)
  expect(first.json().mfaRequired).toBe(true)
  expect(setCookies(first)).toHaveLength(0)

  const code = codeAt(secret, time)
  const verify = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/verify',
    payload: { challengeToken: first.json().challengeToken, code },
  })
  expect(verify.statusCode).toBe(200)
  expect(String(verify.headers['set-cookie'])).toContain('ha_session')

  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: cookieHeader(verify) },
  })
  expect(me.statusCode).toBe(200)
  expect(me.json().user.username).toBe('alice')

  // The same step's code must not work again (replay), even in a new challenge.
  const second = await login(app)
  const replay = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/verify',
    payload: { challengeToken: second.json().challengeToken, code },
  })
  expect(replay.statusCode).toBe(401)
  expect(replay.json()).toEqual({ error: 'invalid_code' })
})

test('five wrong codes exhaust the challenge', async () => {
  const { app, time } = await setup()
  const session = await login(app)
  const { secret } = await enrollAndConfirm(app, session, time)

  const loginRes = await login(app)
  const challengeToken = loginRes.json().challengeToken as string
  time.advance(30_000)
  for (let i = 0; i < 5; i++) {
    const bad = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/verify',
      payload: { challengeToken, code: '000000' },
    })
    expect(bad.statusCode).toBe(401)
  }
  const late = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/verify',
    payload: { challengeToken, code: codeAt(secret, time) },
  })
  expect(late.statusCode).toBe(401)
})

test('a recovery code logs in once and cannot be reused', async () => {
  const { app, time } = await setup()
  const session = await login(app)
  const { recoveryCodes } = await enrollAndConfirm(app, session, time)

  const first = await login(app)
  const verify = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/verify',
    payload: { challengeToken: first.json().challengeToken, recoveryCode: recoveryCodes[0] },
  })
  expect(verify.statusCode).toBe(200)
  expect(verify.json().user.username).toBe('alice')

  const second = await login(app)
  const reuse = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/verify',
    payload: { challengeToken: second.json().challengeToken, recoveryCode: recoveryCodes[0] },
  })
  expect(reuse.statusCode).toBe(401)
})

test('a required-but-unenrolled session may only finish MFA enrollment', async () => {
  const { app, time } = await setup({ mfaRequired: 'all' })
  const loginRes = await login(app)
  expect(loginRes.statusCode).toBe(200)
  expect(loginRes.json().user.mfaEnrollmentRequired).toBe(true)

  const blocked = await app.inject({
    method: 'GET',
    url: '/api/auth/sessions',
    headers: { cookie: cookieHeader(loginRes) },
  })
  expect(blocked.statusCode).toBe(403)
  expect(blocked.json()).toEqual({ error: 'mfa_enrollment_required' })

  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: cookieHeader(loginRes) },
  })
  expect(me.json().user.mfaEnrollmentRequired).toBe(true)

  await enrollAndConfirm(app, loginRes, time)

  // Confirming promotes the same session out of the enrollment-only gate.
  const after = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: cookieHeader(loginRes) },
  })
  expect(after.json().user.mfaEnrollmentRequired).toBeUndefined()
  const sessions = await app.inject({
    method: 'GET',
    url: '/api/auth/sessions',
    headers: { cookie: cookieHeader(loginRes) },
  })
  expect(sessions.statusCode).toBe(200)
})

test('sessions can be listed and revoked; writes require CSRF', async () => {
  const { app } = await setup()
  const first = await login(app)
  const second = await login(app)

  const list = await app.inject({
    method: 'GET',
    url: '/api/auth/sessions',
    headers: { cookie: cookieHeader(second) },
  })
  expect(list.statusCode).toBe(200)
  const sessions = list.json().sessions as Array<{ id: string; current: boolean }>
  expect(sessions).toHaveLength(2)
  expect(sessions.filter((s) => s.current)).toHaveLength(1)
  const other = sessions.find((s) => !s.current)!

  const noCsrf = await app.inject({
    method: 'DELETE',
    url: `/api/auth/sessions/${other.id}`,
    headers: { cookie: cookieHeader(second) },
  })
  expect(noCsrf.statusCode).toBe(403)
  expect(noCsrf.json()).toEqual({ error: 'csrf' })

  const revoke = await app.inject({
    method: 'DELETE',
    url: `/api/auth/sessions/${other.id}`,
    headers: writeHeaders(second),
  })
  expect(revoke.statusCode).toBe(204)

  const revokedMe = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: cookieHeader(first) },
  })
  expect(revokedMe.statusCode).toBe(401)

  // Revoke-all keeps the caller and drops the rest.
  const third = await login(app)
  const revokeOthers = await app.inject({
    method: 'DELETE',
    url: '/api/auth/sessions',
    headers: writeHeaders(second),
  })
  expect(revokeOthers.statusCode).toBe(200)
  expect(revokeOthers.json().revoked).toBeGreaterThanOrEqual(1)
  const stillMe = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: cookieHeader(second) },
  })
  expect(stillMe.statusCode).toBe(200)
  const dropped = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: cookieHeader(third) },
  })
  expect(dropped.statusCode).toBe(401)
})

test('disable needs the password and a valid code, then MFA is gone', async () => {
  const { app, time } = await setup()
  const session = await login(app)
  const { secret } = await enrollAndConfirm(app, session, time)
  time.advance(30_000)

  const wrongPassword = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/disable',
    headers: writeHeaders(session),
    payload: { password: 'WrongPassw0rd', code: codeAt(secret, time) },
  })
  expect(wrongPassword.statusCode).toBe(401)

  const wrongCode = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/disable',
    headers: writeHeaders(session),
    payload: { password: PASSWORD, code: '000000' },
  })
  expect(wrongCode.statusCode).toBe(400)
  expect(wrongCode.json()).toEqual({ error: 'invalid_code' })

  const disabled = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/disable',
    headers: writeHeaders(session),
    payload: { password: PASSWORD, code: codeAt(secret, time) },
  })
  expect(disabled.statusCode).toBe(204)

  const plain = await login(app)
  expect(plain.statusCode).toBe(200)
  expect(plain.json().mfaRequired).toBeUndefined()
  expect(plain.json().user.username).toBe('alice')
})

test('without a secrets master key MFA is unavailable and enrollment refuses', async () => {
  const { app } = await setup({ withKey: false })
  const session = await login(app)
  const status = await app.inject({
    method: 'GET',
    url: '/api/auth/mfa',
    headers: { cookie: cookieHeader(session) },
  })
  expect(status.json()).toMatchObject({ available: false, enabled: false })

  const enroll = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/enroll',
    headers: writeHeaders(session),
  })
  expect(enroll.statusCode).toBe(503)
  expect(enroll.json()).toEqual({ error: 'mfa_unavailable' })
})

test('a forced requirement is inert when the secrets key is missing', async () => {
  const { app } = await setup({ mfaRequired: 'all', withKey: false })
  const loginRes = await login(app)
  expect(loginRes.statusCode).toBe(200)
  expect(loginRes.json().user.mfaEnrollmentRequired).toBeUndefined()
  const sessions = await app.inject({
    method: 'GET',
    url: '/api/auth/sessions',
    headers: { cookie: cookieHeader(loginRes) },
  })
  expect(sessions.statusCode).toBe(200)
})

test('audit records MFA lifecycle events without secrets', async () => {
  const { app, db, time } = await setup()
  const session = await login(app)
  const { secret } = await enrollAndConfirm(app, session, time)
  time.advance(30_000)
  const loginRes = await login(app)
  await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/verify',
    payload: { challengeToken: loginRes.json().challengeToken, code: codeAt(secret, time) },
  })

  const kinds = (
    db.prepare("select distinct kind from audit_events where kind like 'auth.%'").all() as {
      kind: string
    }[]
  ).map((row) => row.kind)
  expect(kinds).toEqual(
    expect.arrayContaining(['auth.login', 'auth.mfa.enroll', 'auth.mfa.confirm']),
  )

  const detail = db
    .prepare("select detail_json from audit_events where kind = 'auth.mfa.enroll'")
    .get() as { detail_json: string }
  expect(detail.detail_json).not.toContain(secret)
  const loginDetail = db
    .prepare("select detail_json from audit_events where kind = 'auth.login' and detail_json like '%totp%'")
    .get() as { detail_json: string } | undefined
  expect(loginDetail?.detail_json).toContain('totp')
})
