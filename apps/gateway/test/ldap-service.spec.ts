import { expect, test } from 'vitest'
import { migrate, openDb } from '../src/db'
import { AuditLog } from '../src/audit'
import { SessionStore } from '../src/auth/sessions'
import { LoginRateLimiter } from '../src/auth/rate-limit'
import { SlidingWindowLimiter } from '../src/limits/window'
import { MfaStore } from '../src/auth/mfa'
import { base32Decode, hotp } from '../src/auth/totp'
import { ProjectStore } from '../src/projects/store'
import { IdentityProviderStore } from '../src/sso/store'
import { LdapAuthService, type LdapAuthenticator } from '../src/sso/ldap-service'
import { LdapError, type LdapProviderConfig, type LdapUserRecord } from '../src/sso/ldap/client'

const NOW = Date.parse('2026-12-10T08:00:00.000Z')
const T0 = '2026-12-10T08:00:00.000Z'
const MASTER_KEY = Buffer.alloc(32, 7)
const PROVIDER_SLUG = 'corp-ldap'
const SUBJECT = '11111111-2222-3333-4444-555555555555'

interface Clock {
  now: () => Date
  nowMs: () => number
  advance: (ms: number) => void
}

function clock(startMs = NOW): Clock {
  let ms = startMs
  return {
    now: () => new Date(ms),
    nowMs: () => ms,
    advance: (delta: number) => {
      ms += delta
    },
  }
}

function recordFor(username: string, overrides: Partial<LdapUserRecord> = {}): LdapUserRecord {
  return {
    dn: `uid=${username},ou=people,dc=example,dc=com`,
    subject: SUBJECT,
    username,
    email: `${username}@example.com`,
    displayName: username.toUpperCase(),
    ...overrides,
  }
}

interface FakeDirectory {
  client: LdapAuthenticator
  calls: Array<{ config: LdapProviderConfig; username: string; credential: string }>
}

function fakeDirectory(
  handler?: (
    username: string,
    credential: string,
  ) => LdapUserRecord | Promise<LdapUserRecord>,
): FakeDirectory {
  const calls: FakeDirectory['calls'] = []
  return {
    calls,
    client: {
      async authenticate(config, username, credential) {
        calls.push({ config, username, credential })
        return handler === undefined ? recordFor(username) : handler(username, credential)
      },
    },
  }
}

interface SetupOptions {
  autoProvision?: boolean
  ipLimit?: number
  mfaRequired?: 'off' | 'admins' | 'all'
  handler?: (
    username: string,
    credential: string,
  ) => LdapUserRecord | Promise<LdapUserRecord>
}

