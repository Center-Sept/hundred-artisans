import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDb, migrate } from '../src/db'

test('migrate creates core tables and is idempotent', () => {
  const db = openDb(':memory:')
  migrate(db)
  migrate(db)
  const names = db.prepare("select name from sqlite_master where type='table'").all()
    .map((row) => (row as { name: string }).name)
  for (const t of ['roles', 'users', 'role_capabilities', 'login_sessions', 'audit_events', 'schema_migrations']) {
    expect(names).toContain(t)
  }
  expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
})

test('file databases use WAL and enforce foreign keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-gateway-'))
  try {
    const db = openDb(join(dir, 'gateway.sqlite'))
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal')
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
