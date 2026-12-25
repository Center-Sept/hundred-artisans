import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import type { Database as SqliteDatabase } from 'better-sqlite3'

/**
 * 迁移安全（P0）：
 * - 已应用的迁移文件不可再改：`schema_migrations.checksum` 记录文件 sha256，启动时逐个校验；
 *   改动已发布迁移、删除迁移文件、补写乱序迁移都会 fail closed，避免半套 schema 跑起来。
 * - 有过已应用迁移的库在应用新迁移前，自动做一次在线快照（`VACUUM INTO` + integrity_check），
 *   文件名带 `from-<旧头>-to-<新头>`，升级失败时部署脚本据此回滚数据。
 * - 同一 `from→to` 只保留一份快照（失败重启循环不会刷掉最初那份）；保留份数可配。
 *
 * 迁移纪律见 docs/runtime/migrations.md：一个版本只做 expand（加表/加列/加索引），
 * 破坏性变更（删列/改约束/收紧 NOT NULL）必须留到后续版本、旧代码下线之后。
 */

const defaultMigrationsDir = fileURLToPath(new URL('./migrations', import.meta.url))

const BACKUP_FILE_RE = /^pre-migrate-\d{8}-\d{6}-from-[A-Za-z0-9-]+-to-[A-Za-z0-9-]+(?:-\d+)?\.db$/

/**
 * 同一 `from→to` 快照只在短时间内复用：升级失败反复重启（崩溃循环）时复用最初那份，
 * 避免把回滚点刷掉；但跨小时/跨天的旧快照绝不复用——那期间写入的数据会在回滚时丢失。
 */
const BACKUP_REUSE_WINDOW_MS = 15 * 60 * 1000

export interface MigrateOptions {
  /** 迁移目录；测试用，默认打包进 dist 的 migrations/。 */
  migrationsDir?: string
  /** 迁移前备份目录；默认 `<db 所在目录>/migration-backups`（可用 HA_MIGRATION_BACKUP_DIR 覆盖）。 */
  backupDir?: string
  /** 保留的迁移前备份份数（默认 10，最少 1）。 */
  backupKeep?: number
  /** false 关闭自动备份（仅测试/一次性内存库使用）。 */
  backup?: boolean
}

export interface MigrateResult {
  /** 本次实际应用的迁移文件名。 */
  applied: string[]
  /** 本次迁移前自动备份的路径（无新迁移、内存库或关闭备份时为 null）。 */
  backupPath: string | null
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** 版本号里的数字前缀（`008-mfa.sql` → `008`）；没有数字时退化为安全字符。 */
function versionTag(version: string): string {
  const match = /^(\d+)/.exec(version)
  return match ? match[1] : version.replace(/[^A-Za-z0-9]+/g, '-')
}

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : fallback
}

function tableExists(db: SqliteDatabase): boolean {
  const row = db
    .prepare("select name from sqlite_master where type = 'table' and name = 'schema_migrations'")
    .get()
  return row !== undefined
}

function hasChecksumColumn(db: SqliteDatabase): boolean {
  const columns = db.pragma('table_info(schema_migrations)') as { name: string }[]
  return columns.some((column) => column.name === 'checksum')
}

/** 表不存在返回 null（全新库）；存在返回 version → checksum（旧库升级后为 null）。 */
function readApplied(db: SqliteDatabase): Map<string, string | null> | null {
  if (!tableExists(db)) return null
  const withChecksum = hasChecksumColumn(db)
  const rows = db
    .prepare(`select version${withChecksum ? ', checksum' : ''} from schema_migrations`)
    .all() as { version: string; checksum?: string | null }[]
  return new Map(rows.map((row) => [row.version, withChecksum ? (row.checksum ?? null) : null]))
}

function ensureChecksumColumn(db: SqliteDatabase): void {
  if (!hasChecksumColumn(db)) {
    db.exec('alter table schema_migrations add column checksum text')
  }
}

