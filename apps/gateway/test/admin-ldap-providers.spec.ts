import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import type { Database } from 'better-sqlite3'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { AuditLog } from '../src/audit'
import { IdentityProviderStore, type LdapConnectionConfig } from '../src/sso/store'
import { OidcClient } from '../src/sso/oidc'
import { LdapError, type LdapConnectionTester, type LdapTestResult } from '../src/sso/ldap/client'

/**
 * 身份源管理 API 的 LDAP 分支：类型分派 / 输入校验 / secret 永不回显 /
 * 绑定密码轮换 / 连通性测试 / 审计快照。OIDC 行为由 admin-identity-providers
 * 的既有用例守护，这里只验证「加类型后 OIDC 没变、跨类型字段被拒」。
 */

const NOW = Date.parse('2026-12-10T08:00:00.000Z')
const MASTER_KEY = Buffer.alloc(32, 7)
const SECRET = ['ldap', 'bind', 'secret'].join('-')
const NEW_SECRET = ['rotated', 'bind', 'secret'].join('-')
const CA_PEM = readFileSync(new URL('./fixtures/ldap-test-ca.pem', import.meta.url), 'utf8')
const ISSUER = 'https://idp.example.com'

const METADATA = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/jwks`,
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function seed(db: Database): void {
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  const insertUser = db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (?, ?, ?, ?, 'x', 'active', '2026-01-01T00:00:00.000Z', 0)`,
  )
  insertUser.run(1, 'root', 'Root', 1)
  insertUser.run(2, 'alice', 'Alice', 2)
}

interface TesterState {
  calls: LdapConnectionConfig[]
  behavior: 'ok' | 'fail'
}

interface MountOptions {
  masterKey?: Buffer | null
  allowPlaintext?: boolean
  tester?: LdapConnectionTester
}

function mount(db: Database, options: MountOptions = {}) {
  const now = () => new Date(NOW)
  const masterKey = options.masterKey === undefined ? MASTER_KEY : options.masterKey
  const store = new IdentityProviderStore(db, masterKey, now)
  const oidc = new OidcClient({
    fetchImpl: (async () => json(METADATA)) as typeof fetch,
    now,
    allowHttp: true,
  })
  const sessions = new SessionStore(db, undefined, now)
  const state: TesterState = { calls: [], behavior: 'ok' }
  const tester: LdapConnectionTester =
    options.tester ?? {
      async testConnection(config: LdapConnectionConfig): Promise<LdapTestResult> {
        state.calls.push(config)
        if (state.behavior === 'fail') throw new LdapError('ldap_tls_failed')
        return { urlHost: 'dc.example.com:636', baseDn: config.baseDn, tls: true }
      },
    }
  const app = buildApp({
    db,
    sessions,
    now,
    audit: new AuditLog(db, now),
    identityProviders: store,
    oidcClient: oidc,
    ldapAllowPlaintext: options.allowPlaintext ?? true,
    ldapTester: tester,
  })
  return { app, store, sessions, state }
}

function setup(options: MountOptions = {}) {
  const db = openDb(':memory:')
  seed(db)
  return { db, ...mount(db, options) }
}

type Ctx = ReturnType<typeof setup>

function headersFor(sessions: SessionStore, userId = 1): Record<string, string> {
  const token = sessions.create(userId)
  const csrf = `csrf-${userId}-${Math.random().toString(36).slice(2)}`
  return {
    cookie: `ha_session=${token}; ha_csrf=${csrf}`,
    'x-csrf-token': csrf,
  }
}

function ldapBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'ldap',
    slug: 'corp',
    name: 'Mock 目录',
    url: 'ldaps://dc.example.com:636',
    baseDn: 'dc=example,dc=com',
    bindDn: 'cn=svc,dc=example,dc=com',
    bindSecret: SECRET,
    userFilter: '(uid={username})',
    attrUsername: 'uid',
    attrEmail: 'mail',
    attrDisplayName: 'displayName',
    autoProvision: true,
    defaultRoleId: 2,
    ...overrides,
  }
}

function oidcBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    slug: 'corp-oidc',
    name: 'Mock 企业登录',
    issuer: ISSUER,
    clientId: 'hundred-artisans',
    clientSecret: ['oidc', 'client', 'secret'].join('-'),
    ...overrides,
  }
}

async function createLdap(
  ctx: Ctx,
  overrides: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/identity-providers',
    headers: headersFor(ctx.sessions),
    payload: ldapBody(overrides),
  })
  return { status: res.statusCode, body: res.json() }
}