function setup(options: SetupOptions = {}) {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (1,'root','Root',1,'x','active',?,0)`,
  ).run(T0)
  const time = clock()
  const store = new IdentityProviderStore(db, MASTER_KEY, time.now)
  const provider = store.createLdap({
    slug: PROVIDER_SLUG,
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
  const mfa = new MfaStore(db, MASTER_KEY, time.now)
  const directory = fakeDirectory(options.handler)
  const service = new LdapAuthService({
    db,
    store,
    client: directory.client,
    sessions: new SessionStore(db, undefined, time.now),
    projects: new ProjectStore(db),
    rateLimiter: new LoginRateLimiter(5, 15 * 60_000, time.now),
    ipLimiter: new SlidingWindowLimiter(
      { limit: options.ipLimit ?? 30, windowMs: 5 * 60_000 },
      time.now,
    ),
    now: time.now,
    audit: new AuditLog(db, time.now),
    mfa,
    mfaRequired: options.mfaRequired ?? 'off',
  })
  return { db, store, provider, mfa, directory, service, time }
}

function login(
  service: LdapAuthService,
  overrides: Partial<{ slug: string; username: string; password: string; ip: string }> = {},
) {
  return service.authenticate({
    slug: PROVIDER_SLUG,
    username: 'alice',
    password: 'user-secret',
    ip: '10.0.0.1',
    userAgent: 'vitest',
    ...overrides,
  })
}

function count(db: ReturnType<typeof openDb>, table: string): number {
  return (db.prepare(`select count(*) as c from ${table}`).get() as { c: number }).c
}

function codeAt(secret: string, time: Clock): string {
  return hotp(base32Decode(secret), Math.floor(time.nowMs() / 30_000))
}

/** 与当前有效码必不相同的六位码（避免 1/10^6 的巧合导致偶发失败）。 */
function wrongCode(secret: string, time: Clock): string {
  const current = codeAt(secret, time)
  return current === '000000' ? '000001' : '000000'
}

test('authenticate: auto-provisions, issues a session and audits via ldap', async () => {
  const { db, service, directory } = setup()
  const result = await login(service)
  expect(result.kind).toBe('session')
  if (result.kind !== 'session') return

  expect(result.autoProvisioned).toBe(true)
  expect(result.user).toMatchObject({ username: 'alice', roleId: 2, isAdmin: false })
  expect(result.landingPath).toBe('/home')
  expect(directory.calls).toHaveLength(1)
  expect(directory.calls[0]!.credential).toBe('user-secret')

  const row = db
    .prepare('select id, last_login_at from users where username = ?')
    .get('alice') as { id: number; last_login_at: string }
  expect(row.last_login_at).toBe(T0)
  expect(
    db
      .prepare('select subject from user_identities where user_id = ?')
      .get(row.id),
  ).toEqual({ subject: SUBJECT })

  const audit = db
    .prepare("select detail_json from audit_events where kind = 'auth.login'")
    .get() as { detail_json: string }
  expect(JSON.parse(audit.detail_json)).toMatchObject({
    method: 'ldap',
    autoProvisioned: true,
    mfa: 'none',
  })
  expect(audit.detail_json).not.toContain('user-secret')
})

test('empty password is rejected before any socket work', async () => {
  const { db, service, directory } = setup()
  const result = await login(service, { password: '' })
  expect(result).toEqual({ kind: 'error', status: 401, error: 'invalid_credentials' })
  expect(directory.calls).toHaveLength(0)
  expect(count(db, 'users')).toBe(1)
  expect(count(db, 'login_sessions')).toBe(0)
  const audit = db
    .prepare("select detail_json from audit_events where kind = 'auth.login.failed'")
    .get() as { detail_json: string }
  expect(JSON.parse(audit.detail_json)).toMatchObject({
    method: 'ldap',
    reason: 'empty_password',
  })
})

test('directory credential failures map to 401 with fixed reasons', async () => {
  for (const [code, reason] of [
    ['ldap_invalid_credentials', 'invalid_credentials'],
    ['ldap_user_not_found', 'not_found'],
    ['ldap_ambiguous', 'ambiguous'],
  ] as const) {
    const { db, service } = setup({
      handler: () => {
        throw new LdapError(code, code === 'ldap_invalid_credentials' ? 49 : undefined)
      },
    })
    const result = await login(service)
    expect(result, code).toEqual({
      kind: 'error',
      status: 401,
      error: 'invalid_credentials',
    })
    expect(count(db, 'users'), code).toBe(1)
    const audit = db
      .prepare("select detail_json from audit_events where kind = 'auth.login.failed'")
      .get() as { detail_json: string }
    const detail = JSON.parse(audit.detail_json) as Record<string, unknown>
    expect(detail.reason, code).toBe(reason)
    if (code === 'ldap_invalid_credentials') expect(detail.resultCode).toBe(49)
  }
})

test('directory infrastructure failures map to 503 without account enumeration', async () => {
  for (const code of [
    'ldap_connect_failed',
    'ldap_tls_failed',
    'ldap_timeout',
    'ldap_bind_failed',
    'ldap_base_dn_not_found',
    'ldap_search_failed',
    'ldap_protocol_error',
  ] as const) {
    const { db, service } = setup({
      handler: () => {
        throw new LdapError(code)
      },
    })
    const result = await login(service)
    expect(result, code).toEqual({ kind: 'error', status: 503, error: 'ldap_unavailable' })
    const audit = db
      .prepare("select detail_json from audit_events where kind = 'auth.login.failed'")
      .get() as { detail_json: string }
    expect((JSON.parse(audit.detail_json) as Record<string, unknown>).reason).toBe(code)
  }
})

test('five failed attempts lock the user+IP key before the next bind', async () => {
  const { db, service, directory } = setup({
    handler: () => {
      throw new LdapError('ldap_invalid_credentials', 49)
    },
  })
  for (let index = 0; index < 5; index += 1) {
    const result = await login(service)
    expect(result.kind).toBe('error')
  }
  expect(directory.calls).toHaveLength(5)

  const blocked = await login(service)
  expect(blocked).toMatchObject({ kind: 'error', status: 429, error: 'too_many_attempts' })
  expect(directory.calls).toHaveLength(5)
  const audit = db
    .prepare(
      "select detail_json from audit_events where kind = 'auth.login.failed' and detail_json like '%rate_limited%'",
    )
    .get() as { detail_json: string }
  expect(audit).toBeDefined()
})

test('a successful directory bind clears accumulated failures', async () => {
  let fail = true
  const { service, directory } = setup({
    handler: (username) => {
      if (fail) throw new LdapError('ldap_invalid_credentials', 49)
      return recordFor(username)
    },
  })
  for (let index = 0; index < 4; index += 1) {
    expect((await login(service)).kind).toBe('error')
  }
  fail = false
  expect((await login(service)).kind).toBe('session')
  fail = true
  for (let index = 0; index < 5; index += 1) {
    expect((await login(service)).kind).toBe('error')
  }
  const blocked = await login(service)
  expect(blocked).toMatchObject({ kind: 'error', status: 429 })
  expect(directory.calls).toHaveLength(10)
})

test('the per-IP limiter rejects before provider lookup', async () => {
  const { db, service, directory } = setup({ ipLimit: 1 })
  expect((await login(service)).kind).toBe('session')
  const blocked = await login(service, { username: 'bob' })
  expect(blocked).toMatchObject({ kind: 'error', status: 429, error: 'rate_limited' })
  expect(directory.calls).toHaveLength(1)
  const audit = db
    .prepare(
      "select target, detail_json from audit_events where kind = 'auth.login.failed' order by id desc limit 1",
    )
    .get() as { target: string | null; detail_json: string }
  expect(audit.target).toBeNull()
  expect(JSON.parse(audit.detail_json)).toMatchObject({
    providerId: null,
    reason: 'rate_limited',
  })
})

test('unknown, disabled and non-LDAP providers are all 404 not_found', async () => {
  const { store, provider, service } = setup()
  expect(await login(service, { slug: 'missing' })).toMatchObject({
    kind: 'error',
    status: 404,
    error: 'not_found',
  })

  const oidc = store.create({
    slug: 'oidc-test',
    name: 'OIDC',
    issuer: 'https://idp.example.com',
    clientId: 'client',
    clientSecret: 'secret',
    createdBy: 1,
    nowIso: T0,
  })
  expect(
    await login(service, { slug: oidc.slug }),
  ).toMatchObject({ kind: 'error', status: 404, error: 'not_found' })

  store.update(provider.id, { enabled: false }, T0)
  expect(await login(service)).toMatchObject({ kind: 'error', status: 404, error: 'not_found' })
})

test('auto-provision off refuses unlinked accounts without creating users', async () => {
  const { db, service, directory } = setup({ autoProvision: false })
  const result = await login(service)
  expect(result).toEqual({ kind: 'error', status: 403, error: 'sso_account_not_linked' })
  expect(directory.calls).toHaveLength(1)
  expect(count(db, 'users')).toBe(1)
  const audit = db
    .prepare("select detail_json from audit_events where kind = 'auth.login.failed'")
    .get() as { detail_json: string }
  expect(JSON.parse(audit.detail_json).reason).toBe('account_not_linked')
})

test('a disabled local account is refused after the directory accepted the password', async () => {
  const { db, store, provider, service } = setup({ autoProvision: false })
  db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (2,'alice','Alice',2,'x','disabled',?,0)`,
  ).run(T0)
  store.linkIdentity({
    userId: 2,
    providerId: provider.id,
    subject: SUBJECT,
    email: null,
    displayName: null,
    nowIso: T0,
  })
  const result = await login(service)
  expect(result).toEqual({ kind: 'error', status: 403, error: 'sso_account_disabled' })
  const audit = db
    .prepare("select detail_json from audit_events where kind = 'auth.login.failed'")
    .get() as { detail_json: string }
  expect(JSON.parse(audit.detail_json).reason).toBe('disabled')
})

