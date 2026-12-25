import { constants, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto'
import { expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { MfaStore } from '../src/auth/mfa'
import { AuditLog } from '../src/audit'
import { SlidingWindowLimiter } from '../src/limits/window'
import type { MfaRequirement } from '../src/config'
import { IdentityProviderStore } from '../src/sso/store'
import { codeChallengeS256, createOidcClient } from '../src/sso/oidc'
import type { Jwk, JwsAlgorithm } from '../src/sso/jwt'
import { sanitizeRedirect } from '../src/http/routes.auth-sso'

/**
 * SSO 公开路由（start/callback）端到端测试：真实 buildApp + 内存 SQLite，
 * 出站 fetch 用本地生成的 RSA 密钥伪装 IdP（discovery/token/jwks）。
 * 覆盖：完整授权码 + PKCE + state/nonce 流程、自动建号与用户名归一化、
 * 二次登录复用账号、停用/未绑定/MFA/重放/过期/拒登、停用身份源、
 * 主密钥缺失与 IP 限流。
 */

const NOW = Date.parse('2026-12-10T08:00:00.000Z')
const ISSUER = 'https://idp.example.com'
const CLIENT_ID = 'hundred-artisans'
const CLIENT_SECRET = ['fake', 'oidc', 'secret'].join('-')
const MASTER_KEY = Buffer.alloc(32, 7)
const PROVIDER_SLUG = 'corp'

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })

function jwkOf(key: KeyObject, kid: string): Jwk {
  return { ...(key.export({ format: 'jwk' }) as Jwk), kid, use: 'sig' }
}

const RSA_JWK = jwkOf(rsa.publicKey, 'k1')

function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  key: KeyObject,
  alg: JwsAlgorithm,
): string {
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url')
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`)
  const hash = alg.endsWith('256') ? 'sha256' : alg.endsWith('384') ? 'sha384' : 'sha512'
  const signature = cryptoSign(hash, signingInput, { key })
  return `${encodedHeader}.${encodedPayload}.${signature.toString('base64url')}`
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

interface SetupOptions {
  autoProvision?: boolean
  defaultRoleId?: number | null
  mfa?: boolean
  mfaRequired?: MfaRequirement
  /** 注入给 buildApp 的 store；缺省用带主密钥的那一个（用于缺密钥场景）。 */
  appStore?: IdentityProviderStore
  limiter?: SlidingWindowLimiter
}

interface IdpState {
  /** start 返回的 nonce，token 端点签进 ID Token。 */
  nonce: string
  /** 当前登录用户的 claims 覆盖。 */
  claims: Record<string, unknown>
  lastTokenBody: URLSearchParams | null
}

function setup(options: SetupOptions = {}) {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin')").run()
  db.prepare("insert into roles(id,parent_id,name,kind) values (2,null,'开发','category')").run()

  const clock = { nowMs: NOW }
  const now = () => new Date(clock.nowMs)

  const store = new IdentityProviderStore(db, MASTER_KEY, now)
  const provider = store.create({
    slug: PROVIDER_SLUG,
    name: 'Mock 企业登录',
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    tokenAuthMethod: 'client_secret_post',
    scopes: ['openid', 'profile', 'email'],
    autoProvision: options.autoProvision ?? true,
    defaultRoleId: options.defaultRoleId === undefined ? 2 : options.defaultRoleId,
    enabled: true,
    createdBy: null,
    nowIso: now().toISOString(),
  })

  const idp: IdpState = { nonce: '', claims: {}, lastTokenBody: null }
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/jwks`,
      })
    }
    if (url === `${ISSUER}/jwks`) return json({ keys: [RSA_JWK] })
    if (url === `${ISSUER}/token`) {
      idp.lastTokenBody = new URLSearchParams(String(init?.body ?? ''))
      const payload = {
        iss: ISSUER,
        sub: 'unused',
        aud: CLIENT_ID,
        exp: clock.nowMs / 1000 + 300,
        iat: clock.nowMs / 1000 - 10,
        nonce: idp.nonce,
        ...idp.claims,
      }
      return json({
        id_token: signJwt({ alg: 'RS256', kid: 'k1' }, payload, rsa.privateKey, 'RS256'),
        token_type: 'Bearer',
      })
    }
    throw new Error(`unexpected outbound request: ${url}`)
  }) as typeof fetch

  const oidc = createOidcClient({ fetchImpl, now })
  const mfa = options.mfa === true ? new MfaStore(db, MASTER_KEY, now) : undefined
  const limiter =
    options.limiter ?? new SlidingWindowLimiter({ limit: 1000, windowMs: 60_000 }, now)
  const app = buildApp({
    db,
    sessions: new SessionStore(db, undefined, now),
    now,
    audit: new AuditLog(db, now),
    identityProviders: options.appStore ?? store,
    oidcClient: oidc,
    mfa,
    mfaRequired: options.mfaRequired ?? 'off',
    ssoLimiter: limiter,
    ssoAllowHttp: true,
    tenantPublicBaseUrl: 'http://dsh.test',
  })

  return { app, db, store, provider, clock, idp }
}