function patch(
  ctx: ReturnType<typeof mount>,
  id: number,
  payload: Record<string, unknown>,
) {
  return ctx.app.inject({
    method: 'PATCH',
    url: `/api/admin/identity-providers/${id}`,
    headers: headersFor(ctx.sessions),
    payload,
  })
}

test('LDAP create stores the bind secret encrypted and never echoes it', async () => {
  const ctx = setup()
  const created = await createLdap(ctx, { caPem: CA_PEM })
  expect(created.status).toBe(201)
  const provider = created.body.provider as Record<string, unknown>
  expect(provider).toMatchObject({
    type: 'ldap',
    slug: 'corp',
    url: 'ldaps://dc.example.com:636',
    baseDn: 'dc=example,dc=com',
    bindDn: 'cn=svc,dc=example,dc=com',
    userFilter: '(uid={username})',
    attrUsername: 'uid',
    caConfigured: true,
    autoProvision: true,
    defaultRoleId: 2,
  })
  const createdText = JSON.stringify(created.body)
  expect(createdText).not.toContain(SECRET)
  expect(createdText).not.toContain('BEGIN CERTIFICATE')

  const listed = await ctx.app.inject({
    method: 'GET',
    url: '/api/admin/identity-providers',
    headers: headersFor(ctx.sessions),
  })
  const listText = JSON.stringify(listed.json())
  expect(listText).not.toContain(SECRET)
  expect(listText).not.toContain('BEGIN CERTIFICATE')
  expect(listText).not.toContain('ciphertext')

  const audits = ctx.db
    .prepare("select * from audit_events where kind = 'identity_provider.create'")
    .all()
  const auditText = JSON.stringify(audits)
  expect(auditText).not.toContain(SECRET)
  expect(auditText).not.toContain('BEGIN CERTIFICATE')
  const after = JSON.parse(
    (audits[0] as { after_json: string }).after_json,
  ) as Record<string, unknown>
  expect(after).toMatchObject({ type: 'ldap', bindDn: 'cn=svc,dc=example,dc=com', caConfigured: true })
})

test('type dispatch: unknown type and cross-type fields are rejected, OIDC is unchanged', async () => {
  const ctx = setup()
  const headers = headersFor(ctx.sessions)
  const post = (payload: Record<string, unknown>) =>
    ctx.app.inject({ method: 'POST', url: '/api/admin/identity-providers', headers, payload })

  const unknown = await post({ ...ldapBody(), type: 'saml' })
  expect(unknown.statusCode).toBe(400)
  expect(unknown.json()).toEqual({ error: 'invalid_type' })

  const ldapWithOidc = await post({ ...ldapBody(), issuer: ISSUER })
  expect(ldapWithOidc.statusCode).toBe(400)
  expect(ldapWithOidc.json()).toEqual({ error: 'invalid_request' })

  const oidcWithLdap = await post({ ...oidcBody(), url: 'ldaps://dc.example.com' })
  expect(oidcWithLdap.statusCode).toBe(400)
  expect(oidcWithLdap.json()).toEqual({ error: 'invalid_request' })

  // 不带 type 的 OIDC 创建保持旧行为。
  const oidc = await post(oidcBody())
  expect(oidc.statusCode).toBe(201)
  expect(oidc.json().provider.type).toBe('oidc')

  const oidcId = oidc.json().provider.id as number
  const oidcPatchType = await patch(ctx, oidcId, { type: 'ldap' })
  expect(oidcPatchType.statusCode).toBe(400)
  expect(oidcPatchType.json()).toEqual({ error: 'invalid_request' })

  const oidcPatchLdapField = await patch(ctx, oidcId, { userFilter: '(uid={username})' })
  expect(oidcPatchLdapField.statusCode).toBe(400)
  expect(oidcPatchLdapField.json()).toEqual({ error: 'invalid_request' })

  // LDAP：autoProvision 必须有非管理员默认角色。
  const noRole = await createLdap(ctx, { defaultRoleId: undefined })
  expect(noRole.status).toBe(400)
  expect(noRole.body).toEqual({ error: 'invalid_role' })
})

