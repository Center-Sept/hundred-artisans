import { expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { AuditLog } from '../src/audit'
import { IdentityProviderStore } from '../src/sso/store'
import { OidcClient } from '../src/sso/oidc'

/**
 * 身份源管理 API：权限 / CSRF / 校验 / secret 不回显 / 轮换 / 连通性测试 /
 * 删除保护 / 审计。管理员身份用 SessionStore 直接建会话，避免依赖登录接口。
 */

const NOW = Date.parse('2026-12-10T08:00:00.000Z')
const MASTER_KEY = Buffer.alloc(32, 7)
const ISSUER = 'https://idp.example.com'
const CLIENT_SECRET = ['fake', 'admin', 'secret'].join('-')
const NEW_SECRET = ['rotated', 'admin', 'secret'].join('-')

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

const METADATA = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/jwks`,
}

type FetchHandler = (url: string) => Response | Promise<Response>

function setup(options: { fetch?: FetchHandler } = {}) {
  const db = openDb(':memory:')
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

  const now = () => new Date(NOW)
  const store = new IdentityProviderStore(db, MASTER_KEY, now)
  const oidc = new OidcClient({
    fetchImpl: (async (input: string | URL | Request) =>
      (options.fetch ?? (() => json(METADATA)))(String(input))) as typeof fetch,
    now,
    allowHttp: true,
  })
  const sessions = new SessionStore(db, undefined, now)
  const app = buildApp({
    db,
    sessions,
    now,
    audit: new AuditLog(db, now),
    identityProviders: store,
    oidcClient: oidc,
  })
  return { db, app, sessions, store, oidc }
}

type Ctx = ReturnType<typeof setup>

function headersFor(
  sessions: SessionStore,
  userId: number,
  options: { csrf?: boolean } = {},
): Record<string, string> {
  const token = sessions.create(userId)
  const cookies = [`ha_session=${token}`]
  const headers: Record<string, string> = {}
  if (options.csrf !== false) {
    const csrf = `csrf-${userId}-${Math.random().toString(36).slice(2)}`
    cookies.push(`ha_csrf=${csrf}`)
    headers['x-csrf-token'] = csrf
  }
  headers.cookie = cookies.join('; ')
  return headers
}

function providerBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    slug: 'corp',
    name: 'Mock 企业登录',
    issuer: ISSUER,
    clientId: 'hundred-artisans',
    clientSecret: CLIENT_SECRET,
    tokenAuthMethod: 'client_secret_basic',
    scopes: ['email', 'profile'],
    autoProvision: true,
    defaultRoleId: 2,
    enabled: true,
    ...overrides,
  }
}

async function createProvider(
  ctx: Ctx,
  headers: Record<string, string>,
  overrides: Record<string, unknown> = {},
): Promise<number> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/identity-providers',
    headers,
    payload: providerBody(overrides),
  })
  expect(res.statusCode).toBe(201)
  return res.json().provider.id as number
}

function auditRows(ctx: Ctx, kind?: string): Array<Record<string, unknown>> {
  return (
    kind === undefined
      ? ctx.db.prepare('select * from audit_events order by id').all()
      : ctx.db.prepare('select * from audit_events where kind = ? order by id').all(kind)
  ) as Array<Record<string, unknown>>
}

test('create/list never expose the client secret and write an audit snapshot', async () => {
  const ctx = setup()
  const admin = headersFor(ctx.sessions, 1)

  const created = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/identity-providers',
    headers: admin,
    payload: providerBody(),
  })
  expect(created.statusCode).toBe(201)
  const provider = created.json().provider
  expect(provider).toMatchObject({
    slug: 'corp',
    name: 'Mock 企业登录',
    type: 'oidc',
    issuer: ISSUER,
    clientId: 'hundred-artisans',
    tokenAuthMethod: 'client_secret_basic',
    scopes: ['openid', 'email', 'profile'],
    autoProvision: true,
    defaultRoleId: 2,
    defaultRoleName: '开发',
    enabled: true,
  })
  expect(JSON.stringify(created.json())).not.toContain(CLIENT_SECRET)
  // secret 已加密落库且可解密（仅服务端换码路径使用）。
  expect(ctx.store.secret(provider.id)).toBe(CLIENT_SECRET)

  const list = await ctx.app.inject({
    method: 'GET',
    url: '/api/admin/identity-providers',
    headers: admin,
  })
  expect(list.statusCode).toBe(200)
  expect(list.json().providers).toHaveLength(1)
  expect(JSON.stringify(list.json())).not.toContain(CLIENT_SECRET)

  const createAudit = auditRows(ctx, 'identity_provider.create')
  expect(createAudit).toHaveLength(1)
  expect(JSON.stringify(createAudit)).not.toContain(CLIENT_SECRET)
  const detail = JSON.parse(String(createAudit[0]!.detail_json)) as Record<string, unknown>
  expect(detail).toMatchObject({
    providerId: provider.id,
    type: 'oidc',
    issuerHost: 'idp.example.com',
    autoProvision: true,
    defaultRoleId: 2,
  })
})

test('validation rejects bad slug/issuer/role/scopes and duplicate slugs', async () => {
  const ctx = setup()
  const admin = headersFor(ctx.sessions, 1)
  await createProvider(ctx, admin)

  const cases: Array<[Record<string, unknown>, string]> = [
    [{ slug: 'Corp!' }, 'invalid_slug'],
    [{ slug: 'corp-2', issuer: 'ftp://idp.example.com' }, 'invalid_issuer'],
    [{ slug: 'corp-2', name: '   ' }, 'invalid_name'],
    [{ slug: 'corp-2', clientId: '' }, 'invalid_client_id'],
    [{ slug: 'corp-2', clientSecret: '' }, 'invalid_client_secret'],
    [{ slug: 'corp-2', tokenAuthMethod: 'private_key_jwt' }, 'invalid_token_auth_method'],
    [{ slug: 'corp-2', scopes: ['openid', 'bad scope'] }, 'invalid_scopes'],
    [{ slug: 'corp-2', defaultRoleId: 1 }, 'invalid_role'],
    [{ slug: 'corp-2', defaultRoleId: 999 }, 'invalid_role'],
    [{ slug: 'corp-2', autoProvision: true, defaultRoleId: null }, 'invalid_role'],
  ]
  for (const [overrides, code] of cases) {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/admin/identity-providers',
      headers: admin,
      payload: providerBody(overrides),
    })
    expect(res.statusCode, JSON.stringify(overrides)).toBe(400)
    expect(res.json()).toEqual({ error: code })
  }

  const duplicate = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/identity-providers',
    headers: admin,
    payload: providerBody(),
  })
  expect(duplicate.statusCode).toBe(409)
  expect(duplicate.json()).toEqual({ error: 'slug_taken' })
})

test('admin permissions and CSRF are enforced', async () => {
  const ctx = setup()
  const anonymous = await ctx.app.inject({
    method: 'GET',
    url: '/api/admin/identity-providers',
  })
  expect(anonymous.statusCode).toBe(401)

  const nonAdmin = await ctx.app.inject({
    method: 'GET',
    url: '/api/admin/identity-providers',
    headers: headersFor(ctx.sessions, 2),
  })
  expect(nonAdmin.statusCode).toBe(403)

  const noCsrf = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/identity-providers',
    headers: headersFor(ctx.sessions, 1, { csrf: false }),
    payload: providerBody(),
  })
  expect(noCsrf.statusCode).toBe(403)
  expect(noCsrf.json()).toEqual({ error: 'csrf' })
})

test('update records before/after, emits enable/disable events and validates invariants', async () => {
  const ctx = setup()
  const admin = headersFor(ctx.sessions, 1)
  const id = await createProvider(ctx, admin)

  const patched = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/admin/identity-providers/${id}`,
    headers: admin,
    payload: { name: '企业统一登录', enabled: false, scopes: 'profile' },
  })
  expect(patched.statusCode).toBe(200)
  expect(patched.json().provider).toMatchObject({
    name: '企业统一登录',
    enabled: false,
    scopes: ['openid', 'profile'],
  })

  const updateAudit = auditRows(ctx, 'identity_provider.update')
  expect(updateAudit).toHaveLength(1)
  const detail = JSON.parse(String(updateAudit[0]!.detail_json)) as Record<string, unknown>
  expect(detail.changed).toEqual(['name', 'scopes', 'enabled'])
  expect(detail.enabled).toBe(false)
  expect(auditRows(ctx, 'identity_provider.disable')).toHaveLength(1)

  const invalid = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/admin/identity-providers/${id}`,
    headers: admin,
    payload: { autoProvision: true, defaultRoleId: null },
  })
  expect(invalid.statusCode).toBe(400)
  expect(invalid.json()).toEqual({ error: 'invalid_role' })

  const empty = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/admin/identity-providers/${id}`,
    headers: admin,
    payload: {},
  })
  expect(empty.statusCode).toBe(400)
  expect(empty.json()).toEqual({ error: 'invalid_request' })

  const missing = await ctx.app.inject({
    method: 'PATCH',
    url: '/api/admin/identity-providers/999',
    headers: admin,
    payload: { name: 'x' },
  })
  expect(missing.statusCode).toBe(404)
})