type Ctx = ReturnType<typeof setup>

interface StartResult {
  location: URL
  state: string
  stateCookie: string
  nonce: string
  setCookie: string
}

async function start(ctx: Ctx, opts: { redirect?: string; slug?: string } = {}) {
  const query = opts.redirect === undefined ? '' : `?redirect=${encodeURIComponent(opts.redirect)}`
  return ctx.app.inject({
    method: 'GET',
    url: `/api/auth/sso/${opts.slug ?? PROVIDER_SLUG}/start${query}`,
  })
}

function parseStart(res: {
  statusCode: number
  headers: Record<string, unknown>
}): StartResult {
  expect(res.statusCode).toBe(302)
  const location = new URL(String(res.headers.location))
  const setCookieRaw = res.headers['set-cookie']
  const setCookie = Array.isArray(setCookieRaw)
    ? setCookieRaw.map(String).join('; ')
    : String(setCookieRaw)
  const match = setCookie.match(/ha_sso_state=([^;]+)/)
  expect(match).not.toBeNull()
  const state = location.searchParams.get('state')
  expect(state).not.toBeNull()
  return {
    location,
    state: state!,
    stateCookie: `ha_sso_state=${match![1]}`,
    nonce: location.searchParams.get('nonce') ?? '',
    setCookie,
  }
}

async function callback(
  ctx: Ctx,
  started: Pick<StartResult, 'state' | 'stateCookie'>,
  extraQuery = '',
  cookie?: string,
) {
  const cookieHeader = cookie ?? started.stateCookie
  return ctx.app.inject({
    method: 'GET',
    url: `/api/auth/sso/${PROVIDER_SLUG}/callback?code=test-code&state=${encodeURIComponent(
      started.state,
    )}${extraQuery}`,
    headers: cookieHeader === '' ? {} : { cookie: cookieHeader },
  })
}

/** start → 用 start 里的 nonce 伪装 IdP 签发 token → callback。 */
async function ssoLogin(
  ctx: Ctx,
  claims: Record<string, unknown>,
  opts: { redirect?: string } = {},
) {
  const started = parseStart(await start(ctx, opts))
  ctx.idp.nonce = started.nonce
  ctx.idp.claims = claims
  return { started, res: await callback(ctx, started) }
}

function headerCookies(header: string | string[] | undefined): string {
  if (header === undefined) return ''
  return Array.isArray(header) ? header.map(String).join('; ') : String(header)
}

function cookieFor(header: string | string[] | undefined, name: string): string | undefined {
  const match = headerCookies(header).match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`))
  return match === null ? undefined : `${name}=${match[1]}`
}

function insertUser(
  db: Ctx['db'],
  input: {
    id: number
    username: string
    roleId: number
    status?: 'active' | 'disabled'
    mustChangePassword?: boolean
  },
): void {
  db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (?,?,?,?,'x',?,?,?)`,
  ).run(
    input.id,
    input.username,
    input.username,
    input.roleId,
    input.status ?? 'active',
    new Date(NOW).toISOString(),
    input.mustChangePassword ? 1 : 0,
  )
}

