import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { afterEach, expect, test } from 'vitest'
import type { Database } from 'better-sqlite3'
import { openDb, migrate } from '../src/db'
import { AuditLog } from '../src/audit'
import { archiveAudit, replayAudit } from '../src/audit-archive'
import { runWithRequestContext } from '../src/request-context'
import { buildApp } from '../src/http/app'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'

const KEY = 'audit-chain-test-key-0123456789'
const PASSWORD = 'AuditChainPass!2026'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function freshDb(): Database {
  const db = openDb(':memory:')
  migrate(db)
  return db
}

function clockFrom(start: string): () => Date {
  let clock = Date.parse(start)
  return () => {
    const now = new Date(clock)
    clock += 1000
    return now
  }
}

test('records a keyed hash chain and verifies it', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'), { hmacKey: KEY })

  audit.record({ kind: 'user.create', actorId: 1, target: 'bob', detail: { roleId: 2 } })
  audit.record({ kind: 'user.update', actorId: 1, target: 'bob', before: { roleId: 2 }, after: { roleId: 3 } })

  const result = audit.verify()
  expect(result.ok).toBe(true)
  expect(result.checked).toBe(2)
  expect(result.firstId).toBe(1)
  expect(result.lastId).toBe(2)
  expect(result.head.id).toBe(2)

  const state = audit.chainState()
  expect(state.keyId).toBe('hmac-sha256')
  expect(state.lastId).toBe(2)
})

test('verification detects a tampered value and names the row', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'user.create', actorId: 1, target: 'bob' })
  audit.record({ kind: 'user.update', actorId: 1, target: 'bob' })
  audit.record({ kind: 'user.delete', actorId: 1, target: 'bob' })

  db.prepare("update audit_events set target = 'mallory' where id = 2").run()

  const result = audit.verify()
  expect(result.ok).toBe(false)
  expect(result.error).toEqual({ id: 2, reason: 'hash_mismatch' })
  expect(result.checked).toBe(1)
})

test('verification detects a deleted middle row as a broken link', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'a', actorId: 1 })
  audit.record({ kind: 'b', actorId: 1 })
  audit.record({ kind: 'c', actorId: 1 })

  db.prepare('delete from audit_events where id = 2').run()

  const result = audit.verify()
  expect(result.ok).toBe(false)
  expect(result.error).toEqual({ id: 3, reason: 'chain_link_mismatch' })
})

test('verification detects a truncated tail against the chain head', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'a', actorId: 1 })
  audit.record({ kind: 'b', actorId: 1 })

  db.prepare('delete from audit_events where id = 2').run()

  const result = audit.verify()
  expect(result.ok).toBe(false)
  expect(result.error).toEqual({ id: null, reason: 'head_mismatch' })
})

test('verification skips pre-migration rows recorded before the chain start', () => {
  const db = freshDb()
  // Simulate a legacy row that existed when 006 ran: it has no hash, and the
  // chain start cursor points at it.
  db.prepare(
    "insert into audit_events (kind, actor_id, target, detail_json, created_at) values ('legacy', 1, 'old', '{}', '2026-01-01T00:00:00.000Z')",
  ).run()
  const legacyId = Number(
    (db.prepare('select max(id) as id from audit_events').get() as { id: number }).id,
  )
  db.prepare('update audit_chain_state set chain_start_id = ?, last_id = ? where id = 1').run(
    legacyId,
    legacyId,
  )

  const audit = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'), { hmacKey: KEY })
  // Enabling the key on an existing chain is an explicit operator step: the
  // writer refuses to extend an un-bootstrapped state (see the state-mac test).
  audit.adoptStateMac()
  audit.record({ kind: 'user.create', actorId: 1, target: 'bob' })

  const result = audit.verify()
  expect(result.ok).toBe(true)
  expect(result.checked).toBe(1)
  expect(result.firstId).toBe(legacyId + 1)
})

test('keyed rows cannot be verified without the key', () => {
  const db = freshDb()
  const keyed = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'), { hmacKey: KEY })
  keyed.record({ kind: 'user.create', actorId: 1, target: 'bob' })

  const unkeyed = new AuditLog(db)
  const result = unkeyed.verify()
  expect(result.ok).toBe(false)
  expect(result.error).toEqual({ id: 1, reason: 'missing_key' })
})

