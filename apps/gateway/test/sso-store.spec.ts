import { expect, test } from 'vitest'
import { migrate, openDb } from '../src/db'
import { SecretsKeyMissingError } from '../src/secrets/store'
import {
  IdentityProviderSlugTakenError,
  IdentityProviderStore,
  LdapBindSecretRequiredError,
  normalizeScopes,
  SSO_LOGIN_STATE_TTL_MS,
  type IdentityProviderInput,
  type LdapProviderInput,
} from '../src/sso/store'

const T0 = '2026-12-10T08:00:00.000Z'
const T1 = '2026-12-10T09:00:00.000Z'
const MASTER_KEY = Buffer.alloc(32, 7)

function setup(masterKey: Buffer | null = MASTER_KEY) {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (1,'root','Root',1,'x','active',?,0)`,
  ).run(T0)
  const store = new IdentityProviderStore(db, masterKey)
  return { db, store }
}

function providerInput(overrides: Partial<IdentityProviderInput> = {}): IdentityProviderInput {
  return {
    slug: 'corp',
    name: '企业 SSO',
    issuer: 'https://idp.example.com',
    clientId: 'hundred-artisans',
    // 测试用假值，不是任何真实凭据。
    clientSecret: 'not-a-real-secret',
    defaultRoleId: 2,
    autoProvision: true,
    createdBy: 1,
    nowIso: T0,
    ...overrides,
  }
}

test('create/list/get: secret decrypts, summary never carries it, slug is unique', () => {
  const { store } = setup()
  const created = store.create(providerInput())
  if (created.type !== 'oidc') throw new Error('expected oidc provider')

  expect(created.slug).toBe('corp')
  expect(created.issuer).toBe('https://idp.example.com')
  expect(created.tokenAuthMethod).toBe('client_secret_post')
  expect(created.scopes).toEqual(['openid', 'profile', 'email'])
  expect(created.autoProvision).toBe(true)
  expect(created.defaultRoleId).toBe(2)
  expect(created.defaultRoleName).toBe('开发')
  expect(created.enabled).toBe(true)
  expect(JSON.stringify(created)).not.toContain('not-a-real-secret')

  expect(store.list().map((p) => p.id)).toEqual([created.id])
  expect(store.getBySlug('corp')?.id).toBe(created.id)
  expect(store.secret(created.id)).toBe('not-a-real-secret')

  expect(() => store.create(providerInput())).toThrow(IdentityProviderSlugTakenError)
})

test('scopes: openid is forced, duplicates removed, order preserved', () => {
  const { store } = setup()
  const created = store.create(providerInput({ scopes: ['email', 'email', 'groups'] }))
  if (created.type !== 'oidc') throw new Error('expected oidc provider')
  expect(created.scopes).toEqual(['openid', 'email', 'groups'])
  expect(normalizeScopes([])).toEqual(['openid'])
  expect(normalizeScopes(['openid', 'email'])).toEqual(['openid', 'email'])
})

test('AAD binds the secret to its provider id: moving ciphertext across rows fails', () => {
  const { db, store } = setup()
  const a = store.create(providerInput({ slug: 'a', clientSecret: 'secret-a' }))
  const b = store.create(providerInput({ slug: 'b', clientSecret: 'secret-b' }))
  const bSecret = db
    .prepare(
      `select client_secret_nonce as nonce, client_secret_ciphertext as ciphertext,
              client_secret_tag as tag
       from identity_providers where id = ?`,
    )
    .get(b.id) as { nonce: Buffer; ciphertext: Buffer; tag: Buffer }
  db.prepare(
    `update identity_providers
     set client_secret_nonce = ?, client_secret_ciphertext = ?, client_secret_tag = ?
     where id = ?`,
  ).run(bSecret.nonce, bSecret.ciphertext, bSecret.tag, a.id)

  expect(() => store.secret(a.id)).toThrow()
  expect(store.secret(b.id)).toBe('secret-b')
})

test('a different master key cannot decrypt existing secrets (fail closed)', () => {
  const { db, store } = setup()
  const created = store.create(providerInput())
  const other = new IdentityProviderStore(db, Buffer.alloc(32, 9))
  expect(() => other.secret(created.id)).toThrow()
})

test('rotateSecret replaces the ciphertext', () => {
  const { db, store } = setup()
  const created = store.create(providerInput())
  const before = db
    .prepare('select client_secret_ciphertext as c from identity_providers where id = ?')
    .get(created.id) as { c: Buffer }
  const rotated = store.rotateSecret(created.id, 'rotated-secret', T1)
  expect(rotated?.updatedAt).toBe(T1)
  expect(store.secret(created.id)).toBe('rotated-secret')
  const after = db
    .prepare('select client_secret_ciphertext as c from identity_providers where id = ?')
    .get(created.id) as { c: Buffer }
  expect(after.c.equals(before.c)).toBe(false)
})

test('update: partial patches keep other fields; defaultRoleId can be cleared', () => {
  const { store } = setup()
  const created = store.create(providerInput())
  if (created.type !== 'oidc') throw new Error('expected oidc provider')
  const updated = store.update(
    created.id,
    { name: '新名字', enabled: false, defaultRoleId: null },
    T1,
  )
  expect(updated?.name).toBe('新名字')
  expect(updated?.enabled).toBe(false)
  expect(updated?.defaultRoleId).toBeNull()
  expect(updated?.defaultRoleName).toBeNull()
  if (updated?.type !== 'oidc') throw new Error('expected oidc provider')
  expect(updated.issuer).toBe(created.issuer)
  expect(updated?.updatedAt).toBe(T1)
  expect(store.listEnabled()).toEqual([])
})

test('delete: not_found, in_use with linked identity, deleted otherwise', () => {
  const { db, store } = setup()
  expect(store.delete(999)).toBe('not_found')

  const created = store.create(providerInput())
  store.linkIdentity({
    userId: 1,
    providerId: created.id,
    subject: 'sub-1',
    email: 'a@example.com',
    displayName: 'Alice',
    nowIso: T0,
  })
  expect(store.identityCount(created.id)).toBe(1)
  expect(store.delete(created.id)).toBe('in_use')

  const empty = store.create(providerInput({ slug: 'empty' }))
  store.createLoginState({
    state: 'state-1',
    providerId: empty.id,
    codeVerifier: 'verifier',
    nonce: 'nonce',
    redirectPath: null,
    nowIso: T0,
    expiresAt: '2026-12-10T08:10:00.000Z',
  })
  expect(store.delete(empty.id)).toBe('deleted')
  expect(store.get(empty.id)).toBeUndefined()
  expect(
    (db.prepare('select count(*) as c from sso_login_states').get() as { c: number }).c,
  ).toBe(0)
})

test('identities: find, link, touch; (provider, subject) and (user, provider) stay unique', () => {
  const { db, store } = setup()
  const created = store.create(providerInput())
  const linked = store.linkIdentity({
    userId: 1,
    providerId: created.id,
    subject: 'sub-1',
    email: 'old@example.com',
    displayName: 'Old',
    nowIso: T0,
  })
  expect(store.findIdentity(created.id, 'sub-1')?.id).toBe(linked.id)

  store.touchIdentity(linked.id, { email: 'new@example.com', displayName: null, nowIso: T1 })
  const touched = store.findIdentity(created.id, 'sub-1')!
  expect(touched.email).toBe('new@example.com')
  expect(touched.displayName).toBe('Old')
  expect(touched.lastLoginAt).toBe(T1)

  expect(() =>
    store.linkIdentity({
      userId: 1,
      providerId: created.id,
      subject: 'sub-2',
      email: null,
      displayName: null,
      nowIso: T0,
    }),
  ).toThrow()

  db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (2,'alice','Alice',2,'x','active',?,0)`,
  ).run(T0)
  expect(() =>
    store.linkIdentity({
      userId: 2,
      providerId: created.id,
      subject: 'sub-1',
      email: null,
      displayName: null,
      nowIso: T0,
    }),
  ).toThrow()
})