test('LDAP validation table maps every bad field to a fixed code', async () => {
  const ctx = setup()
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ url: 'https://dc.example.com' }, 'invalid_ldap_url'],
    [{ url: 'ldaps://svc:pass@dc.example.com' }, 'invalid_ldap_url'],
    [{ url: 'ldaps://dc.example.com/dc=example' }, 'invalid_ldap_url'],
    [{ url: 'ldaps://dc.example.com?x=1' }, 'invalid_ldap_url'],
    [{ url: 'ldaps://dc.example.com#frag' }, 'invalid_ldap_url'],
    [{ url: 'ldaps://dc.example.com:99999' }, 'invalid_ldap_url'],
    [{ baseDn: '   ' }, 'invalid_ldap_base_dn'],
    [{ bindDn: 'cn=svc,dc=example,dc=com', bindSecret: '' }, 'invalid_ldap_bind_secret'],
    [{ bindDn: null }, 'invalid_request'],
    [{ userFilter: '(uid=alice)' }, 'invalid_ldap_user_filter'],
    [{ userFilter: '(uid=*{username}*)' }, 'invalid_ldap_user_filter'],
    [{ userFilter: '((uid={username})' }, 'invalid_ldap_user_filter'],
    [{ attrUsername: 'bad attr' }, 'invalid_ldap_attr'],
    [{ attrEmail: '1mail' }, 'invalid_ldap_attr'],
    [{ caPem: 'not a certificate' }, 'invalid_ldap_ca'],
  ]
  for (const [overrides, error] of cases) {
    const result = await createLdap(ctx, overrides)
    expect(result.status, JSON.stringify(overrides)).toBe(400)
    expect(result.body, JSON.stringify(overrides)).toEqual({ error })
  }
  // 全部失败后不应留下任何身份源。
  const count = (
    ctx.db.prepare('select count(*) as c from identity_providers').get() as { c: number }
  ).c
  expect(count).toBe(0)
})

test('plaintext ldap:// is refused unless the switch is on; ldaps always works', async () => {
  const guarded = setup({ allowPlaintext: false })
  const plain = await createLdap(guarded, { url: 'ldap://dc.example.com:389' })
  expect(plain.status).toBe(400)
  expect(plain.body).toEqual({ error: 'ldap_plaintext_forbidden' })
  const tls = await createLdap(guarded, { url: 'ldaps://dc.example.com:636' })
  expect(tls.status).toBe(201)

  const open = setup({ allowPlaintext: true })
  const allowed = await createLdap(open, { url: 'ldap://dc.example.com:389' })
  expect(allowed.status).toBe(201)
})

test('anonymous bind needs no secrets master key; a bound provider does', async () => {
  const anonymous = setup({ masterKey: null })
  const anon = await createLdap(anonymous, {
    bindDn: undefined,
    bindSecret: undefined,
  })
  expect(anon.status).toBe(201)

  const bound = setup({ masterKey: null })
  const refused = await createLdap(bound)
  expect(refused.status).toBe(503)
  expect(refused.body).toEqual({ error: 'secrets_key_missing' })
})

test('PATCH rotates the bind secret; clearing bindDn makes the provider anonymous', async () => {
  const ctx = setup()
  const created = await createLdap(ctx)
  const id = (created.body.provider as { id: number }).id

  const renamed = await patch(ctx, id, { name: '新名字' })
  expect(renamed.statusCode).toBe(200)
  expect(ctx.store.ldapConfig(id)?.bindSecret).toBe(SECRET)

  const newDnWithoutSecret = await patch(ctx, id, { bindDn: 'cn=svc2,dc=example,dc=com' })
  expect(newDnWithoutSecret.statusCode).toBe(400)
  expect(newDnWithoutSecret.json()).toEqual({ error: 'invalid_ldap_bind_secret' })

  const rotated = await patch(ctx, id, {
    bindDn: 'cn=svc2,dc=example,dc=com',
    bindSecret: NEW_SECRET,
  })
  expect(rotated.statusCode).toBe(200)
  expect(rotated.json().provider.bindDn).toBe('cn=svc2,dc=example,dc=com')
  expect(JSON.stringify(rotated.json())).not.toContain(NEW_SECRET)
  expect(ctx.store.ldapConfig(id)?.bindSecret).toBe(NEW_SECRET)

  const cleared = await patch(ctx, id, { bindDn: null })
  expect(cleared.statusCode).toBe(200)
  const summary = cleared.json().provider as Record<string, unknown>
  expect(summary.bindDn).toBeNull()
  const config = ctx.store.ldapConfig(id)
  expect(config?.bindDn).toBeNull()
  expect(config?.bindSecret).toBeNull()

  const secretWithoutDn = await patch(ctx, id, { bindSecret: NEW_SECRET })
  expect(secretWithoutDn.statusCode).toBe(400)
  expect(secretWithoutDn.json()).toEqual({ error: 'invalid_request' })

  const auditText = JSON.stringify(
    ctx.db.prepare("select * from audit_events where kind = 'identity_provider.update'").all(),
  )
  expect(auditText).not.toContain(SECRET)
  expect(auditText).not.toContain(NEW_SECRET)
})