function backfillChecksums(db: SqliteDatabase, sources: Map<string, { checksum: string }>): void {
  const update = db.prepare(
    'update schema_migrations set checksum = ? where version = ? and checksum is null',
  )
  db.transaction(() => {
    for (const [version, source] of sources) update.run(source.checksum, version)
  })()
}

function backupRoot(db: SqliteDatabase, options: MigrateOptions): string | null {
  const dbPath = db.name
  if (db.memory || dbPath === '' || dbPath === ':memory:') return null
  const configured = options.backupDir ?? process.env.HA_MIGRATION_BACKUP_DIR
  return configured !== undefined && configured !== ''
    ? configured
    : join(dirname(dbPath), 'migration-backups')
}

function listBackups(dir: string): string[] {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  return entries.filter((name) => BACKUP_FILE_RE.test(name)).sort()
}

/** 快照可信：integrity_check=ok 且 schema 头正好是 fromTag。 */
function backupIsUsable(path: string, fromTag: string): boolean {
  let check: Database.Database | null = null
  try {
    check = new Database(path, { readonly: true })
    if (check.pragma('integrity_check', { simple: true }) !== 'ok') return false
    const row = check
      .prepare('select max(version) as version from schema_migrations')
      .get() as { version: string | null } | undefined
    const head = row?.version
    return head === null || head === undefined ? false : versionTag(head) === fromTag
  } catch {
    return false
  } finally {
    check?.close()
  }
}

/**
 * 迁移前自动备份。同一 `from→to` 已有可用快照时直接复用（崩溃重启循环里不会生成一串
 * 重复快照，也保证回滚拿到的是「本批迁移开始前」那一刻）。备份失败即抛错，绝不带病迁移。
 */
function backupBeforeMigration(
  db: SqliteDatabase,
  options: MigrateOptions,
  fromVersion: string,
  toVersion: string,
): string {
  const dir = backupRoot(db, options)
  if (dir === null) throw new Error('migration backup requested for an in-memory database')
  mkdirSync(dir, { recursive: true, mode: 0o700 })

  const fromTag = versionTag(fromVersion)
  const toTag = versionTag(toVersion)
  const reuseMarker = `-from-${fromTag}-to-${toTag}`
  const now = Date.now()
  const existing = listBackups(dir)
    .filter((name) => name.includes(reuseMarker))
    .sort()
    .reverse()
    .find((name) => {
      const path = join(dir, name)
      try {
        if (now - statSync(path).mtimeMs > BACKUP_REUSE_WINDOW_MS) return false
      } catch {
        return false
      }
      return backupIsUsable(path, fromTag)
    })
  if (existing !== undefined) return join(dir, existing)

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\..+$/, '')
  let target = join(dir, `pre-migrate-${stamp}-from-${fromTag}-to-${toTag}.db`)
  let suffix = 0
  while (existsSync(target)) {
    suffix += 1
    target = join(dir, `pre-migrate-${stamp}-from-${fromTag}-to-${toTag}-${suffix}.db`)
  }

  // VACUUM INTO 是同步的在线快照：不需要停网关，WAL 下也能拿到一致副本。
  db.prepare('VACUUM INTO ?').run(target)
  if (!backupIsUsable(target, fromTag)) {
    // 快照不可信就不能继续迁移（比如磁盘满导致截断）；保留现场供排查。
    throw new Error(`pre-migration backup failed integrity verification: ${target}`)
  }

  pruneBackups(
    dir,
    Math.max(1, options.backupKeep ?? intFromEnv('HA_MIGRATION_BACKUP_KEEP', 10)),
  )
  return target
}

function pruneBackups(dir: string, keep: number): void {
  const backups = listBackups(dir)
  if (backups.length <= keep) return
  for (const name of backups.slice(0, backups.length - keep)) {
    try {
      unlinkSync(join(dir, name))
    } catch {
      // 清理失败不影响迁移；下次启动会再试。
    }
  }
}

/**
 * 应用 `migrations/*.sql`（文件名排序）。可重复调用；每次都会做完整性/乱序校验。
 * 任一校验或迁移失败都抛错，调用方（网关/CLI 启动）应直接退出。
 */