function linkIdentity(ctx: Ctx, userId: number, subject: string): void {
  ctx.store.linkIdentity({
    userId,
    providerId: ctx.provider.id,
    subject,
    email: null,
    displayName: null,
    nowIso: new Date(NOW).toISOString(),
  })
}

function loginAudits(db: Ctx['db']): Array<Record<string, unknown>> {
  const rows = db
    .prepare("select detail_json from audit_events where kind = 'auth.login' order by id")
    .all() as Array<{ detail_json: string }>
  return rows.map((row) => JSON.parse(row.detail_json) as Record<string, unknown>)
}

test('providers endpoint lists only enabled providers; hidden without a master key', async () => {
  const ctx = setup()
  const res = await ctx.app.inject({ method: 'GET', url: '/api/auth/sso/providers' })
  expect(res.statusCode).toBe(200)
  expect(res.json()).toEqual({
    available: true,
    providers: [{ slug: PROVIDER_SLUG, name: 'Mock 企业登录', type: 'oidc' }],
  })

  ctx.store.update(ctx.provider.id, { enabled: false }, new Date(NOW).toISOString())
  const disabled = await ctx.app.inject({ method: 'GET', url: '/api/auth/sso/providers' })
  expect(disabled.json()).toEqual({ available: false, providers: [] })

  const noKeyApp = buildApp({
    db: ctx.db,
    sessions: new SessionStore(ctx.db, undefined, () => new Date(NOW)),
    now: () => new Date(NOW),
    identityProviders: new IdentityProviderStore(ctx.db, null, () => new Date(NOW)),
    ssoAllowHttp: true,
  })
  const unavailable = await noKeyApp.inject({ method: 'GET', url: '/api/auth/sso/providers' })
  expect(unavailable.json()).toEqual({ available: false, providers: [] })
})

test('start redirects to the IdP with PKCE/state/nonce and an HttpOnly state cookie', async () => {
  const ctx = setup()
  const res = await start(ctx, { redirect: '/t/alice.zhang/' })
  const started = parseStart(res)

  expect(started.location.origin + started.location.pathname).toBe(`${ISSUER}/authorize`)
  expect(started.location.searchParams.get('response_type')).toBe('code')
  expect(started.location.searchParams.get('client_id')).toBe(CLIENT_ID)
  expect(started.location.searchParams.get('redirect_uri')).toBe(
    'http://dsh.test/api/auth/sso/corp/callback',
  )
  expect(started.location.searchParams.get('scope')).toBe('openid profile email')
  expect(started.location.searchParams.get('code_challenge_method')).toBe('S256')
  expect(started.nonce.length).toBeGreaterThanOrEqual(32)

  const row = ctx.db
    .prepare('select code_verifier, nonce, redirect_path from sso_login_states where state = ?')
    .get(started.state) as { code_verifier: string; nonce: string; redirect_path: string | null }
  expect(codeChallengeS256(row.code_verifier)).toBe(
    started.location.searchParams.get('code_challenge'),
  )
  expect(row.nonce).toBe(started.nonce)
  expect(row.redirect_path).toBe('/t/alice.zhang/')

  const cookie = started.setCookie.toLowerCase()
  expect(cookie).toContain('httponly')
  expect(cookie).toContain('samesite=lax')
  expect(cookie).toContain('path=/api/auth/sso')
  expect(cookie).toContain('max-age=600')
})

