import { createHash, createHmac } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import type { Database } from 'better-sqlite3'
import { AuditLog, AUDIT_KEY_HMAC, AUDIT_KEY_SHA } from './audit.js'

/**
 * One archived row, exactly as stored. Raw JSON strings (`detailJson`,
 * `beforeJson`, `afterJson`) are preserved verbatim because the chain hash
 * covers their exact bytes; replaying parsed objects would not re-verify.
 */
interface ArchivedRow {
  id: number
  kind: string
  actorId: number | null
  target: string | null
  detailJson: string
  ip: string | null
  userAgent: string | null
  requestId: string | null
  beforeJson: string | null
  afterJson: string | null
  prevHash: string | null
  hash: string | null
  keyId: string | null
  createdAt: string
}

interface StoredRow {
  id: number
  kind: string
  actor_id: number | null
  target: string | null
  detail_json: string
  ip: string | null
  user_agent: string | null
  request_id: string | null
  before_json: string | null
  after_json: string | null
  prev_hash: string | null
  hash: string | null
  key_id: string | null
  created_at: string
}

export interface AuditArchiveResult {
  /** Archive file written (empty on dry runs). */
  file: string
  /** Number of rows selected for archiving. */
  rows: number
  firstId: number | null
  lastId: number | null
  /** sha256 of the gzip file (null on dry runs). */
  sha256: string | null
  /** True when rows were actually deleted and the cursor advanced. */
  applied: boolean
}

export interface AuditArchiveOptions {
  db: Database
  audit: AuditLog
  /** Target directory for `audit-YYYYMM.jsonl.gz` + `.sha256`. */
  dir: string
  /** Archive rows with `created_at < before` (ISO-8601 UTC instant). */
  before: string
  /** False = report only; true = write file, verify chain, then delete prefix. */
  apply: boolean
}

function toArchived(row: StoredRow): ArchivedRow {
  return {
    id: row.id,
    kind: row.kind,
    actorId: row.actor_id,
    target: row.target,
    detailJson: row.detail_json,
    ip: row.ip,
    userAgent: row.user_agent,
    requestId: row.request_id,
    beforeJson: row.before_json,
    afterJson: row.after_json,
    prevHash: row.prev_hash,
    hash: row.hash,
    keyId: row.key_id,
    createdAt: row.created_at,
  }
}

/** `audit-YYYYMM.jsonl.gz`; adds the id range only when the name is taken. */
function archiveFilename(dir: string, before: string, firstId: number, lastId: number): string {
  const month = before.slice(0, 7).replace('-', '')
  const base = `audit-${month}.jsonl.gz`
  if (!existsSync(join(dir, base))) return join(dir, base)
  return join(dir, `audit-${month}-${firstId}-${lastId}.jsonl.gz`)
}

/**
 * Archives a chronological prefix of the audit trail: writes JSONL.gz, then
 * (with `apply`) deletes exactly the archived ids and advances
 * `archived_until_*` in the chain state. The remaining chain stays verifiable:
 * its first row's `prev_hash` equals the archived tail's hash.
 *
 * The whole chain is re-verified before anything is written or deleted. A
 * tampered trail refuses to archive rather than laundering damage into a file.
 */