test('login state is single-use, expires, and is cleaned opportunistically', () => {
  const { db, store } = setup()
  const created = store.create(providerInput())
  const expiresAt = new Date(Date.parse(T0) + SSO_LOGIN_STATE_TTL_MS).toISOString()
  store.createLoginState({
    state: 'state-live',
    providerId: created.id,
    codeVerifier: 'verifier-1',
    nonce: 'nonce-1',
    redirectPath: '/t/root/',
    nowIso: T0,
    expiresAt,
  })

  const consumed = store.consumeLoginState('state-live', T0)
  expect(consumed?.providerId).toBe(created.id)
  expect(consumed?.codeVerifier).toBe('verifier-1')
  expect(consumed?.nonce).toBe('nonce-1')
  expect(consumed?.redirectPath).toBe('/t/root/')
  // 第二次消费与并发回调同语义：已经被 consumed_at 挡住。
  expect(store.consumeLoginState('state-live', T0)).toBeUndefined()

  store.createLoginState({
    state: 'state-expired',
    providerId: created.id,
    codeVerifier: 'verifier-2',
    nonce: 'nonce-2',
    redirectPath: null,
    nowIso: T0,
    expiresAt: '2026-12-10T08:01:00.000Z',
  })
  expect(store.consumeLoginState('state-expired', T1)).toBeUndefined()

  // state-live 虽已消费，但 T1 已过它的 10 分钟 TTL；两行都该被清掉。
  expect(store.deleteExpiredLoginStates(T1)).toBe(2)
  expect(
    (db.prepare('select count(*) as c from sso_login_states').get() as { c: number }).c,
  ).toBe(0)
})

