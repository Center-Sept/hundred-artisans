import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'
import { migrate, openDb } from '../src/db'

/**
 * 014 是对 identity_providers 的破坏性重建：013 的 type CHECK 只允许 oidc，
 * 且事务内无法关闭/延迟外键（FK ON 时 DROP 父表会 CASCADE 清空子表）。
 * 这组测试用一个真实的 013 旧库升级到 015，逐字段确认无损，并验证
 * 新 CHECK、sqlite_sequence 与失败回滚。
 */

const REAL_MIGRATIONS = fileURLToPath(new URL('../src/migrations', import.meta.url))
const T0 = '2026-12-10T08:00:00.000Z'
const T1 = '2026-12-10T09:00:00.000Z'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-ldap-migrate-'))
  dirs.push(dir)
  return dir
}

/** 把真实迁移中文件名早于 014 的复制到临时目录，得到一个 013 旧库。 */
function migrationsUpTo013(): string {
  const dir = join(tempDir(), 'migrations')
  mkdirSync(dir)
  for (const name of readdirSync(REAL_MIGRATIONS).sort()) {
    if (name < '014') copyFileSync(join(REAL_MIGRATIONS, name), join(dir, name))
  }
  return dir
}

function addRealMigrations(dir: string, names: string[]): void {
  for (const name of names) {
    copyFileSync(join(REAL_MIGRATIONS, name), join(dir, name))
  }
}