test('full flow auto-provisions a user, issues session + CSRF and lands on the workspace', async () => {
  const ctx = setup()
  const { started, res } = await ssoLogin(
    ctx,
    {
      sub: 'sub-alice',
      email: 'alice.zhang@example.com',
      name: 'Alice Zhang',
      preferred_username: 'Alice.Zhang',
    },
    { redirect: '/t/alice.zhang/' },
  )

  expect(res.statusCode).toBe(302)
  expect(res.headers.location).toBe('/t/alice.zhang/')
  const setCookie = headerCookies(res.headers['set-cookie'] as string | string[] | undefined)
  const sessionCookie = cookieFor(setCookie, 'ha_session')
  expect(sessionCookie).toBeDefined()
  expect(cookieFor(setCookie, 'ha_csrf')).toBeDefined()
  // callback 清掉一次性 state cookie。
  expect(setCookie).toMatch(/ha_sso_state=;/)

  // 换码请求带上了授权码、redirect_uri 与 PKCE verifier。
  expect(ctx.idp.lastTokenBody?.get('code')).toBe('test-code')
  expect(ctx.idp.lastTokenBody?.get('redirect_uri')).toBe(
    'http://dsh.test/api/auth/sso/corp/callback',
  )
  expect(ctx.idp.lastTokenBody?.get('code_verifier')).toBeTruthy()
  expect(ctx.idp.lastTokenBody?.get('client_secret')).toBe(CLIENT_SECRET)

  const user = ctx.db
    .prepare('select * from users where username = ?')
    .get('alice.zhang') as Record<string, unknown>
  expect(user).toMatchObject({
    display_name: 'Alice Zhang',
    role_id: 2,
    status: 'active',
    must_change_password: 0,
  })
  const identity = ctx.db.prepare('select * from user_identities').get() as Record<string, unknown>
  expect(identity).toMatchObject({ subject: 'sub-alice', provider_id: ctx.provider.id })

  const me = await ctx.app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: sessionCookie! },
  })
  expect(me.statusCode).toBe(200)
  expect(me.json().user.username).toBe('alice.zhang')
  expect(me.json().user.isAdmin).toBe(false)

  expect(loginAudits(ctx.db)).toEqual([
    expect.objectContaining({
      method: 'sso',
      providerId: ctx.provider.id,
      autoProvisioned: true,
    }),
  ])
  const auditText = JSON.stringify(
    ctx.db.prepare('select detail_json from audit_events').all(),
  )
  expect(auditText).not.toContain('test-code')
  expect(auditText).not.toContain(started.state)
})

test('a second login with the same subject reuses the account and its identity', async () => {
  const ctx = setup()
  const claims = {
    sub: 'sub-alice',
    email: 'alice.zhang@example.com',
    name: 'Alice Zhang',
    preferred_username: 'Alice.Zhang',
  }
  await ssoLogin(ctx, claims)
  const { res } = await ssoLogin(ctx, { ...claims, name: 'Alice Zhang' })

  expect(res.statusCode).toBe(302)
  expect(
    (ctx.db.prepare('select count(*) as c from users').get() as { c: number }).c,
  ).toBe(1)
  expect(
    (ctx.db.prepare('select count(*) as c from user_identities').get() as { c: number }).c,
  ).toBe(1)
  const audits = loginAudits(ctx.db)
  expect(audits).toHaveLength(2)
  expect(audits[1]).toMatchObject({ method: 'sso', autoProvisioned: false })
})

test('username collisions get a numeric suffix and other workspaces land on /home', async () => {
  const ctx = setup()
  insertUser(ctx.db, { id: 20, username: 'alice.zhang', roleId: 2 })
  const { res } = await ssoLogin(
    ctx,
    { sub: 'sub-2', email: 'a@example.com', preferred_username: 'Alice.Zhang' },
    { redirect: '/t/someone-else/' },
  )
  expect(res.statusCode).toBe(302)
  expect(res.headers.location).toBe('/home')
  expect(
    (ctx.db.prepare("select count(*) as c from users where username = 'alice.zhang-2'").get() as {
      c: number
    }).c,
  ).toBe(1)
})

test('regular-user landing: /home by default, own workspace deep links and safe redirects preserved', async () => {
  const ctx = setup()
  const claims = { sub: 'sub-carol', email: 'carol@example.com', preferred_username: 'carol' }

  const noRedirect = await ssoLogin(ctx, claims)
  expect(noRedirect.res.headers.location).toBe('/home')

  const bareWorkspace = await ssoLogin(ctx, claims, { redirect: '/t/carol' })
  expect(bareWorkspace.res.headers.location).toBe('/t/carol/')

  const ownWorkspace = await ssoLogin(ctx, claims, { redirect: '/t/carol/' })
  expect(ownWorkspace.res.headers.location).toBe('/t/carol/')

  const ownDeepLink = await ssoLogin(ctx, claims, { redirect: '/t/carol/kb?tab=1' })
  expect(ownDeepLink.res.headers.location).toBe('/t/carol/kb?tab=1')

  for (const other of ['/t/someone-else/', '/t/carol-2/', '/t/carol2/']) {
    const otherWorkspace = await ssoLogin(ctx, claims, { redirect: other })
    expect(otherWorkspace.res.headers.location, other).toBe('/home')
  }

  for (const safe of ['/secrets', '/kb', '/home?tab=1']) {
    const safeRedirect = await ssoLogin(ctx, claims, { redirect: safe })
    expect(safeRedirect.res.headers.location, safe).toBe(safe)
  }
})

