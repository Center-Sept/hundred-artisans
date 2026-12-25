import { createHash } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import { openDb, migrate } from '../src/db'
import { ApiKeyStore } from '../src/openapi/store'

const NOW = new Date('2026-06-01T00:00:00.000Z')
const LATER = new Date('2026-06-02T00:00:00.000Z')

type Db = ReturnType<typeof openDb>

function setup(): { db: Db; store: ApiKeyStore } {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  const insertUser = db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (?, ?, ?, ?, 'x', ?, '2026-01-01T00:00:00.000Z', 0)`,
  )
  insertUser.run(1, 'root', 'Root', 1, 'active')
  insertUser.run(2, 'alice', 'Alice', 2, 'active')
  insertUser.run(3, 'bob', 'Bob', 2, 'disabled')
  return { db, store: new ApiKeyStore(db) }
}

function createKey(
  store: ApiKeyStore,
  overrides: Partial<{ name: string; scopes: Parameters<ApiKeyStore['create']>[0]['scopes']; createdBy: number; expiresAt: string | null }> = {},
): { keyId: number; token: string } {
  const created = store.create({
    name: overrides.name ?? 'CI',
    scopes: overrides.scopes ?? ['project:read'],
    createdBy: overrides.createdBy ?? 2,
    expiresAt: overrides.expiresAt ?? null,
    now: NOW,
  })
  return { keyId: created.key.id, token: created.secret }
}

describe('ApiKeyStore', () => {
  test('creates a one-time token and stores only the sha256 digest', () => {
    const { db, store } = setup()
    const created = store.create({
      name: 'CI',
      scopes: ['project:read', 'audit:read'],
      createdBy: 2,
      expiresAt: null,
      now: NOW,
    })

    expect(created.secret).toMatch(/^ha\.[A-Za-z0-9_-]{12}\.[A-Za-z0-9_-]{43}$/)
    expect(created.key.prefix).toBe(created.secret.split('.')[1])
    expect(created.key.scopes).toEqual(['project:read', 'audit:read'])
    expect(created.key.createdByUsername).toBe('alice')

    const row = db
      .prepare('select secret_hash, prefix from api_keys where id = ?')
      .get(created.key.id) as { secret_hash: string; prefix: string }
    const secret = created.secret.split('.')[2]!
    expect(row.secret_hash).toBe(createHash('sha256').update(secret).digest('hex'))
    expect(row.secret_hash).not.toContain(secret)

    const listed = store.list()
    expect(listed).toHaveLength(1)
    expect(JSON.stringify(listed)).not.toContain(secret)
  })

  test('authenticates a valid token and records last use', () => {
    const { store } = setup()
    const { token } = createKey(store)
    const principal = store.authenticate(token, NOW)
    expect(principal).not.toBeNull()
    expect(principal!.userId).toBe(2)
    expect(principal!.username).toBe('alice')
    expect(principal!.scopes).toEqual(['project:read'])
    expect(store.list()[0]!.lastUsedAt).toBe(NOW.toISOString())
  })

  test('rejects wrong secret, wrong prefix and malformed tokens', () => {
    const { store } = setup()
    const { token } = createKey(store)
    const [version, prefix] = token.split('.')

    expect(store.authenticate(`${version}.${prefix}.${'a'.repeat(43)}`, NOW)).toBeNull()
    expect(store.authenticate(`ha.${'b'.repeat(12)}.${token.split('.')[2]}`, NOW)).toBeNull()
    expect(store.authenticate('ha', NOW)).toBeNull()
    expect(store.authenticate(`v2.${prefix}.${token.split('.')[2]}`, NOW)).toBeNull()
  })

  test('rejects revoked, expired and disabled-owner keys', () => {
    const { store } = setup()
    const revoked = createKey(store)
    store.revoke(revoked.keyId, 1, NOW)
    expect(store.authenticate(revoked.token, NOW)).toBeNull()

    const expired = createKey(store, { name: 'old', expiresAt: NOW.toISOString() })
    expect(store.authenticate(expired.token, NOW)).toBeNull()

    const disabledOwner = createKey(store, { name: 'disabled', createdBy: 3 })
    expect(store.authenticate(disabledOwner.token, NOW)).toBeNull()
  })

  test('revocation is idempotent and keeps the row', () => {
    const { db, store } = setup()
    const { keyId } = createKey(store)
    const first = store.revoke(keyId, 1, NOW)
    expect(first!.revokedAt).toBe(NOW.toISOString())
    const second = store.revoke(keyId, 1, LATER)
    expect(second!.revokedAt).toBe(NOW.toISOString())
    expect(store.revoke(999, 1, NOW)).toBeNull()
    const count = db.prepare('select count(*) as n from api_keys').get() as { n: number }
    expect(count.n).toBe(1)
  })

  test('throttles last_used_at writes to once per minute', () => {
    const { store } = setup()
    const { keyId, token } = createKey(store)
    store.authenticate(token, NOW)
    const at = new Date(NOW.getTime() + 30_000)
    store.authenticate(token, at)
    expect(store.getById(keyId)!.lastUsedAt).toBe(NOW.toISOString())
    const later = new Date(NOW.getTime() + 90_000)
    store.authenticate(token, later)
    expect(store.getById(keyId)!.lastUsedAt).toBe(later.toISOString())
  })
})