test('without a master key: metadata reads work, secret writes fail closed', () => {
  const { store } = setup(null)
  expect(store.available).toBe(false)
  expect(store.list()).toEqual([])
  expect(() => store.create(providerInput())).toThrow(SecretsKeyMissingError)
})

test('provider deletion with a key: secret(id) of a missing provider is undefined', () => {
  const { store } = setup()
  expect(store.secret(12345)).toBeUndefined()
})

// ---------- LDAP 身份源 ----------

function ldapInput(overrides: Partial<LdapProviderInput> = {}): LdapProviderInput {
  return {
    slug: 'ldap',
    name: '企业目录',
    url: 'ldaps://dc.example.com',
    baseDn: 'dc=example,dc=com',
    bindDn: 'cn=svc,dc=example,dc=com',
    bindSecret: 'bind-secret',
    userFilter: '(uid={username})',
    attrUsername: 'uid',
    attrEmail: 'mail',
    attrDisplayName: 'displayName',
    caPem: null,
    autoProvision: true,
    defaultRoleId: 2,
    createdBy: 1,
    nowIso: T0,
    ...overrides,
  }
}

test('createLdap: bind secret decrypts only through ldapConfig; summary never carries it', () => {
  const { store } = setup()
  const created = store.createLdap(ldapInput())
  if (created.type !== 'ldap') throw new Error('expected ldap provider')

  expect(created.bindDn).toBe('cn=svc,dc=example,dc=com')
  expect(created.caConfigured).toBe(false)
  expect(JSON.stringify(created)).not.toContain('bind-secret')
  expect(store.ldapConfig(created.id)?.bindSecret).toBe('bind-secret')
  // OIDC 的 secret 读取绝不碰 LDAP 行。
  expect(store.secret(created.id)).toBeUndefined()
  expect(store.canUse(created)).toBe(true)
})

test('createLdap: anonymous needs no master key; bound create fails closed without it', () => {
  const { store } = setup(null)
  const anonymous = store.createLdap(ldapInput({ bindDn: null, bindSecret: null }))
  if (anonymous.type !== 'ldap') throw new Error('expected ldap provider')
  expect(anonymous.bindDn).toBeNull()
  expect(store.ldapConfig(anonymous.id)?.bindSecret).toBeNull()
  expect(store.canUse(anonymous)).toBe(true)
  expect(store.ldapAvailable).toBe(false)
  expect(() => store.createLdap(ldapInput())).toThrow(SecretsKeyMissingError)
})

test('createLdap: a bind DN without a secret is rejected before any write', () => {
  const { db, store } = setup()
  expect(() => store.createLdap(ldapInput({ bindSecret: null }))).toThrow(
    LdapBindSecretRequiredError,
  )
  // 校验发生在插入前：不留下占位行。
  expect(
    (db.prepare('select count(*) as c from identity_providers').get() as { c: number }).c,
  ).toBe(0)
})