test('rotate-bind-secret covers bound, anonymous, non-LDAP and missing-key cases', async () => {
  const ctx = setup()
  const created = await createLdap(ctx)
  const id = (created.body.provider as { id: number }).id

  const rotate = (target: number, payload: Record<string, unknown>, headers = headersFor(ctx.sessions)) =>
    ctx.app.inject({
      method: 'POST',
      url: `/api/admin/identity-providers/${target}/rotate-bind-secret`,
      headers,
      payload,
    })

  const rotated = await rotate(id, { bindSecret: NEW_SECRET })
  expect(rotated.statusCode).toBe(200)
  expect(JSON.stringify(rotated.json())).not.toContain(NEW_SECRET)
  expect(ctx.store.ldapConfig(id)?.bindSecret).toBe(NEW_SECRET)

  const blank = await rotate(id, { bindSecret: '' })
  expect(blank.statusCode).toBe(400)
  expect(blank.json()).toEqual({ error: 'invalid_ldap_bind_secret' })

  const missing = await rotate(999, { bindSecret: NEW_SECRET })
  expect(missing.statusCode).toBe(404)

  const oidc = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/identity-providers',
    headers: headersFor(ctx.sessions),
    payload: oidcBody(),
  })
  const oidcId = (oidc.json().provider as { id: number }).id
  const onOidc = await rotate(oidcId, { bindSecret: NEW_SECRET })
  expect(onOidc.statusCode).toBe(404)

  const anonymousCtx = setup()
  const anonymous = await createLdap(anonymousCtx, { bindDn: undefined, bindSecret: undefined })
  const anonymousId = (anonymous.body.provider as { id: number }).id
  const onAnonymous = await anonymousCtx.app.inject({
    method: 'POST',
    url: `/api/admin/identity-providers/${anonymousId}/rotate-bind-secret`,
    headers: headersFor(anonymousCtx.sessions),
    payload: { bindSecret: NEW_SECRET },
  })
  expect(onAnonymous.statusCode).toBe(400)
  expect(onAnonymous.json()).toEqual({ error: 'invalid_request' })

  // 同一数据库换一个没有主密钥的实例：解密拿不到绑定密码，轮换必须 503。
  const keyless = mount(ctx.db, { masterKey: null })
  const refused = await keyless.app.inject({
    method: 'POST',
    url: `/api/admin/identity-providers/${id}/rotate-bind-secret`,
    headers: headersFor(keyless.sessions),
    payload: { bindSecret: 'another-secret' },
  })
  expect(refused.statusCode).toBe(503)
  expect(refused.json()).toEqual({ error: 'secrets_key_missing' })
})

test('connection test decrypts the bind secret for the tester but never exposes it', async () => {
  const ctx = setup()
  const created = await createLdap(ctx)
  const id = (created.body.provider as { id: number }).id
  const headers = headersFor(ctx.sessions)

  const ok = await ctx.app.inject({
    method: 'POST',
    url: `/api/admin/identity-providers/${id}/test`,
    headers,
  })
  expect(ok.statusCode).toBe(200)
  expect(ok.json()).toEqual({
    ok: true,
    urlHost: 'dc.example.com:636',
    baseDn: 'dc=example,dc=com',
    tls: true,
  })
  expect(ctx.state.calls).toHaveLength(1)
  expect(ctx.state.calls[0]!.bindSecret).toBe(SECRET)
  expect(JSON.stringify(ok.json())).not.toContain(SECRET)

  ctx.state.behavior = 'fail'
  const failed = await ctx.app.inject({
    method: 'POST',
    url: `/api/admin/identity-providers/${id}/test`,
    headers,
  })
  expect(failed.statusCode).toBe(200)
  expect(failed.json()).toEqual({ ok: false, error: 'ldap_tls_failed' })

  const auditText = JSON.stringify(
    ctx.db.prepare("select * from audit_events where kind = 'identity_provider.test'").all(),
  )
  expect(auditText).not.toContain(SECRET)

  const keyless = mount(ctx.db, { masterKey: null })
  const refused = await keyless.app.inject({
    method: 'POST',
    url: `/api/admin/identity-providers/${id}/test`,
    headers: headersFor(keyless.sessions),
  })
  expect(refused.statusCode).toBe(503)
  expect(refused.json()).toEqual({ error: 'secrets_key_missing' })
})