function seedOldData(db: ReturnType<typeof openDb>): void {
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (1,'root','Root',1,'x','active',?,0)`,
  ).run(T0)
  db.prepare(`
    insert into identity_providers
      (id, slug, name, type, issuer, client_id,
       client_secret_nonce, client_secret_ciphertext, client_secret_tag,
       token_auth_method, scopes, auto_provision, default_role_id, enabled,
       created_by, created_at, updated_at)
    values
      (7, 'corp', '企业 SSO', 'oidc', 'https://idp.example.com', 'hundred-artisans',
       x'0102', x'0304', x'0506', 'client_secret_basic', 'openid email', 1, 2, 1,
       1, ?, ?)
  `).run(T0, T1)
  db.prepare(`
    insert into user_identities
      (id, user_id, provider_id, subject, email, display_name, created_at, last_login_at)
    values (3, 1, 7, 'sub-1', 'alice@example.com', 'Alice', ?, ?)
  `).run(T0, T1)
  db.prepare(`
    insert into sso_login_states
      (state, provider_id, code_verifier, nonce, redirect_path, created_at, expires_at, consumed_at)
    values ('state-1', 7, 'verifier', 'nonce', '/t/root/', ?, '2026-12-10T08:10:00.000Z', null)
  `).run(T0)
}

function tableNames(db: ReturnType<typeof openDb>): string[] {
  return (
    db.prepare("select name from sqlite_master where type = 'table'").all() as {
      name: string
    }[]
  ).map((row) => row.name)
}

function indexNames(db: ReturnType<typeof openDb>): string[] {
  return (
    db.prepare("select name from sqlite_master where type = 'index'").all() as {
      name: string
    }[]
  ).map((row) => row.name)
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('013 → 015: providers, identities, states survive the rebuild field by field', () => {
  const dir = migrationsUpTo013()
  const db = openDb(join(tempDir(), 'gateway.db'))
  expect(migrate(db, { migrationsDir: dir }).applied.at(-1)).toBe('013-identity-providers.sql')
  seedOldData(db)

  addRealMigrations(dir, ['014-identity-providers-ldap.sql', '015-mfa-challenge-context.sql'])
  const result = migrate(db, { migrationsDir: dir })
  expect(result.applied).toEqual([
    '014-identity-providers-ldap.sql',
    '015-mfa-challenge-context.sql',
  ])
  expect(result.backupPath).toContain('-from-013-to-015.db')

  const provider = db
    .prepare('select * from identity_providers where id = 7')
    .get() as Record<string, unknown>
  expect(provider.slug).toBe('corp')
  expect(provider.type).toBe('oidc')
  expect(provider.issuer).toBe('https://idp.example.com')
  expect(provider.client_id).toBe('hundred-artisans')
  expect(Buffer.from(provider.client_secret_nonce as Buffer).toString('hex')).toBe('0102')
  expect(Buffer.from(provider.client_secret_ciphertext as Buffer).toString('hex')).toBe('0304')
  expect(Buffer.from(provider.client_secret_tag as Buffer).toString('hex')).toBe('0506')
  expect(provider.token_auth_method).toBe('client_secret_basic')
  expect(provider.scopes).toBe('openid email')
  expect(provider.auto_provision).toBe(1)
  expect(provider.default_role_id).toBe(2)
  expect(provider.ldap_url).toBeNull()

  const identity = db
    .prepare('select * from user_identities where id = 3')
    .get() as Record<string, unknown>
  expect(identity.user_id).toBe(1)
  expect(identity.provider_id).toBe(7)
  expect(identity.subject).toBe('sub-1')
  expect(identity.email).toBe('alice@example.com')
  expect(identity.last_login_at).toBe(T1)

  const state = db
    .prepare("select * from sso_login_states where state = 'state-1'")
    .get() as Record<string, unknown>
  expect(state.provider_id).toBe(7)
  expect(state.code_verifier).toBe('verifier')
  expect(state.nonce).toBe('nonce')
  expect(state.redirect_path).toBe('/t/root/')
  expect(state.consumed_at).toBeNull()

  // 暂存表与旧索引都不应残留；新索引齐全。
  const tables = tableNames(db)
  expect(tables.filter((name) => name.startsWith('_014_'))).toEqual([])
  const indexes = indexNames(db)
  expect(indexes).toContain('identity_providers_enabled_idx')
  expect(indexes).toContain('user_identities_user_idx')
  expect(indexes).toContain('sso_login_states_expiry_idx')
  // 子表唯一约束仍由自动索引保证。
  expect(indexes.some((name) => name.startsWith('sqlite_autoindex_user_identities'))).toBe(true)

  expect(db.prepare('pragma foreign_key_check').all()).toEqual([])
  expect(db.prepare('pragma quick_check').all()).toEqual([{ quick_check: 'ok' }])
  db.close()
})

test('014: autoincrement continues after max(id), and type CHECKs reject mixed rows', () => {
  const dir = migrationsUpTo013()
  const db = openDb(join(tempDir(), 'gateway.db'))
  migrate(db, { migrationsDir: dir })
  seedOldData(db)
  addRealMigrations(dir, ['014-identity-providers-ldap.sql', '015-mfa-challenge-context.sql'])
  migrate(db, { migrationsDir: dir })

  // 显式 id=7 插入后，新自增必须从 8 开始（不会复用被绑定过的 7）。
  const info = db
    .prepare(`
      insert into identity_providers
        (slug, name, type, issuer, client_id,
         client_secret_nonce, client_secret_ciphertext, client_secret_tag,
         created_at, updated_at)
      values ('new', 'New', 'oidc', 'https://new.example.com', 'c',
              x'01', x'02', x'03', ?, ?)
    `)
    .run(T0, T0)
  expect(Number(info.lastInsertRowid)).toBeGreaterThan(7)

  // 合法匿名 LDAP。
  db.prepare(`
    insert into identity_providers
      (slug, name, type, ldap_url, ldap_base_dn, ldap_user_filter, ldap_attr_username,
       created_at, updated_at)
    values ('ldap-anon', '匿名目录', 'ldap', 'ldaps://dc.example.com', 'dc=example,dc=com',
            '(uid={username})', 'uid', ?, ?)
  `).run(T0, T0)

  // 匿名 LDAP 却带绑定密文：CHECK 拒绝。
  expect(() =>
    db
      .prepare(`
        insert into identity_providers
          (slug, name, type, ldap_url, ldap_base_dn, ldap_user_filter, ldap_attr_username,
           ldap_bind_secret_nonce, ldap_bind_secret_ciphertext, ldap_bind_secret_tag,
           created_at, updated_at)
        values ('ldap-bad-anon', '坏', 'ldap', 'ldaps://dc.example.com', 'dc=example,dc=com',
                '(uid={username})', 'uid', x'01', x'02', x'03', ?, ?)
      `)
      .run(T0, T0),
  ).toThrow(/CHECK constraint failed/)

  // 绑定 DN 必须与三段密文同生同灭。
  expect(() =>
    db
      .prepare(`
        insert into identity_providers
          (slug, name, type, ldap_url, ldap_base_dn, ldap_bind_dn, ldap_user_filter,
           ldap_attr_username, created_at, updated_at)
        values ('ldap-bad-bound', '坏', 'ldap', 'ldaps://dc.example.com', 'dc=example,dc=com',
                'cn=svc,dc=example,dc=com', '(uid={username})', 'uid', ?, ?)
      `)
      .run(T0, T0),
  ).toThrow(/CHECK constraint failed/)

  // LDAP 行混入 OIDC issuer：拒绝。
  expect(() =>
    db
      .prepare(`
        insert into identity_providers
          (slug, name, type, issuer, ldap_url, ldap_base_dn, ldap_user_filter,
           ldap_attr_username, created_at, updated_at)
        values ('ldap-bad-issuer', '坏', 'ldap', 'https://idp.example.com',
                'ldaps://dc.example.com', 'dc=example,dc=com', '(uid={username})', 'uid', ?, ?)
      `)
      .run(T0, T0),
  ).toThrow(/CHECK constraint failed/)

  // OIDC 行补 ldap_url：拒绝；OIDC client secret 置空：拒绝。
  expect(() =>
    db.prepare("update identity_providers set ldap_url = 'ldaps://x' where slug = 'corp'").run(),
  ).toThrow(/CHECK constraint failed/)
  expect(() =>
    db.prepare('update identity_providers set client_secret_nonce = null where slug = ?').run('new'),
  ).toThrow(/CHECK constraint failed/)

  // LDAP 缺 base_dn：拒绝。
  expect(() =>
    db
      .prepare(`
        insert into identity_providers
          (slug, name, type, ldap_url, ldap_user_filter, ldap_attr_username,
           created_at, updated_at)
        values ('ldap-no-base', '坏', 'ldap', 'ldaps://dc.example.com', '(uid={username})', 'uid', ?, ?)
      `)
      .run(T0, T0),
  ).toThrow(/CHECK constraint failed/)
  db.close()
})

test('015: existing challenges default to password; only password|ldap are accepted', () => {
  const dir = migrationsUpTo013()
  const db = openDb(join(tempDir(), 'gateway.db'))
  migrate(db, { migrationsDir: dir })
  seedOldData(db)
  addRealMigrations(dir, ['014-identity-providers-ldap.sql', '015-mfa-challenge-context.sql'])
  migrate(db, { migrationsDir: dir })

  db.prepare(`
    insert into mfa_challenges (id, user_id, ip, created_at, expires_at, attempts)
    values ('ch-default', 1, '127.0.0.1', ?, '2026-12-10T08:05:00.000Z', 0)
  `).run(T0)
  const row = db
    .prepare("select method, provider_id from mfa_challenges where id = 'ch-default'")
    .get() as { method: string; provider_id: number | null }
  expect(row).toEqual({ method: 'password', provider_id: null })

  db.prepare(`
    insert into mfa_challenges
      (id, user_id, ip, created_at, expires_at, attempts, method, provider_id)
    values ('ch-ldap', 1, '127.0.0.1', ?, '2026-12-10T08:05:00.000Z', 0, 'ldap', 7)
  `).run(T0)

  expect(() =>
    db
      .prepare(`
        insert into mfa_challenges
          (id, user_id, ip, created_at, expires_at, attempts, method)
        values ('ch-bad', 1, '127.0.0.1', ?, '2026-12-10T08:05:00.000Z', 0, 'saml')
      `)
      .run(T0),
  ).toThrow(/CHECK constraint failed/)
  db.close()
})

test('a failing 014 rolls the whole rebuild back; 013 data stays intact', () => {
  const dir = migrationsUpTo013()
  const db = openDb(join(tempDir(), 'gateway.db'))
  migrate(db, { migrationsDir: dir })
  seedOldData(db)

  const broken = '014-identity-providers-ldap.sql'
  // 在真实 014 末尾追加语法错误：整份文件在同一个事务里，必须全部撤销。
  const sql = `${readFileSync(join(REAL_MIGRATIONS, broken), 'utf8')}\ncreate table broken (id integer;\n`
  writeFileSync(join(dir, broken), sql)

  expect(() => migrate(db, { migrationsDir: dir })).toThrow()
  expect(
    (db.prepare('select version from schema_migrations order by version').all() as {
      version: string
    }[]).map((row) => row.version).at(-1),
  ).toBe('013-identity-providers.sql')
  expect(
    (db.prepare('select count(*) as c from identity_providers').get() as { c: number }).c,
  ).toBe(1)
  expect(
    (db.prepare('select count(*) as c from user_identities').get() as { c: number }).c,
  ).toBe(1)
  expect(
    (db.prepare('select count(*) as c from sso_login_states').get() as { c: number }).c,
  ).toBe(1)
  expect(tableNames(db).filter((name) => name.startsWith('_014_'))).toEqual([])
  db.close()
})