/**
 * Simulates a database-only attacker who does not know the HMAC key: relabels
 * rows `sha256` from `startId` on and recomputes their hashes with plain
 * SHA-256, keeping links and the chain head consistent.
 */
function downgradeToSha(db: Database, startId: number | null = null): void {
  const previous =
    startId === null
      ? { hash: '' }
      : (db
          .prepare('select hash from audit_events where id < ? order by id desc limit 1')
          .get(startId) as { hash: string | null })
  let prev = previous.hash ?? ''
  const rows = db
    .prepare(
      `select id, kind, actor_id, target, detail_json, ip, user_agent, request_id,
              before_json, after_json, created_at
       from audit_events where id >= ? and hash is not null order by id`,
    )
    .all(startId ?? 0) as Array<{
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
    created_at: string
  }>
  for (const row of rows) {
    const canonical = JSON.stringify([
      row.id,
      row.kind,
      row.actor_id,
      row.target,
      row.detail_json,
      row.ip,
      row.user_agent,
      row.request_id,
      row.before_json,
      row.after_json,
      row.created_at,
    ])
    const hash = createHash('sha256').update(`v1\n${prev}\n${canonical}`).digest('hex')
    db.prepare(
      "update audit_events set prev_hash = ?, hash = ?, key_id = 'sha256' where id = ?",
    ).run(prev, hash, row.id)
    prev = hash
  }
  db.prepare("update audit_chain_state set last_hash = ?, key_id = 'sha256' where id = 1").run(prev)
}

test('keyed verification rejects a fully downgraded all-sha256 chain', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'a', actorId: 1 })
  audit.record({ kind: 'b', actorId: 1 })

  downgradeToSha(db)

  const result = audit.verify()
  expect(result.ok).toBe(false)
  expect(result.error).toEqual({ id: null, reason: 'no_keyed_rows' })
  expect(result.checked).toBe(2)
})

test('keyed verification rejects a sha256 row after the first HMAC row', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'a', actorId: 1 })
  audit.record({ kind: 'b', actorId: 1 })

  downgradeToSha(db, 2)

  const result = audit.verify()
  expect(result.ok).toBe(false)
  expect(result.error).toEqual({ id: 2, reason: 'algorithm_downgrade' })
  expect(result.checked).toBe(1)
})

test('a legacy sha256 prefix followed by keyed rows still verifies', () => {
  const db = freshDb()
  const legacy = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z')) // no key yet
  legacy.record({ kind: 'legacy.a', actorId: 1 })
  const keyed = new AuditLog(db, clockFrom('2026-12-02T00:00:00.000Z'), { hmacKey: KEY })
  keyed.adoptStateMac() // operator bootstrap: key enabled on an existing chain
  keyed.record({ kind: 'keyed.b', actorId: 1 })

  const result = keyed.verify()
  expect(result.ok).toBe(true)
  expect(result.checked).toBe(2)
})

test('a pristine keyed database verifies as empty', () => {
  const audit = new AuditLog(freshDb(), undefined, { hmacKey: KEY })
  expect(audit.stateMacStatus()).toBe('pristine')
  const result = audit.verify()
  expect(result.ok).toBe(true)
  expect(result.checked).toBe(0)
  expect(result.head).toEqual({ id: 0, hash: '' })
})

test('keyed verification detects a rolled-back head via the state MAC', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'a', actorId: 1 })
  audit.record({ kind: 'b', actorId: 1 })
  audit.record({ kind: 'c', actorId: 1 })

  // Attacker deletes the tail and moves the recorded head back to row 2; the
  // remaining rows are a valid prefix, so only the cursor MAC can tell.
  const row2 = db.prepare('select hash from audit_events where id = 2').get() as {
    hash: string
  }
  db.prepare('delete from audit_events where id = 3').run()
  db.prepare('update audit_chain_state set last_id = 2, last_hash = ? where id = 1').run(row2.hash)

  const result = audit.verify()
  expect(result.ok).toBe(false)
  expect(result.error).toEqual({ id: null, reason: 'state_mac_mismatch' })
})