test('rotateLdapBindSecret: replaces ciphertext; anonymous providers are rejected', () => {
  const { store } = setup()
  const created = store.createLdap(ldapInput())
  const rotated = store.rotateLdapBindSecret(created.id, 'next-secret', T1)
  expect(rotated?.updatedAt).toBe(T1)
  expect(store.ldapConfig(created.id)?.bindSecret).toBe('next-secret')

  const anonymous = store.createLdap(
    ldapInput({ slug: 'anon', bindDn: null, bindSecret: null }),
  )
  expect(store.rotateLdapBindSecret(anonymous.id, 'x', T1)).toBeUndefined()
})

test('update LDAP: bind DN changes require a new secret; clearing clears ciphertext', () => {
  const { store } = setup()
  const created = store.createLdap(ldapInput())

  expect(() =>
    store.update(created.id, { bindDn: 'cn=other,dc=example,dc=com' }, T1),
  ).toThrow(LdapBindSecretRequiredError)

  const changed = store.update(
    created.id,
    { bindDn: 'cn=other,dc=example,dc=com', bindSecret: 'other-secret' },
    T1,
  )
  if (changed?.type !== 'ldap') throw new Error('expected ldap provider')
  expect(changed.bindDn).toBe('cn=other,dc=example,dc=com')
  expect(store.ldapConfig(created.id)?.bindSecret).toBe('other-secret')

  const cleared = store.update(created.id, { bindDn: null }, T1)
  if (cleared?.type !== 'ldap') throw new Error('expected ldap provider')
  expect(cleared.bindDn).toBeNull()
  expect(store.ldapConfig(created.id)?.bindSecret).toBeNull()

  const withCa = store.update(created.id, { caPem: '-----BEGIN CERTIFICATE-----\nabc' }, T1)
  if (withCa?.type !== 'ldap') throw new Error('expected ldap provider')
  expect(withCa.caConfigured).toBe(true)
  const withoutCa = store.update(created.id, { caPem: null }, T1)
  if (withoutCa?.type !== 'ldap') throw new Error('expected ldap provider')
  expect(withoutCa.caConfigured).toBe(false)
})

test('LDAP and OIDC patches cannot cross provider types', () => {
  const { store } = setup()
  const oidc = store.create(providerInput())
  const ldap = store.createLdap(ldapInput({ slug: 'ldap-2' }))

  expect(() => store.update(oidc.id, { url: 'ldaps://x' }, T1)).toThrow()
  expect(() => store.update(ldap.id, { issuer: 'https://idp.example.com' }, T1)).toThrow()
})

test('findIdentityForUser: returns the binding for that provider and user only', () => {
  const { db, store } = setup()
  const ldap = store.createLdap(ldapInput())
  const linked = store.linkIdentity({
    userId: 1,
    providerId: ldap.id,
    subject: 'dn:uid=alice',
    email: 'alice@example.com',
    displayName: 'Alice',
    nowIso: T0,
  })
  expect(store.findIdentityForUser(ldap.id, 1)?.id).toBe(linked.id)

  db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (2,'bob','Bob',2,'x','active',?,0)`,
  ).run(T0)
  expect(store.findIdentityForUser(ldap.id, 2)).toBeUndefined()
})

test('domain separation: OIDC ciphertext cannot be decrypted as an LDAP bind secret', () => {
  const { db, store } = setup()
  const oidc = store.create(providerInput())
  const ldap = store.createLdap(ldapInput())
  const oidcSecret = db
    .prepare(
      `select client_secret_nonce as nonce, client_secret_ciphertext as ciphertext,
              client_secret_tag as tag
       from identity_providers where id = ?`,
    )
    .get(oidc.id) as { nonce: Buffer; ciphertext: Buffer; tag: Buffer }
  db.prepare(
    `update identity_providers
     set ldap_bind_secret_nonce = ?, ldap_bind_secret_ciphertext = ?, ldap_bind_secret_tag = ?
     where id = ?`,
  ).run(oidcSecret.nonce, oidcSecret.ciphertext, oidcSecret.tag, ldap.id)

  expect(() => store.ldapConfig(ldap.id)).toThrow()
  // OIDC 自己的密文仍然可解。
  expect(store.secret(oidc.id)).toBe('not-a-real-secret')
})