test('rotate-secret replaces the ciphertext without echoing it', async () => {
  const ctx = setup()
  const admin = headersFor(ctx.sessions, 1)
  const id = await createProvider(ctx, admin)

  const rotated = await ctx.app.inject({
    method: 'POST',
    url: `/api/admin/identity-providers/${id}/rotate-secret`,
    headers: admin,
    payload: { clientSecret: NEW_SECRET },
  })
  expect(rotated.statusCode).toBe(200)
  expect(JSON.stringify(rotated.json())).not.toContain(NEW_SECRET)
  expect(ctx.store.secret(id)).toBe(NEW_SECRET)

  const audit = auditRows(ctx, 'identity_provider.secret.rotate')
  expect(audit).toHaveLength(1)
  expect(JSON.stringify(audit)).not.toContain(NEW_SECRET)
  expect(JSON.stringify(audit)).not.toContain(CLIENT_SECRET)
})

test('connectivity test returns endpoint hosts and a fixed error code', async () => {
  const ctx = setup()
  const admin = headersFor(ctx.sessions, 1)
  const id = await createProvider(ctx, admin)

  const ok = await ctx.app.inject({
    method: 'POST',
    url: `/api/admin/identity-providers/${id}/test`,
    headers: admin,
  })
  expect(ok.statusCode).toBe(200)
  expect(ok.json()).toEqual({
    ok: true,
    issuer: ISSUER,
    authorizationEndpointHost: 'idp.example.com',
    tokenEndpointHost: 'idp.example.com',
    jwksHost: 'idp.example.com',
  })

  const failing = setup({
    fetch: () => {
      throw new Error('ECONNREFUSED')
    },
  })
  const failingAdmin = headersFor(failing.sessions, 1)
  const failingId = await createProvider(failing, failingAdmin)
  const bad = await failing.app.inject({
    method: 'POST',
    url: `/api/admin/identity-providers/${failingId}/test`,
    headers: failingAdmin,
  })
  expect(bad.json()).toEqual({ ok: false, error: 'oidc_network' })
  expect(JSON.stringify(auditRows(failing, 'identity_provider.test'))).toContain('oidc_network')
})