test('keyed verification fails closed when the state MAC is missing', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'a', actorId: 1 })
  audit.record({ kind: 'b', actorId: 1 })

  const row1 = db.prepare('select hash from audit_events where id = 1').get() as {
    hash: string
  }
  db.prepare('delete from audit_events where id = 2').run()
  db.prepare(
    "update audit_chain_state set last_id = 1, last_hash = ?, state_mac = '' where id = 1",
  ).run(row1.hash)

  const result = audit.verify()
  expect(result.ok).toBe(false)
  expect(result.error).toEqual({ id: null, reason: 'state_mac_missing' })
})

test('keyed verification detects archive-cursor tampering via the state MAC', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'a', actorId: 1 })
  audit.record({ kind: 'b', actorId: 1 })
  audit.record({ kind: 'c', actorId: 1 })

  // Attacker fakes an archived prefix (rows 1-2) to hide their deletion; the
  // remaining row 3 still links to row 2, so only the cursor MAC can tell.
  const row2 = db.prepare('select hash from audit_events where id = 2').get() as {
    hash: string
  }
  db.prepare('delete from audit_events where id in (1, 2)').run()
  db.prepare(
    'update audit_chain_state set archived_until_id = 2, archived_until_hash = ? where id = 1',
  ).run(row2.hash)

  const result = audit.verify()
  expect(result.ok).toBe(false)
  expect(result.error).toEqual({ id: null, reason: 'state_mac_mismatch' })
  expect(result.checked).toBe(1)
})

test('keyed append refuses to re-sign a tampered chain state', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'a', actorId: 1 })
  audit.record({ kind: 'b', actorId: 1 })

  // Truncate the tail and move the head back; the next write must not bless it.
  const row1 = db.prepare('select hash from audit_events where id = 1').get() as {
    hash: string
  }
  db.prepare('delete from audit_events where id = 2').run()
  db.prepare('update audit_chain_state set last_id = 1, last_hash = ? where id = 1').run(row1.hash)

  expect(() => audit.record({ kind: 'c', actorId: 1 })).toThrow(/MAC mismatch/)
  expect(audit.verify().error).toEqual({ id: null, reason: 'state_mac_mismatch' })
})

test('keyed append refuses a chain state whose MAC was cleared', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'a', actorId: 1 })

  db.prepare("update audit_chain_state set state_mac = '' where id = 1").run()

  expect(() => audit.record({ kind: 'b', actorId: 1 })).toThrow(/no state MAC/)
})

test('unkeyed append refuses to overwrite a seeded state MAC', () => {
  const db = freshDb()
  const keyed = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'), { hmacKey: KEY })
  keyed.record({ kind: 'a', actorId: 1 })

  const unkeyed = new AuditLog(db, clockFrom('2026-12-02T00:00:00.000Z'))
  expect(() => unkeyed.record({ kind: 'b', actorId: 1 })).toThrow(/keyed/)
})

test('state-mac init bootstraps the key onto an existing chain', () => {
  const db = freshDb()
  const legacy = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z')) // sha era
  legacy.record({ kind: 'legacy.a', actorId: 1 })

  const keyed = new AuditLog(db, clockFrom('2026-12-02T00:00:00.000Z'), { hmacKey: KEY })
  expect(keyed.stateMacStatus()).toBe('missing')
  expect(() => keyed.record({ kind: 'blocked', actorId: 1 })).toThrow(/no state MAC/)

  const adopted = keyed.adoptStateMac()
  expect(adopted.previous).toBe('missing')
  expect(keyed.stateMacStatus()).toBe('valid')

  keyed.record({ kind: 'keyed.b', actorId: 1 })
  const result = keyed.verify()
  expect(result.ok).toBe(true)
  expect(result.checked).toBe(2)
})

test('unkeyed chains store sha256 key ids and still verify', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-12-01T00:00:00.000Z'))
  audit.record({ kind: 'user.create', actorId: 1, target: 'bob' })
  expect(audit.chainState().keyId).toBe('sha256')
  expect(audit.verify().ok).toBe(true)
})

test('record captures request context from AsyncLocalStorage and sanitizes snapshots', () => {
  const db = freshDb()
  const audit = new AuditLog(db)

  runWithRequestContext(
    { requestId: 'req-42', ip: '192.0.2.7', userAgent: 'vitest-agent/1.0' },
    () => {
      audit.record({
        kind: 'user.update',
        actorId: 1,
        target: 'bob',
        before: { roleId: 2, password: 'must-not-appear' },
        after: { roleId: 3 },
        detail: { note: 'ok' },
      })
    },
  )

  const row = audit.list(1, 0)[0]
  expect(row.requestId).toBe('req-42')
  expect(row.ip).toBe('192.0.2.7')
  expect(row.userAgent).toBe('vitest-agent/1.0')
  expect(row.before).toEqual({ roleId: 2 })
  expect(row.after).toEqual({ roleId: 3 })
  expect(JSON.stringify(row)).not.toContain('must-not-appear')
})