test('admin accounts land on /users', async () => {
  const { store, provider, service } = setup({ autoProvision: false })
  store.linkIdentity({
    userId: 1,
    providerId: provider.id,
    subject: SUBJECT,
    email: null,
    displayName: null,
    nowIso: T0,
  })
  const result = await login(service, { username: 'root' })
  expect(result.kind).toBe('session')
  if (result.kind !== 'session') return
  expect(result.user.isAdmin).toBe(true)
  expect(result.landingPath).toBe('/users')
})

test('TOTP-enabled accounts get an LDAP-bound challenge; verify is one-shot', async () => {
  const { db, service, mfa, time } = setup({ autoProvision: false })
  db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (2,'alice','Alice',2,'x','active',?,0)`,
  ).run(T0)
  const identity = (
    db
      .prepare('select id from identity_providers where slug = ?')
      .get(PROVIDER_SLUG) as { id: number }
  ).id
  // 绑定到 alice，并完成 TOTP 注册。
  db.prepare(
    `insert into user_identities(user_id,provider_id,subject,email,display_name,created_at,last_login_at)
     values (2,?,'${SUBJECT}',null,null,?,?)`,
  ).run(identity, T0, T0)
  const { secret } = mfa.beginEnrollment(2, 'alice')
  const codes = mfa.confirmEnrollment(2, codeAt(secret, time))
  expect(codes).toHaveLength(10)
  time.advance(30_000)

  const first = await login(service)
  expect(first.kind).toBe('mfa')
  if (first.kind !== 'mfa') return

  const row = db
    .prepare('select method, provider_id, attempts from mfa_challenges order by rowid desc limit 1')
    .get() as { method: string; provider_id: number; attempts: number }
  expect(row).toMatchObject({ method: 'ldap', provider_id: identity, attempts: 0 })

  // 本地密码入口不能兑换这张挑战，且不消耗尝试次数。
  const crossEntry = mfa.attemptChallenge(
    first.challengeToken,
    '10.0.0.1',
    () => true,
    { method: 'password' },
  )
  expect(crossEntry).toEqual({ ok: false })
  expect(
    (
      db
        .prepare('select attempts from mfa_challenges order by rowid desc limit 1')
        .get() as { attempts: number }
    ).attempts,
  ).toBe(0)

  const wrong = await service.verify({
    slug: PROVIDER_SLUG,
    challengeToken: first.challengeToken,
    code: wrongCode(secret, time),
    ip: '10.0.0.1',
  })
  expect(wrong).toEqual({ kind: 'error', status: 401, error: 'invalid_code' })

  const good = await service.verify({
    slug: PROVIDER_SLUG,
    challengeToken: first.challengeToken,
    code: codeAt(secret, time),
    ip: '10.0.0.1',
    userAgent: 'vitest',
  })
  expect(good.kind).toBe('session')
  if (good.kind !== 'session') return
  expect(good.landingPath).toBe('/home')

  const replay = await service.verify({
    slug: PROVIDER_SLUG,
    challengeToken: first.challengeToken,
    code: codeAt(secret, time),
    ip: '10.0.0.1',
  })
  expect(replay).toEqual({ kind: 'error', status: 401, error: 'invalid_code' })

  const audit = db
    .prepare("select detail_json from audit_events where kind = 'auth.login'")
    .get() as { detail_json: string }
  expect(JSON.parse(audit.detail_json)).toMatchObject({
    method: 'ldap',
    mfa: 'totp',
    providerId: identity,
  })
})

test('verify refuses a challenge minted by the local password entry', async () => {
  const { db, mfa, service, time } = setup()
  db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (2,'alice','Alice',2,'x','active',?,0)`,
  ).run(T0)
  const { secret } = mfa.beginEnrollment(2, 'alice')
  mfa.confirmEnrollment(2, codeAt(secret, time))
  const local = mfa.createChallenge(2, '10.0.0.1')
  const result = await service.verify({
    slug: PROVIDER_SLUG,
    challengeToken: local.token,
    code: wrongCode(secret, time),
    ip: '10.0.0.1',
  })
  expect(result).toEqual({ kind: 'error', status: 401, error: 'invalid_code' })
  // 绑定不匹配发生在验码前：local 挑战仍未被消耗，尝试次数也是 0。
  const row = db
    .prepare('select consumed_at, attempts from mfa_challenges where id = ?')
    .get(
      (db.prepare('select id from mfa_challenges order by rowid desc limit 1').get() as {
        id: string
      }).id,
    ) as { consumed_at: string | null; attempts: number }
  expect(row).toEqual({ consumed_at: null, attempts: 0 })
})

test('audit targets are truncated and never carry credentials or DN', async () => {
  const longUsername = `hacker-${'x'.repeat(100)}`
  const CREDENTIAL = ['super', 'secret', 'credential'].join('-')
  const { db, service } = setup({
    handler: () => {
      throw new LdapError('ldap_user_not_found')
    },
  })
  await login(service, { username: longUsername, password: CREDENTIAL })
  const audit = db
    .prepare("select target, detail_json from audit_events where kind = 'auth.login.failed'")
    .get() as { target: string; detail_json: string }
  expect(audit.target).toHaveLength(64)
  expect(audit.detail_json).not.toContain(CREDENTIAL)
  expect(audit.detail_json).not.toContain('uid=')
})
