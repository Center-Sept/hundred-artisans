import { expect, test } from 'vitest'
import type { LightMyRequestResponse } from 'fastify'
import { buildApp } from '../src/http/app'
import { migrate, openDb } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { MfaStore } from '../src/auth/mfa'
import { base32Decode, hotp } from '../src/auth/totp'
import { IdentityProviderStore } from '../src/sso/store'
import { LdapError, type LdapProviderConfig, type LdapUserRecord } from '../src/sso/ldap/client'
import type { LdapAuthenticator } from '../src/sso/ldap-service'

const NOW = Date.parse('2026-12-10T08:00:00.000Z')
const T0 = '2026-12-10T08:00:00.000Z'
const MASTER_KEY = Buffer.alloc(32, 7)
const SLUG = 'corp-ldap'
const SUBJECT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

let ms = NOW
const now = (): Date => new Date(ms)

interface Directory {
  client: LdapAuthenticator
  calls: Array<{ username: string; credential: string }>
}

function directory(
  handler?: (username: string, credential: string) => LdapUserRecord | Promise<LdapUserRecord>,
): Directory {
  const calls: Directory['calls'] = []
  return {
    calls,
    client: {
      async authenticate(_config: LdapProviderConfig, username, credential) {
        calls.push({ username, credential })
        if (handler !== undefined) return handler(username, credential)
        return {
          dn: `uid=${username},ou=people,dc=example,dc=com`,
          subject: SUBJECT,
          username,
          email: `${username}@example.com`,
          displayName: username.toUpperCase(),
        }
      },
    },
  }
}

interface SetupOptions {
  autoProvision?: boolean
  handler?: (username: string, credential: string) => LdapUserRecord | Promise<LdapUserRecord>
}