test('request context propagates from the HTTP hook into route handlers', async () => {
  const db = freshDb()
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'admins','admin')").run()
  const passwordHash = await hashPassword(PASSWORD)
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values (1,'root','Root',1,?,'2026-01-01',0)",
  ).run(passwordHash)

  const audit = new AuditLog(db)
  const app = buildApp({ db, sessions: new SessionStore(db), audit })
  app.get('/probe-audit', async () => {
    audit.record({ kind: 'probe', actorId: 1 })
    return { ok: true }
  })

  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'root', password: PASSWORD },
  })
  expect(loginRes.statusCode).toBe(200)
  const cookie = String(loginRes.headers['set-cookie']).split(';')[0]

  const res = await app.inject({
    method: 'GET',
    url: '/probe-audit',
    headers: { cookie, 'user-agent': 'vitest-agent/2.0', 'x-request-id': 'req-hook-7' },
  })
  expect(res.statusCode).toBe(200)
  expect(res.headers['x-request-id']).toBe('req-hook-7')

  const row = audit.list(1, 0)[0]
  expect(row.requestId).toBe('req-hook-7')
  expect(row.userAgent).toBe('vitest-agent/2.0')
  expect(typeof row.ip).toBe('string')
  expect(row.ip).not.toBe('')
})

test('archive writes a verifiable prefix file and keeps the remaining chain valid', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-01-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'a', actorId: 1 })
  audit.record({ kind: 'b', actorId: 1 })
  // Move the clock into a later month for the second half.
  const audit2 = new AuditLog(
    db,
    () => new Date('2026-03-01T00:00:00.000Z'),
    { hmacKey: KEY },
  )
  audit2.record({ kind: 'c', actorId: 1 })
  audit2.record({ kind: 'd', actorId: 1 })

  // Dry run does not write or delete anything.
  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-audit-'))
  tempDirs.push(dir)
  const dry = archiveAudit({
    db,
    audit: audit2,
    dir,
    before: '2026-02-01T00:00:00.000Z',
    apply: false,
  })
  expect(dry.rows).toBe(2)
  expect(dry.file).toBe('')
  expect((db.prepare('select count(*) c from audit_events').get() as { c: number }).c).toBe(4)

  const result = archiveAudit({
    db,
    audit: audit2,
    dir,
    before: '2026-02-01T00:00:00.000Z',
    apply: true,
  })
  expect(result.applied).toBe(true)
  expect(result.rows).toBe(2)
  expect(result.firstId).toBe(1)
  expect(result.lastId).toBe(2)
  expect(result.file).toMatch(/audit-202602\.jsonl\.gz$/)

  const lines = gunzipSync(readFileSync(result.file)).toString('utf8').trim().split('\n')
  expect(lines).toHaveLength(2)
  expect(JSON.parse(lines[0]!).kind).toBe('a')
  expect(readFileSync(`${result.file}.sha256`, 'utf8')).toContain(result.sha256!)

  // Archived rows are gone; the archive event was appended; the remaining chain
  // starts from the archived tail's hash and still verifies.
  const remaining = db.prepare('select kind from audit_events order by id').all() as {
    kind: string
  }[]
  expect(remaining.map((row) => row.kind)).toEqual(['c', 'd', 'audit.archive'])
  const check = audit2.verify()
  expect(check.ok).toBe(true)
  expect(check.checked).toBe(3)

  // Replaying the file into a fresh migrated database restores the prefix.
  const fresh = freshDb()
  const replay = replayAudit({ db: fresh, file: result.file, apply: true, hmacKey: KEY })
  expect(replay.error).toBeUndefined()
  expect(replay.rows).toBe(2)
  expect(replay.verified).toBe(2)
  expect(replay.hmacRows).toBe(2)
  expect(replay.applied).toBe(2)
  const replayed = fresh
    .prepare('select id, kind, hash from audit_events order by id')
    .all() as Array<{ id: number; kind: string; hash: string }>
  expect(replayed.map((row) => row.kind)).toEqual(['a', 'b'])
})