export function migrate(db: SqliteDatabase, options: MigrateOptions = {}): MigrateResult {
  if (process.env.HA_MIGRATION_BACKUP === 'off' && options.backup !== false) {
    options = { ...options, backup: false }
  }
  const dir = options.migrationsDir ?? defaultMigrationsDir
  const files = readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
  const sources = new Map<string, { sql: string; checksum: string }>()
  for (const file of files) {
    const sql = readFileSync(join(dir, file), 'utf8')
    sources.set(file, { sql, checksum: sha256(sql) })
  }

  const applied = readApplied(db)
  if (applied !== null) {
    // 旧库第一次跑新版网关：补 checksum 列，先把「已应用文件未被篡改」这条线立起来。
    ensureChecksumColumn(db)
    for (const [version, checksum] of applied) {
      const source = sources.get(version)
      if (source === undefined) {
        throw new Error(
          `migration file missing for applied version ${version}: restore that file from source control (never delete applied migrations), or restore a pre-migration backup`,
        )
      }
      if (checksum !== null && checksum !== source.checksum) {
        throw new Error(
          `migration checksum mismatch for ${version}: an applied migration was edited after release; revert the file (migration files are immutable once released)`,
        )
      }
    }
  }

  const pending = files.filter((file) => applied === null || !applied.has(file))
  if (pending.length === 0) {
    if (applied !== null) backfillChecksums(db, sources)
    return { applied: [], backupPath: null }
  }

  const appliedVersions = applied === null ? [] : [...applied.keys()].sort()
  const maxApplied = appliedVersions.length > 0 ? appliedVersions[appliedVersions.length - 1] : null
  if (maxApplied !== null) {
    for (const file of pending) {
      // 迁移必须只追加在队尾；补写历史版本会让不同实例对 schema 头的认知分叉。
      if (file < maxApplied) {
        throw new Error(
          `migration ${file} is out of order: already applied ${maxApplied} sorts after it; new migrations must append after the current head`,
        )
      }
    }
  }

  let backupPath: string | null = null
  // 内存库（单测/一次性脚本）没有可回滚的文件，静默跳过快照。
  const fileBacked = !db.memory && db.name !== '' && db.name !== ':memory:'
  if (options.backup !== false && maxApplied !== null && fileBacked) {
    backupPath = backupBeforeMigration(db, options, maxApplied, pending[pending.length - 1])
  }

  /**
   * 每个文件一个 immediate 事务：拿写锁后二次确认未应用，防止网关与 CLI 并发迁移。
   * insert 语句在事务内编译：全新库要等 001 建成 schema_migrations 之后它才存在。
   */
  const applyOne = db.transaction((file: string, sql: string) => {
    // 全新库在 001 执行前还没有 schema_migrations，二次确认要做「表存在才查」。
    if (tableExists(db)) {
      const exists = db.prepare('select 1 from schema_migrations where version = ?').get(file)
      if (exists !== undefined) return false
    }
    db.exec(sql)
    db.prepare('insert into schema_migrations (version, applied_at) values (?, ?)').run(
      file,
      new Date().toISOString(),
    )
    return true
  })

  const appliedNow: string[] = []
  for (const file of pending) {
    const source = sources.get(file)
    if (source === undefined) continue
    if (applyOne.immediate(file, source.sql)) appliedNow.push(file)
  }

  // 全新库的 001 建表时还没有 checksum 列；应用完再补列并回填本次所有版本。
  ensureChecksumColumn(db)
  backfillChecksums(db, sources)

  const recorded = new Set(
    (db.prepare('select version from schema_migrations').all() as { version: string }[]).map(
      (row) => row.version,
    ),
  )
  const unrecorded = files.filter((file) => !recorded.has(file))
  if (unrecorded.length > 0) {
    throw new Error(`schema_migrations missing entries after migration: ${unrecorded.join(', ')}`)
  }
  const integrity = db.pragma('quick_check', { simple: true })
  if (integrity !== 'ok') {
    throw new Error(`database quick_check failed after migration: ${String(integrity)}`)
  }

  return { applied: appliedNow, backupPath }
}
