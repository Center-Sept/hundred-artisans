import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Database } from 'better-sqlite3'
import { migrate, openDb } from '../src/db'
import { SecretsStore, SecretsKeyMissingError } from '../src/secrets/store'

function setup(): Database {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'admin','admin')").run()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at) values (7,'u','U',1,'x','2026-01-01')",
  ).run()
  return db
}

let previousKey: string | undefined

beforeEach(() => {
  previousKey = process.env.HA_SECRETS_KEY
  process.env.HA_SECRETS_KEY = randomBytes(32).toString('base64')
})

afterEach(() => {
  if (previousKey === undefined) delete process.env.HA_SECRETS_KEY
  else process.env.HA_SECRETS_KEY = previousKey
})

test('set then get returns plaintext; list exposes metadata only', () => {
  const db = setup()
  const store = new SecretsStore(db)
  store.set(7, 'oag-pat', 'oag-secret-value')

  expect(store.get(7, 'oag-pat')).toBe('oag-secret-value')
  const list = store.list(7)
  expect(list).toHaveLength(1)
  expect(list[0]?.kind).toBe('oag-pat')
  expect(typeof list[0]?.updatedAt).toBe('string')
  expect(JSON.stringify(list)).not.toContain('oag-secret-value')

  // 库里只有密文。
  const row = db.prepare('select * from user_secrets where user_id=7 and kind=?').get('oag-pat') as Record<string, unknown>
  expect(JSON.stringify(row)).not.toContain('oag-secret-value')
})

test('set overwrites the same (user, kind) instead of duplicating', () => {
  const store = new SecretsStore(setup())
  store.set(7, 'mail-authcode', 'first')
  store.set(7, 'mail-authcode', 'second')
  expect(store.get(7, 'mail-authcode')).toBe('second')
  expect(store.list(7)).toHaveLength(1)
})

test('delete removes the secret', () => {
  const store = new SecretsStore(setup())
  store.set(7, 'gitlab-pat', 'x')
  store.delete(7, 'gitlab-pat')
  expect(store.get(7, 'gitlab-pat')).toBeUndefined()
  expect(store.list(7)).toEqual([])
  // 删除不存在的项不报错。
  store.delete(7, 'gitlab-pat')
})

test('secrets are not readable across users', () => {
  const db = setup()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at) values (8,'v','V',1,'x','2026-01-01')",
  ).run()
  const store = new SecretsStore(db)
  store.set(7, 'oag-pat', 'only-seven')
  expect(store.get(8, 'oag-pat')).toBeUndefined()
})

test('missing key fails closed', () => {
  const db = setup()
  const store = new SecretsStore(db)
  store.set(7, 'oag-pat', 'x')
  const before = db.prepare("select ciphertext from user_secrets where user_id=7 and kind='oag-pat'").get()
  delete process.env.HA_SECRETS_KEY
  expect(() => store.set(7, 'oag-pat', 'y')).toThrow(SecretsKeyMissingError)
  expect(() => store.get(7, 'oag-pat')).toThrow(SecretsKeyMissingError)
  // list 只读元数据，不依赖主密钥；失败的 set 也不能改动已有密文。
  expect(store.list(7)).toHaveLength(1)
  expect(db.prepare("select ciphertext from user_secrets where user_id=7 and kind='oag-pat'").get()).toEqual(before)
})