test('admin and must-change-password landing rules', async () => {
  const ctx = setup()
  insertUser(ctx.db, { id: 30, username: 'root', roleId: 1 })
  linkIdentity(ctx, 30, 'admin-sub')
  const admin = await ssoLogin(ctx, { sub: 'admin-sub' })
  expect(admin.res.headers.location).toBe('/users')

  const adminWithRedirect = await ssoLogin(ctx, { sub: 'admin-sub' }, { redirect: '/kb' })
  expect(adminWithRedirect.res.headers.location).toBe('/kb')

  insertUser(ctx.db, { id: 31, username: 'pending', roleId: 2, mustChangePassword: true })
  linkIdentity(ctx, 31, 'pending-sub')
  const pending = await ssoLogin(ctx, { sub: 'pending-sub' })
  expect(pending.res.headers.location).toBe('/change-password')
})

test('auto-provision off, disabled users and MFA-enabled users are refused with fixed codes', async () => {
  const ctx = setup({ autoProvision: false })
  const notLinked = await ssoLogin(ctx, { sub: 'stranger' })
  expect(notLinked.res.headers.location).toBe('http://dsh.test/login?sso_error=sso_account_not_linked')
  expect(
    (ctx.db.prepare('select count(*) as c from users').get() as { c: number }).c,
  ).toBe(0)

  const mfaCtx = setup({ mfa: true })
  insertUser(mfaCtx.db, { id: 40, username: 'disabled', roleId: 2, status: 'disabled' })
  linkIdentity(mfaCtx, 40, 'disabled-sub')
  const disabled = await ssoLogin(mfaCtx, { sub: 'disabled-sub' })
  expect(disabled.res.headers.location).toBe('http://dsh.test/login?sso_error=sso_account_disabled')

  insertUser(mfaCtx.db, { id: 41, username: 'totp', roleId: 2 })
  linkIdentity(mfaCtx, 41, 'totp-sub')
  mfaCtx.db
    .prepare(
      `insert into user_mfa(user_id, secret_nonce, secret_ciphertext, secret_tag, confirmed_at, created_at, updated_at)
       values (41, 'n', 'c', 't', ?, ?, ?)`,
    )
    .run(new Date(NOW).toISOString(), new Date(NOW).toISOString(), new Date(NOW).toISOString())
  const totp = await ssoLogin(mfaCtx, { sub: 'totp-sub' })
  expect(totp.res.headers.location).toBe('http://dsh.test/login?sso_error=sso_mfa_required')
  expect(cookieFor(totp.res.headers['set-cookie'] as string | string[], 'ha_session')).toBeUndefined()
})

test('deployment-wide MFA requirement marks the SSO session as enrollment-pending', async () => {
  const ctx = setup({ mfa: true, mfaRequired: 'all' })
  const { res } = await ssoLogin(ctx, { sub: 'sub-mfa', preferred_username: 'mfa.user' })
  expect(res.statusCode).toBe(302)
  expect(res.headers.location).toBe('/mfa-setup')

  const sessionCookie = cookieFor(
    res.headers['set-cookie'] as string | string[],
    'ha_session',
  )
  const me = await ctx.app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: sessionCookie! },
  })
  expect(me.statusCode).toBe(200)
  const blocked = await ctx.app.inject({
    method: 'GET',
    url: '/api/projects',
    headers: { cookie: sessionCookie! },
  })
  expect(blocked.statusCode).toBe(403)
  expect(blocked.json()).toEqual({ error: 'mfa_enrollment_required' })
})

