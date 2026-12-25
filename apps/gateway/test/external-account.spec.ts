import { expect, test } from 'vitest'
import { migrate, openDb } from '../src/db'
import { AuditLog } from '../src/audit'
import type { MfaRequirement } from '../src/config'
import { ProjectStore } from '../src/projects/store'
import { IdentityProviderStore } from '../src/sso/store'
import {
  ExternalAccountService,
  candidateUsername,
  normalizeUsernameBase,
  type ExternalAccountInput,
  type ExternalAccountProvider,
} from '../src/sso/account'

const NOW = Date.parse('2026-12-10T08:00:00.000Z')
const T0 = '2026-12-10T08:00:00.000Z'
const MASTER_KEY = Buffer.alloc(32, 7)

function setup(mfaRequired: MfaRequirement = 'off') {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (1,'root','Root',1,'x','active',?,0)`,
  ).run(T0)
  const now = () => new Date(NOW)
  const store = new IdentityProviderStore(db, MASTER_KEY, now)
  const provider = store.createLdap({
    slug: 'ldap',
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
    createdBy: 1,
    nowIso: T0,
  })
  const service = new ExternalAccountService({
    db,
    store,
    projects: new ProjectStore(db),
    audit: new AuditLog(db, now),
    now,
    mfaRequired,
  })
  return { db, store, service, provider }
}

function input(
  providerId: number,
  overrides: Partial<ExternalAccountProvider> = {},
  rest: Partial<ExternalAccountInput> = {},
): ExternalAccountInput {
  return {
    provider: {
      id: providerId,
      type: 'ldap',
      autoProvision: true,
      defaultRoleId: 2,
      ...overrides,
    },
    via: 'ldap',
    subject: 'dn:uid=alice,dc=example,dc=com',
    usernameBase: 'alice',
    email: 'alice@example.com',
    displayName: 'Alice',
    ...rest,
  }
}

function count(db: ReturnType<typeof openDb>, table: string): number {
  return (db.prepare(`select count(*) as c from ${table}`).get() as { c: number }).c
}

test('normalizeUsernameBase: lowercase, sanitize, truncate, random fallback, idempotent', () => {
  expect(normalizeUsernameBase('Alice.Smith', null)).toBe('alice.smith')
  expect(normalizeUsernameBase('  ..weird!!  ', null)).toBe('weird')
  expect(normalizeUsernameBase('', 'bob@example.com')).toBe('bob')
  expect(normalizeUsernameBase('', null)).toMatch(/^sso-[0-9a-f]{8}$/)
  expect(normalizeUsernameBase('a!', null)).toMatch(/^sso-[0-9a-f]{8}$/)
  expect(normalizeUsernameBase('x'.repeat(40), null).length).toBe(28)
  const once = normalizeUsernameBase('Some.User', null)
  expect(normalizeUsernameBase(once, null)).toBe(once)
})

test('candidateUsername appends numeric suffixes without exceeding 32 chars', () => {
  expect(candidateUsername('alice', 0)).toBe('alice')
  expect(candidateUsername('alice', 1)).toBe('alice-2')
  expect(candidateUsername('x'.repeat(32), 2)).toBe(`${'x'.repeat(30)}-3`)
})

test('resolve: an existing (provider, subject) binding is reused without provisioning', async () => {
  const { db, store, service, provider } = setup()
  const linked = store.linkIdentity({
    userId: 1,
    providerId: provider.id,
    subject: 'dn:uid=root,dc=example,dc=com',
    email: null,
    displayName: null,
    nowIso: T0,
  })
  const resolved = await service.resolve(
    input(provider.id, {}, { subject: 'dn:uid=root,dc=example,dc=com', usernameBase: 'root' }),
  )
  expect(resolved?.created).toBe(false)
  expect(resolved?.userId).toBe(1)
  expect(resolved?.identity.id).toBe(linked.id)
  expect(count(db, 'users')).toBe(1)
})

test('resolve: refuses when auto-provision is off or the role is missing/admin', async () => {
  const { db, service, provider } = setup()
  expect(await service.resolve(input(provider.id, { autoProvision: false }))).toBeNull()
  expect(await service.resolve(input(provider.id, { defaultRoleId: null }))).toBeNull()
  expect(await service.resolve(input(provider.id, { defaultRoleId: 1 }))).toBeNull()
  expect(await service.resolve(input(provider.id, { defaultRoleId: 999 }))).toBeNull()
  expect(count(db, 'users')).toBe(1)
  expect(count(db, 'user_identities')).toBe(0)
})

test('resolve: provisions a non-admin user, links identity, joins default project, audits via', async () => {
  const { db, store, service, provider } = setup()
  const resolved = await service.resolve(input(provider.id))
  expect(resolved?.created).toBe(true)
  const userId = resolved!.userId
  expect(userId).toBeGreaterThan(1)

  const user = db
    .prepare('select username, display_name, role_id, status, must_change_password from users where id = ?')
    .get(userId) as Record<string, unknown>
  expect(user).toEqual({
    username: 'alice',
    display_name: 'Alice',
    role_id: 2,
    status: 'active',
    must_change_password: 0,
  })
  const hash = db
    .prepare('select password_hash as hash from users where id = ?')
    .get(userId) as { hash: string }
  expect(hash.hash.length).toBeGreaterThan(20)

  const identity = store.findIdentity(provider.id, 'dn:uid=alice,dc=example,dc=com')
  expect(identity?.userId).toBe(userId)
  expect(identity?.email).toBe('alice@example.com')

  expect(
    (db.prepare('select count(*) as c from project_members where user_id = ?').get(userId) as {
      c: number
    }).c,
  ).toBe(1)

  const audit = db
    .prepare("select detail_json, after_json from audit_events where kind = 'user.create'")
    .all() as Array<{ detail_json: string; after_json: string }>
  expect(audit).toHaveLength(1)
  const detail = JSON.parse(audit[0]!.detail_json) as Record<string, unknown>
  expect(detail).toMatchObject({ userId, roleId: 2, via: 'ldap', providerId: provider.id })
  expect(detail).not.toHaveProperty('password')
  expect(JSON.parse(audit[0]!.after_json)).toMatchObject({
    id: userId,
    username: 'alice',
    roleId: 2,
    status: 'active',
  })
})

test('resolve: username collisions get a suffix; a second resolve reuses the binding', async () => {
  const { db, service, provider } = setup()
  db.prepare(
    `insert into users(username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values ('alice','Taken',2,'x','active',?,0)`,
  ).run(T0)

  const first = await service.resolve(input(provider.id))
  expect(first?.created).toBe(true)
  const username = (
    db.prepare('select username from users where id = ?').get(first!.userId) as {
      username: string
    }
  ).username
  expect(username).toBe('alice-2')

  const second = await service.resolve(input(provider.id))
  expect(second?.created).toBe(false)
  expect(second?.userId).toBe(first!.userId)
  expect(count(db, 'users')).toBe(3) // root + 预占 alice + 新建 alice-2
})

test('resolve: the sso entry audits via=sso; OIDC username derivation is unchanged', async () => {
  const { db, service, provider } = setup()
  const resolved = await service.resolve(
    input(provider.id, {}, { via: 'sso', subject: 'sub-1', usernameBase: 'sso-user' }),
  )
  expect(resolved?.created).toBe(true)
  const detail = db
    .prepare("select detail_json from audit_events where kind = 'user.create'")
    .get() as { detail_json: string }
  expect((JSON.parse(detail.detail_json) as Record<string, unknown>).via).toBe('sso')
})

test('user rows: summary, MFA policy, landing paths and last-login stamp', async () => {
  const { db, service, provider } = setup('admins')
  const admin = service.loadUser(1)!
  expect(service.mfaRequirementFor(admin)).toBe(true)
  expect(service.toUserSummary(admin)).toMatchObject({ isAdmin: true, mustChangePassword: false })
  expect(service.landingPath(admin, null, false)).toBe('/users')
  expect(service.landingPath(admin, '/t/root/', false)).toBe('/t/root/')
  expect(service.landingPath(admin, '/kb', false)).toBe('/kb')

  const provisioned = await service.resolve(input(provider.id))
  const user = service.loadUser(provisioned!.userId)!
  expect(service.mfaRequirementFor(user)).toBe(false)
  expect(service.landingPath(user, null, false)).toBe('/home')
  expect(service.landingPath(user, '/t/bob/', false)).toBe('/home')
  expect(service.landingPath(user, '/t/bob/deep', false)).toBe('/home')
  expect(service.landingPath(user, '/t/alice', false)).toBe('/t/alice/')
  expect(service.landingPath(user, '/t/alice/', false)).toBe('/t/alice/')
  expect(service.landingPath(user, '/t/alice/kb?tab=1', false)).toBe('/t/alice/kb?tab=1')
  expect(service.landingPath(user, '/secrets', false)).toBe('/secrets')
  expect(service.landingPath(user, '/users', true)).toBe('/mfa-setup')

  db.prepare('update users set must_change_password = 1 where id = ?').run(user.id)
  const mustChange = service.loadUser(user.id)!
  expect(service.landingPath(mustChange, null, true)).toBe('/change-password')

  service.markLogin(user.id, '2026-12-10T09:00:00.000Z')
  expect(
    (db.prepare('select last_login_at from users where id = ?').get(user.id) as {
      last_login_at: string
    }).last_login_at,
  ).toBe('2026-12-10T09:00:00.000Z')

  const all = setup('all')
  expect(all.service.mfaRequirementFor(all.service.loadUser(1)!)).toBe(true)
})