test('archive refuses to run when the chain is already broken', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-01-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'a', actorId: 1 })
  db.prepare("update audit_events set target = 'tampered' where id = 1").run()

  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-audit-'))
  tempDirs.push(dir)
  expect(() =>
    archiveAudit({ db, audit, dir, before: '2030-01-01T00:00:00.000Z', apply: true }),
  ).toThrow(/verification failed/)
})

test('archive refuses to run when the chain state MAC is broken', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-01-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'a', actorId: 1 })
  db.prepare("update audit_chain_state set state_mac = '' where id = 1").run()

  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-audit-'))
  tempDirs.push(dir)
  expect(() =>
    archiveAudit({ db, audit, dir, before: '2030-01-01T00:00:00.000Z', apply: true }),
  ).toThrow(/verification failed/)
})

test('replay rejects a tampered archive file', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-01-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'a', actorId: 1 })

  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-audit-'))
  tempDirs.push(dir)
  const result = archiveAudit({
    db,
    audit,
    dir,
    before: '2030-01-01T00:00:00.000Z',
    apply: true,
  })

  // Rewrite one row in the archive while keeping the gzip valid.
  const lines = gunzipSync(readFileSync(result.file)).toString('utf8').trim().split('\n')
  const row = JSON.parse(lines[0]!) as Record<string, unknown>
  row.target = 'mallory'
  const tampered = join(dir, 'tampered.jsonl.gz')
  writeFileSync(tampered, gzipSync(JSON.stringify(row) + '\n'))

  const fresh = freshDb()
  const replay = replayAudit({ db: fresh, file: tampered, apply: false, hmacKey: KEY })
  expect(replay.error).toBe('hash_mismatch@1')
})

test('replay rejects a sha256 downgrade after HMAC rows', () => {
  const db = freshDb()
  const audit = new AuditLog(db, clockFrom('2026-01-01T00:00:00.000Z'), { hmacKey: KEY })
  audit.record({ kind: 'a', actorId: 1 })
  audit.record({ kind: 'b', actorId: 1 })

  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-audit-'))
  tempDirs.push(dir)
  const result = archiveAudit({
    db,
    audit,
    dir,
    before: '2030-01-01T00:00:00.000Z',
    apply: true,
  })

  // Attacker without the key relabels only the tail row and recomputes it as
  // plain SHA-256, keeping the link to the first HMAC row intact.
  const lines = gunzipSync(readFileSync(result.file)).toString('utf8').trim().split('\n')
  const rows = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
  const tail = rows[1]!
  const canonical = JSON.stringify([
    tail.id,
    tail.kind,
    tail.actorId,
    tail.target,
    tail.detailJson,
    tail.ip,
    tail.userAgent,
    tail.requestId,
    tail.beforeJson,
    tail.afterJson,
    tail.createdAt,
  ])
  tail.keyId = 'sha256'
  tail.hash = createHash('sha256').update(`v1\n${tail.prevHash ?? ''}\n${canonical}`).digest('hex')
  const tampered = join(dir, 'downgraded.jsonl.gz')
  writeFileSync(tampered, gzipSync(rows.map((row) => JSON.stringify(row)).join('\n') + '\n'))

  const replay = replayAudit({ db: freshDb(), file: tampered, apply: false, hmacKey: KEY })
  expect(replay.error).toBe('algorithm_downgrade@2')
})

test('replay accepts a legacy all-sha256 archive even when a key is configured', () => {
  const db = freshDb()
  const legacy = new AuditLog(db, clockFrom('2026-01-01T00:00:00.000Z')) // SHA-256 era
  legacy.record({ kind: 'a', actorId: 1 })

  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-audit-'))
  tempDirs.push(dir)
  const result = archiveAudit({
    db,
    audit: legacy,
    dir,
    before: '2030-01-01T00:00:00.000Z',
    apply: true,
  })

  const replay = replayAudit({ db: freshDb(), file: result.file, apply: false, hmacKey: KEY })
  expect(replay.error).toBeUndefined()
  expect(replay.verified).toBe(1)
  expect(replay.hmacRows).toBe(0)
})