test('state must match the HttpOnly cookie exactly once and must not be expired', async () => {
  const ctx = setup()
  const started = parseStart(await start(ctx))

  const noCookie = await callback(ctx, started, '', '')
  expect(noCookie.headers.location).toBe('http://dsh.test/login?sso_error=sso_invalid_state')

  const tampered = await ctx.app.inject({
    method: 'GET',
    url: `/api/auth/sso/corp/callback?code=test-code&state=someone-else`,
    headers: { cookie: started.stateCookie },
  })
  expect(tampered.headers.location).toBe('http://dsh.test/login?sso_error=sso_invalid_state')

  ctx.idp.nonce = started.nonce
  ctx.idp.claims = { sub: 'replay-sub' }
  const first = await callback(ctx, started)
  expect(first.statusCode).toBe(302)
  expect(first.headers.location).not.toContain('sso_error')
  const replay = await callback(ctx, started)
  expect(replay.headers.location).toBe('http://dsh.test/login?sso_error=sso_invalid_state')

  const lateCtx = setup()
  const late = parseStart(await start(lateCtx))
  lateCtx.clock.nowMs += 11 * 60 * 1000
  lateCtx.idp.nonce = late.nonce
  const expired = await callback(lateCtx, late)
  expect(expired.headers.location).toBe('http://dsh.test/login?sso_error=sso_invalid_state')
})

test('IdP-denied logins and unknown/disabled providers fail with fixed redirects', async () => {
  const ctx = setup()
  const denied = await ctx.app.inject({
    method: 'GET',
    url: '/api/auth/sso/corp/callback?error=access_denied',
  })
  expect(denied.statusCode).toBe(302)
  expect(denied.headers.location).toBe('http://dsh.test/login?sso_error=sso_denied')

  const unknown = await start(ctx, { slug: 'nope' })
  expect(unknown.statusCode).toBe(404)
  expect(unknown.json()).toEqual({ error: 'not_found' })

  ctx.store.update(ctx.provider.id, { enabled: false }, new Date(NOW).toISOString())
  const disabled = await start(ctx)
  expect(disabled.statusCode).toBe(404)
})

test('without a secrets master key SSO start still redirects to the fixed unavailable error', async () => {
  const ctx = setup()
  const noKeyApp = buildApp({
    db: ctx.db,
    sessions: new SessionStore(ctx.db, undefined, () => new Date(NOW)),
    now: () => new Date(NOW),
    identityProviders: new IdentityProviderStore(ctx.db, null, () => new Date(NOW)),
    ssoAllowHttp: true,
    tenantPublicBaseUrl: 'http://dsh.test',
  })
  const res = await noKeyApp.inject({
    method: 'GET',
    url: '/api/auth/sso/corp/start?redirect=%2Ft%2Froot%2F',
  })
  expect(res.statusCode).toBe(302)
  expect(res.headers.location).toBe('http://dsh.test/login?sso_error=sso_unavailable&redirect=%2Ft%2Froot%2F')
})

test('start and callback are rate limited per IP with Retry-After', async () => {
  const ctx = setup({ limiter: new SlidingWindowLimiter({ limit: 1, windowMs: 60_000 }, () => new Date(NOW)) })
  const first = await start(ctx)
  expect(first.statusCode).toBe(302)
  const second = await start(ctx)
  expect(second.statusCode).toBe(429)
  expect(second.json()).toEqual({ error: 'rate_limited' })
  expect(second.headers['retry-after']).toBeDefined()
})

test('sanitizeRedirect only accepts same-site absolute paths', () => {
  expect(sanitizeRedirect('/t/alice/')).toBe('/t/alice/')
  expect(sanitizeRedirect('/login?x=1')).toBe('/login?x=1')
  for (const bad of ['//evil.example', 'https://evil.example', 'javascript:alert(1)', '', '/a\r\nb', '/t/alice/../root/', '/t/a/%2e%2e/root/', '/'.repeat(600), 42, null]) {
    expect(sanitizeRedirect(bad), String(bad)).toBeNull()
  }
})