test('delete is blocked while identities are linked and otherwise returns 204', async () => {
  const ctx = setup()
  const admin = headersFor(ctx.sessions, 1)
  const id = await createProvider(ctx, admin)

  ctx.store.linkIdentity({
    userId: 2,
    providerId: id,
    subject: 'subject-1',
    email: null,
    displayName: null,
    nowIso: new Date(NOW).toISOString(),
  })
  const inUse = await ctx.app.inject({
    method: 'DELETE',
    url: `/api/admin/identity-providers/${id}`,
    headers: admin,
  })
  expect(inUse.statusCode).toBe(409)
  expect(inUse.json()).toEqual({ error: 'identity_provider_in_use' })

  ctx.db.prepare('delete from user_identities where provider_id = ?').run(id)
  const deleted = await ctx.app.inject({
    method: 'DELETE',
    url: `/api/admin/identity-providers/${id}`,
    headers: admin,
  })
  expect(deleted.statusCode).toBe(204)
  expect(ctx.store.get(id)).toBeUndefined()
  expect(auditRows(ctx, 'identity_provider.delete')).toHaveLength(1)

  const missing = await ctx.app.inject({
    method: 'DELETE',
    url: `/api/admin/identity-providers/${id}`,
    headers: admin,
  })
  expect(missing.statusCode).toBe(404)
})

test('writes fail closed with 503 when the secrets master key is missing', async () => {
  const ctx = setup()
  const admin = headersFor(ctx.sessions, 1)
  const id = await createProvider(ctx, admin)

  const now = () => new Date(NOW)
  const app = buildApp({
    db: ctx.db,
    sessions: ctx.sessions,
    now,
    audit: new AuditLog(ctx.db, now),
    identityProviders: new IdentityProviderStore(ctx.db, null, now),
    oidcClient: new OidcClient({ now }),
  })

  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/identity-providers',
    headers: admin,
    payload: providerBody({ slug: 'other' }),
  })
  expect(created.statusCode).toBe(503)
  expect(created.json()).toEqual({ error: 'secrets_key_missing' })

  const rotated = await app.inject({
    method: 'POST',
    url: `/api/admin/identity-providers/${id}/rotate-secret`,
    headers: admin,
    payload: { clientSecret: NEW_SECRET },
  })
  expect(rotated.statusCode).toBe(503)
  expect(rotated.json()).toEqual({ error: 'secrets_key_missing' })

  // 读取列表不需要密钥。
  const list = await app.inject({
    method: 'GET',
    url: '/api/admin/identity-providers',
    headers: admin,
  })
  expect(list.statusCode).toBe(200)
  expect(list.json().providers).toHaveLength(1)
})