function setup(options: SetupOptions = {}) {
  ms = NOW
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (1,'root','Root',1,'x','active',?,0)`,
  ).run(T0)
  const store = new IdentityProviderStore(db, MASTER_KEY, now)
  const provider = store.createLdap({
    slug: SLUG,
    name: '企业目录',
    url: 'ldaps://dc.example.com',
    baseDn: 'dc=example,dc=com',
    bindDn: null,
    bindSecret: null,
    userFilter: '(uid={username})',
    attrUsername: 'uid',
    attrEmail: 'mail',
    attrDisplayName: 'displayName',
    caPem: null,
    autoProvision: options.autoProvision ?? true,
    defaultRoleId: 2,
    createdBy: 1,
    nowIso: T0,
  })
  const mfa = new MfaStore(db, MASTER_KEY, now)
  const dir = directory(options.handler)
  const app = buildApp({
    db,
    sessions: new SessionStore(db, undefined, now),
    mfa,
    now,
    identityProviders: store,
    ldapClient: dir.client,
    ldapAllowPlaintext: true,
  })
  return { app, db, store, provider, mfa, directory: dir }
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

function codeAt(secret: string): string {
  return hotp(base32Decode(secret), Math.floor(ms / 30_000))
}

function login(
  app: ReturnType<typeof setup>['app'],
  payload: Record<string, unknown>,
) {
  return app.inject({ method: 'POST', url: '/api/auth/ldap/login', payload })
}

const CREDENTIAL = ['user', 'secret'].join('-')

test('password login is public, sets session + CSRF and lands on /home', async () => {
  const { app } = setup()
  const res = await login(app, { slug: SLUG, username: 'alice', password: CREDENTIAL })
  expect(res.statusCode).toBe(200)
  expect(res.json()).toMatchObject({
    user: { username: 'alice', roleId: 2, isAdmin: false },
    landingPath: '/home',
  })
  expect(setCookies(res).join(';')).toContain('ha_session=')
  expect(setCookies(res).join(';')).toContain('ha_csrf=')

  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: cookieHeader(res) },
  })
  expect(me.statusCode).toBe(200)
  expect(me.json().user.username).toBe('alice')

  // 登录下发的 CSRF token 可直接用于后续写操作。
  const enroll = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/enroll',
    headers: writeHeaders(res),
  })
  expect(enroll.statusCode).toBe(200)
})

test('malformed bodies are 400 invalid_request; an empty password is a credential failure', async () => {
  const { app, directory: dir } = setup()
  for (const payload of [
    {},
    { slug: SLUG },
    { slug: '', username: 'alice', password: CREDENTIAL },
    { slug: SLUG, username: 'alice' },
    { slug: SLUG, username: '', password: CREDENTIAL },
    // 两步字段混用
    {
      slug: SLUG,
      username: 'alice',
      password: CREDENTIAL,
      challengeToken: 'token',
    },
    // 第二步没有验证码也没有恢复码
    { slug: SLUG, challengeToken: 'token' },
  ]) {
    const res = await login(app, payload)
    expect(res.statusCode, JSON.stringify(payload)).toBe(400)
    expect(res.json()).toEqual({ error: 'invalid_request' })
  }
  expect(dir.calls).toHaveLength(0)

  const empty = await login(app, { slug: SLUG, username: 'alice', password: '' })
  expect(empty.statusCode).toBe(401)
  expect(empty.json()).toEqual({ error: 'invalid_credentials' })
  expect(setCookies(empty)).toHaveLength(0)
})

test('wrong credentials are 401 without a session; five failures then 429 with Retry-After', async () => {
  const { app } = setup({
    handler: () => {
      throw new LdapError('ldap_invalid_credentials', 49)
    },
  })
  for (let index = 0; index < 5; index += 1) {
    const res = await login(app, {
      slug: SLUG,
      username: 'alice',
      password: CREDENTIAL,
    })
    expect(res.statusCode).toBe(401)
    expect(res.json()).toEqual({ error: 'invalid_credentials' })
    expect(setCookies(res)).toHaveLength(0)
  }
  const blocked = await login(app, {
    slug: SLUG,
    username: 'alice',
    password: CREDENTIAL,
  })
  expect(blocked.statusCode).toBe(429)
  expect(String(blocked.headers['retry-after'])).toMatch(/^\d+$/)
  const body = blocked.json() as { error: string; retryAfterMs: number }
  expect(body.error).toBe('too_many_attempts')
  expect(body.retryAfterMs).toBeGreaterThan(0)
})

test('unknown provider and unavailable directory map to fixed 404/503 codes', async () => {
  const missing = setup()
  expect(
    (await login(missing.app, { slug: 'nope', username: 'alice', password: CREDENTIAL }))
      .statusCode,
  ).toBe(404)

  const broken = setup({
    handler: () => {
      throw new LdapError('ldap_connect_failed')
    },
  })
  const res = await login(broken.app, {
    slug: SLUG,
    username: 'alice',
    password: CREDENTIAL,
  })
  expect(res.statusCode).toBe(503)
  expect(res.json()).toEqual({ error: 'ldap_unavailable' })
})

test('auto-provision off returns 403 sso_account_not_linked', async () => {
  const { app } = setup({ autoProvision: false })
  const res = await login(app, {
    slug: SLUG,
    username: 'alice',
    password: CREDENTIAL,
  })
  expect(res.statusCode).toBe(403)
  expect(res.json()).toEqual({ error: 'sso_account_not_linked' })
})

test('TOTP: LDAP challenge cannot be redeemed at /api/auth/mfa/verify; second step is one-shot', async () => {
  const { app, db, store, provider, mfa } = setup({ autoProvision: false })
  db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (2,'alice','Alice',2,'x','active',?,0)`,
  ).run(T0)
  store.linkIdentity({
    userId: 2,
    providerId: provider.id,
    subject: SUBJECT,
    email: null,
    displayName: null,
    nowIso: T0,
  })
  const { secret } = mfa.beginEnrollment(2, 'alice')
  mfa.confirmEnrollment(2, codeAt(secret))
  ms += 30_000

  const first = await login(app, {
    slug: SLUG,
    username: 'alice',
    password: CREDENTIAL,
  })
  expect(first.statusCode).toBe(200)
  expect(first.json().mfaRequired).toBe(true)
  expect(first.json().challengeToken).toEqual(expect.any(String))
  expect(setCookies(first)).toHaveLength(0)

  const crossEntry = await app.inject({
    method: 'POST',
    url: '/api/auth/mfa/verify',
    payload: { challengeToken: first.json().challengeToken, code: codeAt(secret) },
  })
  expect(crossEntry.statusCode).toBe(401)
  expect(crossEntry.json()).toEqual({ error: 'invalid_code' })

  const second = await login(app, {
    slug: SLUG,
    challengeToken: first.json().challengeToken,
    code: codeAt(secret),
  })
  expect(second.statusCode).toBe(200)
  expect(second.json()).toMatchObject({
    user: { username: 'alice' },
    landingPath: '/home',
  })
  expect(setCookies(second).join(';')).toContain('ha_session=')

  const replay = await login(app, {
    slug: SLUG,
    challengeToken: first.json().challengeToken,
    code: codeAt(secret),
  })
  expect(replay.statusCode).toBe(401)
  expect(replay.json()).toEqual({ error: 'invalid_code' })

  const audit = db
    .prepare("select detail_json from audit_events where kind = 'auth.login'")
    .get() as { detail_json: string }
  expect(JSON.parse(audit.detail_json)).toMatchObject({ method: 'ldap', mfa: 'totp' })
})
