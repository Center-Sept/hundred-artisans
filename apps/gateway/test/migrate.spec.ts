import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, expect, test, vi } from 'vitest'
import { migrate } from '../src/db'
import { openDb } from '../src/db'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-migrate-'))
  dirs.push(dir)
  return dir
}

function writeSql(dir: string, name: string, sql: string): void {
  writeFileSync(join(dir, name), sql)
}

/** 001 必须同时建 schema_migrations，与真实迁移集一致。 */
const INIT_SQL = `
create table schema_migrations (version text primary key, applied_at text not null);
create table first_table (id integer primary key, note text);
`

function initWithTable(name: string): string {
  return `
create table schema_migrations (version text primary key, applied_at text not null);
create table ${name} (id integer primary key);
`
}

function backups(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.startsWith('pre-migrate-') && name.endsWith('.db'))
    .sort()
}

function tableNames(path: string): string[] {
  const db = new Database(path, { readonly: true })
  try {
    return (
      db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]
    ).map((row) => row.name)
  } finally {
    db.close()
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('fresh database applies every migration, records checksums and is idempotent', () => {
  const db = openDb(':memory:')
  const first = migrate(db)
  expect(first.applied.length).toBeGreaterThanOrEqual(8)
  expect(first.backupPath).toBeNull()
  const row = db
    .prepare('select count(*) as count, sum(checksum is not null) as withChecksum from schema_migrations')
    .get() as { count: number; withChecksum: number }
  expect(row.count).toBeGreaterThanOrEqual(8)
  expect(row.withChecksum).toBe(row.count)

  const second = migrate(db)
  expect(second.applied).toEqual([])
  expect(second.backupPath).toBeNull()
  db.close()
})

test('applying a new migration takes a pre-migration backup with the old schema', () => {
  const dir = tempDir()
  const migrations = join(dir, 'migrations')
  mkdirSync(migrations)
  writeSql(migrations, '001-init.sql', initWithTable('first_table'))

  const dbPath = join(dir, 'gateway.db')
  const db = openDb(dbPath)
  expect(migrate(db, { migrationsDir: migrations }).applied).toEqual(['001-init.sql'])

  writeSql(migrations, '002-second.sql', 'create table second_table (id integer primary key);')
  const result = migrate(db, { migrationsDir: migrations })
  expect(result.applied).toEqual(['002-second.sql'])
  expect(result.backupPath).not.toBeNull()

  const backupDir = join(dir, 'migration-backups')
  expect(backups(backupDir)).toHaveLength(1)
  expect(backups(backupDir)[0]).toContain('-from-001-to-002.db')
  // 备份快照是迁移前的状态：只有第一张表，没有 002 的表。
  const names = tableNames(result.backupPath as string)
  expect(names).toContain('first_table')
  expect(names).not.toContain('second_table')
  db.close()
})

test('editing an applied migration fails closed', () => {
  const dir = tempDir()
  writeSql(dir, '001-init.sql', INIT_SQL)
  const db = openDb(join(dir, 'gateway.db'))
  migrate(db, { migrationsDir: dir })

  writeSql(dir, '001-init.sql', INIT_SQL + '\n-- sneaky edit\n')
  expect(() => migrate(db, { migrationsDir: dir })).toThrow(/checksum mismatch for 001-init\.sql/)
  db.close()
})

test('deleting an applied migration fails closed', () => {
  const dir = tempDir()
  writeSql(dir, '001-init.sql', initWithTable('first_table'))
  writeSql(dir, '002-second.sql', 'create table second_table (id integer primary key);')
  const db = openDb(join(dir, 'gateway.db'))
  migrate(db, { migrationsDir: dir })

  unlinkSync(join(dir, '002-second.sql'))
  expect(() => migrate(db, { migrationsDir: dir })).toThrow(
    /migration file missing for applied version 002-second\.sql/,
  )
  db.close()
})

test('a migration inserted before the current head fails closed', () => {
  const dir = tempDir()
  writeSql(dir, '001-init.sql', initWithTable('first_table'))
  writeSql(dir, '002-second.sql', 'create table second_table (id integer primary key);')
  const db = openDb(join(dir, 'gateway.db'))
  migrate(db, { migrationsDir: dir })

  writeSql(dir, '001b-late.sql', 'create table late_table (id integer primary key);')
  expect(() => migrate(db, { migrationsDir: dir })).toThrow(/001b-late\.sql is out of order/)
  db.close()
})

test('a failing migration rolls back, is not recorded, and reuses the same backup', () => {
  const dir = tempDir()
  writeSql(dir, '001-init.sql', initWithTable('first_table'))
  const db = openDb(join(dir, 'gateway.db'))
  migrate(db, { migrationsDir: dir })

  writeSql(dir, '002-broken.sql', 'create table broken (id integer primary key;')
  expect(() => migrate(db, { migrationsDir: dir })).toThrow()

  const schema = db
    .prepare('select version from schema_migrations order by version')
    .all() as { version: string }[]
  expect(schema.map((row) => row.version)).toEqual(['001-init.sql'])
  expect(
    db.prepare("select name from sqlite_master where type = 'table' and name = 'broken'").get(),
  ).toBeUndefined()

  const backupDir = join(dir, 'migration-backups')
  expect(backups(backupDir)).toHaveLength(1)
  const snapshot = backups(backupDir)[0]

  // 失败重启循环：同一 from→to 复用同一份快照，不会生成一串新的。
  expect(() => migrate(db, { migrationsDir: dir })).toThrow()
  expect(backups(backupDir)).toEqual([snapshot])
  db.close()
})

test('a stale snapshot with the same from→to pair is not reused', () => {
  const dir = tempDir()
  writeSql(dir, '001-init.sql', initWithTable('first_table'))
  const db = openDb(join(dir, 'gateway.db'))
  migrate(db, { migrationsDir: dir })

  writeSql(dir, '002-broken.sql', 'create table broken (id integer primary key;')
  expect(() => migrate(db, { migrationsDir: dir })).toThrow()
  const backupDir = join(dir, 'migration-backups')
  const first = backups(backupDir)[0]
  const past = new Date(Date.now() - 60 * 60 * 1000)
  utimesSync(join(backupDir, first), past, past)

  // 超过复用窗口的旧快照不能当本次升级的回滚点，必须重新拍一份。
  expect(() => migrate(db, { migrationsDir: dir })).toThrow()
  expect(backups(backupDir)).toHaveLength(2)
  db.close()
})

test('backup retention prunes the oldest snapshots', () => {
  const dir = tempDir()
  writeSql(dir, '001-init.sql', initWithTable('first_table'))
  const db = openDb(join(dir, 'gateway.db'))
  migrate(db, { migrationsDir: dir, backupKeep: 1 })

  writeSql(dir, '002-second.sql', 'create table second_table (id integer primary key);')
  migrate(db, { migrationsDir: dir, backupKeep: 1 })
  writeSql(dir, '003-third.sql', 'create table third_table (id integer primary key);')
  migrate(db, { migrationsDir: dir, backupKeep: 1 })

  const backupDir = join(dir, 'migration-backups')
  expect(backups(backupDir)).toHaveLength(1)
  expect(backups(backupDir)[0]).toContain('-from-002-to-003.db')
  db.close()
})

test('a legacy database without the checksum column is upgraded and backfilled', () => {
  const dir = tempDir()
  const sql = initWithTable('first_table')
  writeSql(dir, '001-init.sql', sql)
  const db = openDb(join(dir, 'gateway.db'))
  // 模拟旧版迁移器留下的库：没有 checksum 列。
  db.exec('create table schema_migrations (version text primary key, applied_at text not null)')
  db.prepare('insert into schema_migrations (version, applied_at) values (?, ?)').run(
    '001-init.sql',
    new Date().toISOString(),
  )
  db.exec('create table first_table (id integer primary key)')

  const result = migrate(db, { migrationsDir: dir })
  expect(result.applied).toEqual([])
  const row = db.prepare('select checksum from schema_migrations where version = ?').get(
    '001-init.sql',
  ) as { checksum: string | null }
  expect(row.checksum).toBe(createHash('sha256').update(sql).digest('hex'))
  db.close()
})

test('HA_MIGRATION_BACKUP=off disables automatic backups', () => {
  vi.stubEnv('HA_MIGRATION_BACKUP', 'off')
  const dir = tempDir()
  writeSql(dir, '001-init.sql', initWithTable('first_table'))
  const db = openDb(join(dir, 'gateway.db'))
  migrate(db, { migrationsDir: dir })

  writeSql(dir, '002-second.sql', 'create table second_table (id integer primary key);')
  const result = migrate(db, { migrationsDir: dir })
  expect(result.applied).toEqual(['002-second.sql'])
  expect(result.backupPath).toBeNull()
  expect(() => readdirSync(join(dir, 'migration-backups'))).toThrow()
  db.close()
})