export function archiveAudit(options: AuditArchiveOptions): AuditArchiveResult {
  const { db, audit, dir, before, apply } = options
  const state = audit.chainState()

  const boundaryRow = db
    .prepare(
      `select max(id) as id from audit_events
       where created_at < ? and id > ?`,
    )
    .get(before, state.archivedUntilId) as { id: number | null }
  const boundary = boundaryRow.id
  if (boundary === null) {
    return { file: '', rows: 0, firstId: null, lastId: null, sha256: null, applied: false }
  }

  const stored = db
    .prepare(
      `select id, kind, actor_id, target, detail_json, ip, user_agent, request_id,
              before_json, after_json, prev_hash, hash, key_id, created_at
       from audit_events
       where id > ? and id <= ?
       order by id`,
    )
    .all(state.archivedUntilId, boundary) as StoredRow[]
  if (stored.length === 0) {
    return { file: '', rows: 0, firstId: null, lastId: null, sha256: null, applied: false }
  }

  // Never archive over a damaged chain: the archive would look authoritative.
  const check = audit.verify()
  if (!check.ok) {
    throw new Error(
      `audit chain verification failed before archive (id=${check.error?.id ?? 'head'} ` +
        `reason=${check.error?.reason ?? 'unknown'})`,
    )
  }

  const rows = stored.map(toArchived)
  const firstId = rows[0]!.id
  const lastId = rows[rows.length - 1]!.id
  // The archive cursor's hash is the last chained row in the prefix; when the
  // prefix contains only pre-chain history it stays at the previous value.
  const lastChained = [...rows].reverse().find((row) => row.hash !== null)
  const nextArchivedHash = lastChained?.hash ?? state.archivedUntilHash

  if (!apply) {
    return { file: '', rows: rows.length, firstId, lastId, sha256: null, applied: false }
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = archiveFilename(dir, before, firstId, lastId)
  const tmp = `${target}.tmp-${process.pid}`
  const jsonl = rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
  const gz = gzipSync(Buffer.from(jsonl, 'utf8'), { level: 6 })
  const sha256 = createHash('sha256').update(gz).digest('hex')
  writeFileSync(tmp, gz, { mode: 0o600 })
  renameSync(tmp, target)
  writeFileSync(`${target}.sha256`, `${sha256}  ${basename(target)}\n`, { mode: 0o600 })

  const remove = db.transaction(() => {
    // Re-check the state inside the write transaction (the pre-verify above ran
    // outside it): never re-sign cursors that changed or turned invalid since.
    const current = audit.chainState()
    const status = audit.stateMacStatus()
    if (status === 'mismatch' || status === 'missing') {
      throw new Error(`audit chain state changed during archive (state_mac ${status}); aborting`)
    }
    if (status === 'no-key' && current.stateMac !== '') {
      throw new Error('audit chain state is keyed; an unkeyed archive would downgrade it')
    }
    // Sign the advanced archive cursor in the same transaction as the delete,
    // so the following `audit.archive` append sees a valid state MAC.
    const stateMac = audit.stateMacFor({
      ...current,
      archivedUntilId: lastId,
      archivedUntilHash: nextArchivedHash,
    })
    db.prepare('delete from audit_events where id > ? and id <= ?').run(
      state.archivedUntilId,
      boundary,
    )
    db.prepare(
      `update audit_chain_state
       set archived_until_id = ?, archived_until_hash = ?, state_mac = ?, updated_at = ?
       where id = 1`,
    ).run(lastId, nextArchivedHash, stateMac, new Date().toISOString())
  })
  remove.immediate()

  // Trace the archive itself in the (now shorter) chain.
  audit.record({
    kind: 'audit.archive',
    actorId: null,
    target: basename(target),
    detail: {
      file: basename(target),
      rows: rows.length,
      firstId,
      lastId,
      sha256,
      before,
    },
  })

  return { file: target, rows: rows.length, firstId, lastId, sha256, applied: true }
}

export interface AuditReplayResult {
  rows: number
  /** Chained rows whose hash was recomputed successfully. */
  verified: number
  /** How many of the verified rows were HMAC-chained (0 = legacy SHA-only segment). */
  hmacRows: number
  applied: number
  error?: string
}

/**
 * Verifies an archive's internal chain and optionally re-inserts its rows into
 * the current database (`insert or ignore`, explicit ids). Intended for
 * forensic/inspection databases: it does not rebuild `audit_chain_state`, so a
 * replayed database is for reading, not for resuming the live chain.
 */
export function replayAudit(options: {
  db: Database
  file: string
  apply: boolean
  hmacKey?: Buffer | string
}): AuditReplayResult {
  const { db, file, apply } = options
  const hmacKey =
    options.hmacKey === undefined
      ? undefined
      : createHash('sha256').update(options.hmacKey).digest()

  const raw = gunzipSync(readFileSync(file)).toString('utf8')
  const lines = raw.split('\n').filter((line) => line.trim() !== '')
  const rows: ArchivedRow[] = []
  for (const line of lines) {
    try {
      rows.push(JSON.parse(line) as ArchivedRow)
    } catch {
      return { rows: rows.length, verified: 0, hmacRows: 0, applied: 0, error: 'invalid_jsonl' }
    }
  }

  let expectedPrev: string | null = null
  let verified = 0
  // Same anti-downgrade rule as `AuditLog.verify()`: when replaying with a
  // key, a row relabeled `sha256` after the first HMAC row must fail instead
  // of letting the file's own `keyId` pick a weaker algorithm. Legacy segments
  // written before the key existed (all SHA-256) still make sense *as files* —
  // their authenticity is anchored by the `audit.archive` event (which records
  // the file's sha256) inside the HMAC-chained live trail.
  let seenHmac = false
  let hmacRows = 0
  for (const row of rows) {
    if (row.hash === null || row.keyId === null) continue // pre-chain history
    if (row.keyId !== AUDIT_KEY_HMAC && row.keyId !== AUDIT_KEY_SHA) {
      return { rows: rows.length, verified, hmacRows, applied: 0, error: `unknown_key_id@${row.id}` }
    }
    if (row.keyId === AUDIT_KEY_HMAC && hmacKey === undefined) {
      return { rows: rows.length, verified, hmacRows, applied: 0, error: `missing_key@${row.id}` }
    }
    if (hmacKey !== undefined && row.keyId === AUDIT_KEY_SHA && seenHmac) {
      return {
        rows: rows.length,
        verified,
        hmacRows,
        applied: 0,
        error: `algorithm_downgrade@${row.id}`,
      }
    }
    if (row.keyId === AUDIT_KEY_HMAC) {
      seenHmac = true
      hmacRows += 1
    }
    const prev = row.prevHash ?? ''
    if (expectedPrev !== null && prev !== expectedPrev) {
      return {
        rows: rows.length,
        verified,
        hmacRows,
        applied: 0,
        error: `chain_link_mismatch@${row.id}`,
      }
    }
    const canonical = JSON.stringify([
      row.id,
      row.kind,
      row.actorId,
      row.target,
      row.detailJson,
      row.ip,
      row.userAgent,
      row.requestId,
      row.beforeJson,
      row.afterJson,
      row.createdAt,
    ])
    const payload: string = `v1\n${prev}\n${canonical}`
    const expected: string =
      row.keyId === AUDIT_KEY_HMAC
        ? createHmac('sha256', hmacKey!).update(payload).digest('hex')
        : createHash('sha256').update(payload).digest('hex')
    if (expected !== row.hash) {
      return { rows: rows.length, verified, hmacRows, applied: 0, error: `hash_mismatch@${row.id}` }
    }
    expectedPrev = row.hash
    verified += 1
  }

  let applied = 0
  if (apply) {
    const insert = db.prepare(
      `insert or ignore into audit_events
         (id, kind, actor_id, target, detail_json, ip, user_agent, request_id,
          before_json, after_json, prev_hash, hash, key_id, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const write = db.transaction((items: ArchivedRow[]) => {
      for (const row of items) {
        const info = insert.run(
          row.id,
          row.kind,
          row.actorId,
          row.target,
          row.detailJson,
          row.ip,
          row.userAgent,
          row.requestId,
          row.beforeJson,
          row.afterJson,
          row.prevHash,
          row.hash,
          row.keyId,
          row.createdAt,
        )
        applied += info.changes
      }
    })
    write(rows)
  }

  return { rows: rows.length, verified, hmacRows, applied }
}
