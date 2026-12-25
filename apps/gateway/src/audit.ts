import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { Database } from 'better-sqlite3'
import {
  SENSITIVE_KEY_PATTERN,
  containsInlineCredential,
  isPiiKey,
  maskDeep,
  maskPiiValue,
  type DataScope,
} from '@hundred-artisans/shared'
import { currentRequestContext } from './request-context.js'
import { auditScopePredicate } from './authz/data-scope.js'

/** A single append-only audit record as returned to callers. */
export interface AuditEvent {
  id: number
  kind: string
  actorId: number | null
  target: string | null
  detail: Record<string, unknown>
  /** Client address captured from the request context, when available. */
  ip: string | null
  userAgent: string | null
  /** Correlation id shared with the structured request log (`x-request-id`). */
  requestId: string | null
  /** Sanitized snapshot of the subject before the change, when recorded. */
  before: Record<string, unknown> | null
  /** Sanitized snapshot of the subject after the change, when recorded. */
  after: Record<string, unknown> | null
  createdAt: string
}

export interface AuditRecordInput {
  kind: string
  /** Null for system-initiated events; otherwise the acting user's id. */
  actorId: number | null
  /** Human-readable subject of the action (usually a username or role name). */
  target?: string
  /** Structured context; secret-looking keys are stripped before storage. */
  detail?: Record<string, unknown>
  /**
   * Sanitized before/after snapshots for configuration changes. Values run
   * through the same key/value redaction as `detail`, so credentials never
   * reach the trail. Prefer small field-level objects over whole rows.
   */
  before?: Record<string, unknown>
  after?: Record<string, unknown>
  /** Explicit request metadata; defaults come from the AsyncLocalStorage context. */
  ip?: string | null
  userAgent?: string | null
  requestId?: string | null
}

export interface AuditOptions {
  /**
   * HMAC key material for the tamper-evident chain. When omitted the chain is
   * a plain SHA-256 chain: it detects accidental/lazy edits, but not an
   * attacker who can rewrite the database. Production should configure
   * `HA_AUDIT_HMAC_KEY` (or the secrets master key it can derive from).
   */
  hmacKey?: Buffer | string
}

interface AuditRow {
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
}

/** Chain-relevant columns, loaded raw so the hash can be recomputed. */
interface ChainedRow extends AuditRow {
  prev_hash: string | null
  hash: string | null
  key_id: string | null
}

/** Optional equality/range filters applied to audit listings. */
export interface AuditListFilters {
  /** Exact match on the event kind (e.g. `user.create`). */
  kind?: string
  /** `null` selects system events (actor_id IS NULL); a number matches that actor. */
  actor?: number | null
  /**
   * Inclusive lower bound on `created_at`, as an ISO-8601 UTC timestamp. Rows
   * are stored via `Date#toISOString()`, so string comparison is chronological.
   */
  from?: string
  /** Inclusive upper bound on `created_at`, in the same format as {@link from}. */
  to?: string
  /**
   * 只看该项目的成员产生的事件。与 `scope` 取交集，调用方必须先确认主体
   * 是该项目成员；用于 Open API 的 `?scope=project&projectId=` 精确收窄。
   */
  projectId?: number
  /**
   * PDP 数据范围过滤：`all` 不加条件；`self` 只看本人；`project` 看同项目
   * 成员产生的事件；`org` 在组织模型落地前恒为假。缺省视为 `all`——
   * 管理接口的「是否允许全量」由路由层的统一授权先行判定。
   */
  scope?: { scope: DataScope; subjectId: number }
}

/** Result of walking the hash chain. */
export interface AuditVerifyResult {
  ok: boolean
  /** Number of chained rows checked (excludes pre-chain history and archives). */
  checked: number
  firstId: number | null
  lastId: number | null
  /** Chain head recorded in `audit_chain_state`. */
  head: { id: number; hash: string }
  /** First failing row (or null when the head itself disagrees). */
  error?: { id: number | null; reason: string }
}

/** Chain head and archive cursor used by the archive CLI. */
export interface AuditChainState {
  chainStartId: number
  archivedUntilId: number
  archivedUntilHash: string
  lastId: number
  lastHash: string
  keyId: string
  /** HMAC over the cursor fields (007); '' = not seeded by a keyed write yet. */
  stateMac: string
}

/** Current chain algorithm ids stored per row. */
export const AUDIT_KEY_HMAC = 'hmac-sha256'
export const AUDIT_KEY_SHA = 'sha256'

const HASH_VERSION = 'v1'
const STATE_MAC_VERSION = 'state-v1'

/** Keys whose values must never reach the audit trail. Matching is case
 * insensitive and covers the common spellings of credentials, session
 * material and tokens. Values are dropped rather than redacted so the key
 * itself (and therefore the word) does not appear in stored JSON either.
 * The pattern is shared with the API/CSV serialization layer. */
const SENSITIVE_KEY = SENSITIVE_KEY_PATTERN

/** Placeholder that replaces a value found to contain credentials. */
const REDACTED = '[redacted]'

/** Marker used for values that exceed the depth or size limits. */
const TRUNCATED = '[truncated]'

/** Deepest detail nesting that is preserved; deeper values become TRUNCATED. */
const MAX_DEPTH = 8

/** Largest serialized detail payload; larger details are replaced wholesale. */
const MAX_DETAIL_BYTES = 32 * 1024

/** Longest string inspected by redaction; longer strings are truncated fast. */
const MAX_REDACT_INPUT = 8 * 1024

/** Upper bound for a single audit listing page. */
const MAX_LIST_LIMIT = 500

/** Caps for request metadata, applied before storage. */
const MAX_IP_CHARS = 64
const MAX_UA_CHARS = 256
const MAX_REQUEST_ID_CHARS = 128

/** True for object literals only (not arrays, Date, Map, class instances, ...). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value) as object | null
  return prototype === Object.prototype || prototype === null
}

/**
 * Redacts a string that carries credentials inline: Authorization headers,
 * bearer tokens, URLs with credential-bearing query parameters, and URLs
 * whose userinfo section carries a credential. The pattern set is shared
 * with the API/CSV serialization layer.
 */
function redactString(value: string): string {
  // Bound regex work regardless of input size; oversized strings are
  // truncated rather than inspected.
  if (value.length > MAX_REDACT_INPUT) return TRUNCATED
  if (containsInlineCredential(value)) {
    return REDACTED
  }
  return value
}

/** Clamps a pagination argument into a sane, non-negative integer. */
function clampCount(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(Math.max(Math.floor(value), 0), max)
}

/**
 * Builds the shared WHERE clause for audit reads. Every value is bound as a
 * statement parameter; callers only choose which predicates to include.
 */
function auditWhere(filters: AuditListFilters): {
  sql: string
  params: Array<string | number>
} {
  const conditions: string[] = []
  const params: Array<string | number> = []

  if (filters.kind !== undefined) {
    conditions.push('kind = ?')
    params.push(filters.kind)
  }
  if (filters.actor === null) {
    conditions.push('actor_id is null')
  } else if (filters.actor !== undefined) {
    conditions.push('actor_id = ?')
    params.push(filters.actor)
  }
  if (filters.from !== undefined) {
    conditions.push('created_at >= ?')
    params.push(filters.from)
  }
  if (filters.to !== undefined) {
    conditions.push('created_at <= ?')
    params.push(filters.to)
  }
  if (filters.projectId !== undefined) {
    conditions.push('actor_id in (select user_id from project_members where project_id = ?)')
    params.push(filters.projectId)
  }
  if (filters.scope !== undefined) {
    const predicate = auditScopePredicate(filters.scope.scope, filters.scope.subjectId)
    if (predicate !== null) {
      conditions.push(predicate.sql)
      params.push(...predicate.params)
    }
  }

  return {
    sql: conditions.length === 0 ? '' : ` where ${conditions.join(' and ')}`,
    params,
  }
}

/** Parses stored detail JSON, falling back to an empty object when corrupt. */
function parseDetail(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) return {}
    // 读取时再跑一遍统一脱敏：覆盖写入规则生效前落库的历史事件。
    const masked = maskDeep(parsed)
    return isPlainObject(masked) ? masked : {}
  } catch {
    return {}
  }
}

/** Parses an optional before/after snapshot; null when absent or corrupt. */
function parseSnapshot(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) return null
    const masked = maskDeep(parsed)
    return isPlainObject(masked) ? masked : null
  } catch {
    return null
  }
}

interface SanitizeState {
  /** Approximate serialized bytes still allowed during traversal. */
  remaining: number
  /** Set once the budget is exhausted; remaining work is skipped immediately. */
  overflow: boolean
}

/** Charges the traversal budget; returns false once it is exhausted. */
function spend(state: SanitizeState, amount: number): boolean {
  state.remaining -= amount
  if (state.remaining >= 0) return true
  state.overflow = true
  return false
}

/**
 * Sanitizes a detail value while charging a traversal budget: drops sensitive
 * keys, redacts credential-shaped strings, recurses into arrays and plain
 * objects only, converts everything else to a redacted string, and truncates
 * beyond the depth limit. Once the budget is exhausted it stops descending,
 * so oversized attacker-influenced detail cannot exhaust the stack or heap.
 */
function sanitize(value: unknown, state: SanitizeState, depth: number): unknown {
  if (depth > MAX_DEPTH || state.overflow) return TRUNCATED

  if (typeof value === 'string') {
    return spend(state, value.length + 2) ? redactString(value) : TRUNCATED
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return spend(state, 8) ? value : TRUNCATED
  }
  if (Array.isArray(value)) {
    if (!spend(state, 2)) return TRUNCATED
    const cleaned: unknown[] = []
    for (const child of value) {
      if (state.overflow) break
      cleaned.push(sanitize(child, state, depth + 1))
    }
    return cleaned
  }
  if (isPlainObject(value)) {
    if (!spend(state, 2)) return TRUNCATED
    const cleaned: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) {
      if (state.overflow) break
      if (SENSITIVE_KEY.test(key)) continue
      if (!spend(state, key.length + 2)) break
      // 个人信息字段保留键、值打码（邮箱/手机号/工号），与导出/CSV 共用规则。
      cleaned[key] = isPiiKey(key)
        ? maskPiiValue(key, child)
        : sanitize(child, state, depth + 1)
    }
    return cleaned
  }

  // Functions, symbols, BigInt, Date, Map, class instances, ...
  let asString: string
  try {
    asString = String(value)
  } catch {
    asString = '[object]'
  }
  return spend(state, asString.length + 2) ? redactString(asString) : TRUNCATED
}

function sanitizeDetail(
  detail: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (detail === undefined || detail === null) return {}
  const state: SanitizeState = { remaining: MAX_DETAIL_BYTES, overflow: false }
  const cleaned = sanitize(detail, state, 0)
  if (state.overflow || !isPlainObject(cleaned)) {
    return { truncated: TRUNCATED }
  }
  return cleaned
}

/** Sanitizes a free-form target with the same string redaction as detail values. */
function sanitizeTarget(target: string | undefined): string | null {
  if (target === undefined) return null
  return redactString(target)
}

/**
 * Caps and normalizes request metadata (IP / User-Agent / request id): control
 * characters are removed and the value is bounded so a hostile header cannot
 * bloat the trail. Values are not redacted — they are identifiers, not secrets.
 */
function sanitizeMeta(value: string | null | undefined, maxChars: number): string | null {
  if (value === null || value === undefined) return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '')
  if (cleaned === '') return null
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned
}

/** Serializes sanitized detail, replacing an oversized payload with a marker. */
function serializeDetail(detail: Record<string, unknown>): string {
  let json: string
  try {
    json = JSON.stringify(detail)
  } catch {
    return JSON.stringify({ truncated: TRUNCATED })
  }
  if (Buffer.byteLength(json, 'utf8') > MAX_DETAIL_BYTES) {
    return JSON.stringify({ truncated: TRUNCATED })
  }
  return json
}

/** Normalizes key material to 32 bytes; arbitrary input lengths are allowed. */
function normalizeKeyMaterial(raw: Buffer | string): Buffer {
  return createHash('sha256').update(raw).digest()
}

/**
 * Resolves the audit chain key from the environment:
 * 1. `HA_AUDIT_HMAC_KEY` — dedicated key (single line, any length);
 * 2. otherwise derive from the secrets master key (`HA_SECRETS_KEY`,
 *    64 hex chars) with domain separation, so backups with a configured
 *    secrets key still chain under HMAC;
 * 3. otherwise undefined → plain SHA-256 chain (documented limitation).
 */
export function resolveAuditKeyFromEnv(env: NodeJS.ProcessEnv): Buffer | undefined {
  const explicit = env.HA_AUDIT_HMAC_KEY
  if (explicit !== undefined && explicit !== '') return normalizeKeyMaterial(explicit)
  const secrets = env.HA_SECRETS_KEY
  if (secrets !== undefined && /^[0-9a-f]{64}$/i.test(secrets)) {
    return normalizeKeyMaterial(`hundred-artisans-audit-chain-v1:${secrets.toLowerCase()}`)
  }
  return undefined
}

/**
 * Canonical serialization of a row for hashing. An array is used instead of an
 * object so property order cannot change the digest; `prev_hash` is mixed in
 * separately, binding each row to its predecessor.
 */
function canonicalRow(row: {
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
  createdAt: string
}): string {
  return JSON.stringify([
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
}

/** Computes one link's hash: `H(v1 || prevHash || canonicalRow(row))`. */
function computeRowHash(
  keyId: string,
  hmacKey: Buffer | undefined,
  prevHash: string,
  canonical: string,
): string {
  const payload = `${HASH_VERSION}\n${prevHash}\n${canonical}`
  if (keyId === AUDIT_KEY_HMAC) {
    if (hmacKey === undefined) throw new Error('audit hmac key missing')
    return createHmac('sha256', hmacKey).update(payload).digest('hex')
  }
  return createHash('sha256').update(payload).digest('hex')
}

/** Constant-time comparison for two equal-length hex digests. */
function digestEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex')
  const right = Buffer.from(b, 'hex')
  if (left.length === 0 || left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/**
 * HMAC over the chain-state cursors. The cursors are database-mutable, so a
 * DB-only attacker without the key could otherwise delete the live rows and
 * point `last_*` / `archived_*` at each other to make an empty (or rolled
 * back) chain verify. Binding all five fields also catches truncation done by
 * moving the recorded head backwards. Seeded by the first keyed write.
 */
function computeStateMac(
  hmacKey: Buffer,
  state: Pick<
    AuditChainState,
    'chainStartId' | 'lastId' | 'lastHash' | 'archivedUntilId' | 'archivedUntilHash'
  >,
): string {
  const canonical = JSON.stringify([
    state.chainStartId,
    state.lastId,
    state.lastHash,
    state.archivedUntilId,
    state.archivedUntilHash,
  ])
  return createHmac('sha256', hmacKey).update(`${STATE_MAC_VERSION}\n${canonical}`).digest('hex')
}

/** True when the cursors look like a database that never chained anything. */
function isPristineState(state: AuditChainState): boolean {
  return (
    state.chainStartId === 0 &&
    state.archivedUntilId === 0 &&
    state.lastId === 0 &&
    state.lastHash === ''
  )
}

/**
 * Append-only audit trail backed by the `audit_events` table. Writes never
 * update or delete rows; reads return newest first.
 *
 * Since migration 006 every post-migration row carries `prev_hash`/`hash`
 * (optionally HMAC-keyed) so a tampered row, deleted row or rewritten chain
 * head is detectable. Pre-migration rows stay untouched and are skipped by
 * {@link verify}; archived prefixes are recorded in `audit_chain_state`.
 */
export class AuditLog {
  readonly #db: Database
  readonly #now: () => Date
  readonly #hmacKey: Buffer | undefined
  readonly #keyId: string

  constructor(db: Database, now: () => Date = () => new Date(), options: AuditOptions = {}) {
    this.#db = db
    this.#now = now
    this.#hmacKey =
      options.hmacKey === undefined ? undefined : normalizeKeyMaterial(options.hmacKey)
    this.#keyId = this.#hmacKey === undefined ? AUDIT_KEY_SHA : AUDIT_KEY_HMAC
  }

  /** Current chain head / archive cursor from `audit_chain_state`. */
  chainState(): AuditChainState {
    const row = this.#db
      .prepare(
        `select chain_start_id, archived_until_id, archived_until_hash, last_id, last_hash,
                key_id, state_mac
         from audit_chain_state where id = 1`,
      )
      .get() as
      | {
          chain_start_id: number
          archived_until_id: number
          archived_until_hash: string
          last_id: number
          last_hash: string
          key_id: string
          state_mac: string
        }
      | undefined
    if (row === undefined) {
      throw new Error('audit_chain_state missing: database was not migrated to 006-audit-chain')
    }
    return {
      chainStartId: row.chain_start_id,
      archivedUntilId: row.archived_until_id,
      archivedUntilHash: row.archived_until_hash,
      lastId: row.last_id,
      lastHash: row.last_hash,
      keyId: row.key_id,
      stateMac: row.state_mac,
    }
  }

  /**
   * Status of the persisted state MAC relative to the configured key.
   * `no-key` = this instance cannot judge (writes are refused when a MAC is
   * present); `pristine` = fresh database, the first write seeds the MAC;
   * `missing` = keyed chain that was never bootstrapped.
   */
  stateMacStatus(): 'valid' | 'pristine' | 'missing' | 'mismatch' | 'no-key' {
    const state = this.chainState()
    if (this.#hmacKey === undefined) return 'no-key'
    if (state.stateMac === '') return isPristineState(state) ? 'pristine' : 'missing'
    return digestEquals(computeStateMac(this.#hmacKey, state), state.stateMac)
      ? 'valid'
      : 'mismatch'
  }

  /** MAC to persist together with a cursor change ('' when unkeyed). */
  stateMacFor(state: AuditChainState): string {
    return this.#hmacKey === undefined ? '' : computeStateMac(this.#hmacKey, state)
  }

  /**
   * One-time operator bootstrap for enabling the key on an existing chain:
   * trusts the *current* cursors and seeds the state MAC. Callers gate this
   * behind an explicit flag (CLI `state-mac init --adopt-existing-chain`);
   * never use it to paper over a mismatch after an incident.
   */
  adoptStateMac(): {
    previous: 'valid' | 'missing' | 'mismatch'
    lastId: number
    lastHash: string
  } {
    if (this.#hmacKey === undefined) {
      throw new Error('audit hmac key missing: cannot adopt the chain state')
    }
    const state = this.chainState()
    const status = this.stateMacStatus()
    if (status === 'no-key') throw new Error('audit hmac key missing')
    const previous = status === 'pristine' ? 'missing' : status
    this.#db
      .prepare('update audit_chain_state set state_mac = ?, updated_at = ? where id = 1')
      .run(computeStateMac(this.#hmacKey, state), this.#now().toISOString())
    return { previous, lastId: state.lastId, lastHash: state.lastHash }
  }

  /**
   * A keyed writer must never extend a state whose MAC it cannot verify (the
   * next write would otherwise re-sign forged cursors); an unkeyed writer
   * must never erase a seeded MAC. Implicit seeding happens only on a
   * pristine database — anything else needs `state-mac init`.
   */
  #assertWritableState(state: AuditChainState): void {
    if (this.#hmacKey !== undefined) {
      if (state.stateMac === '') {
        if (!isPristineState(state)) {
          throw new Error(
            'audit chain state has no state MAC (key enabled on an existing chain): ' +
              'run `audit state-mac init --adopt-existing-chain --yes-really` once',
          )
        }
        return
      }
      if (!digestEquals(computeStateMac(this.#hmacKey, state), state.stateMac)) {
        throw new Error(
          'audit chain state MAC mismatch — refusing to append (state tampered or wrong key)',
        )
      }
      return
    }
    if (state.stateMac !== '') {
      throw new Error(
        'audit chain state is keyed (state MAC present); an unkeyed writer would downgrade it — ' +
          'configure the audit HMAC key',
      )
    }
  }

  record(event: AuditRecordInput): void {
    const context = currentRequestContext()
    const detailJson = serializeDetail(sanitizeDetail(event.detail))
    const beforeJson =
      event.before === undefined ? null : serializeDetail(sanitizeDetail(event.before))
    const afterJson =
      event.after === undefined ? null : serializeDetail(sanitizeDetail(event.after))
    const target = sanitizeTarget(event.target)
    const ip = sanitizeMeta(event.ip ?? context?.ip, MAX_IP_CHARS)
    const userAgent = sanitizeMeta(event.userAgent ?? context?.userAgent, MAX_UA_CHARS)
    const requestId = sanitizeMeta(event.requestId ?? context?.requestId, MAX_REQUEST_ID_CHARS)
    const createdAt = this.#now().toISOString()

    const write = this.#db.transaction(() => {
      const state = this.chainState()
      this.#assertWritableState(state)
      const info = this.#db
        .prepare(
          `insert into audit_events
             (kind, actor_id, target, detail_json, ip, user_agent, request_id,
              before_json, after_json, prev_hash, hash, key_id, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?, ?)`,
        )
        .run(
          event.kind,
          event.actorId,
          target,
          detailJson,
          ip,
          userAgent,
          requestId,
          beforeJson,
          afterJson,
          state.lastHash,
          this.#keyId,
          createdAt,
        )
      const id = Number(info.lastInsertRowid)
      const canonical = canonicalRow({
        id,
        kind: event.kind,
        actorId: event.actorId,
        target,
        detailJson,
        ip,
        userAgent,
        requestId,
        beforeJson,
        afterJson,
        createdAt,
      })
      const hash = computeRowHash(this.#keyId, this.#hmacKey, state.lastHash, canonical)
      this.#db.prepare('update audit_events set hash = ? where id = ?').run(hash, id)
      // Seed/refresh the state MAC in the same transaction as the head update:
      // this is the trust-on-first-use anchor for every later verification.
      const stateMac =
        this.#hmacKey === undefined
          ? ''
          : computeStateMac(this.#hmacKey, {
              chainStartId: state.chainStartId,
              lastId: id,
              lastHash: hash,
              archivedUntilId: state.archivedUntilId,
              archivedUntilHash: state.archivedUntilHash,
            })
      this.#db
        .prepare(
          `update audit_chain_state
           set last_id = ?, last_hash = ?, key_id = ?, state_mac = ?, updated_at = ?
           where id = 1`,
        )
        .run(id, hash, this.#keyId, stateMac, createdAt)
    })
    // Immediate: serializes writers across connections/processes (gateway vs CLI)
    // so two records cannot read the same chain head and fork the chain.
    write.immediate()
  }

  /**
   * Walks the whole chain and recomputes every hash. Returns the first failing
   * row (tampered value → `hash_mismatch`; deleted/reordered row →
   * `chain_link_mismatch`; truncated tail → head disagreement) or the number
   * of verified links. Pre-chain history and archived prefixes are skipped.
   */
  verify(): AuditVerifyResult {
    const state = this.chainState()
    const rows = this.#db
      .prepare(
        `select id, kind, actor_id, target, detail_json, ip, user_agent, request_id,
                before_json, after_json, prev_hash, hash, key_id, created_at
         from audit_events where id > ? order by id`,
      )
      .all(state.chainStartId) as ChainedRow[]

    let expectedPrev =
      state.archivedUntilId > state.chainStartId ? state.archivedUntilHash : ''
    let checked = 0
    let firstId: number | null = null
    let lastId: number | null = null
    // With a key configured, the verifier must not let a row's own `key_id`
    // choose a weaker algorithm: an attacker with database write access but
    // without the key could relabel rows `sha256` and recompute the chain with
    // plain SHA-256 (algorithm downgrade). Rules in keyed mode:
    // - a SHA-256 row after the first HMAC row is a downgrade → fail;
    // - a non-empty chain with no HMAC row at all is unauthenticated → fail
    //   (rows written before the key was configured form a legacy prefix that
    //   must end with the first keyed write).
    let seenHmac = false

    for (const row of rows) {
      if (row.id <= state.archivedUntilId) {
        return this.#fail(checked, firstId, lastId, state, row.id, 'archived_row_present')
      }
      if (row.hash === null || row.prev_hash === null || row.key_id === null) {
        return this.#fail(checked, firstId, lastId, state, row.id, 'unchained_row')
      }
      if (row.key_id !== AUDIT_KEY_HMAC && row.key_id !== AUDIT_KEY_SHA) {
        return this.#fail(checked, firstId, lastId, state, row.id, 'unknown_key_id')
      }
      if (row.key_id === AUDIT_KEY_HMAC && this.#hmacKey === undefined) {
        return this.#fail(checked, firstId, lastId, state, row.id, 'missing_key')
      }
      if (this.#hmacKey !== undefined && row.key_id === AUDIT_KEY_SHA && seenHmac) {
        return this.#fail(checked, firstId, lastId, state, row.id, 'algorithm_downgrade')
      }
      if (row.key_id === AUDIT_KEY_HMAC) seenHmac = true
      if (row.prev_hash !== expectedPrev) {
        return this.#fail(checked, firstId, lastId, state, row.id, 'chain_link_mismatch')
      }
      const canonical = canonicalRow({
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
        createdAt: row.created_at,
      })
      const expected = computeRowHash(row.key_id, this.#hmacKey, row.prev_hash, canonical)
      if (!digestEquals(expected, row.hash)) {
        return this.#fail(checked, firstId, lastId, state, row.id, 'hash_mismatch')
      }
      expectedPrev = row.hash
      if (firstId === null) firstId = row.id
      lastId = row.id
      checked += 1
    }

    if (this.#hmacKey !== undefined && checked > 0 && !seenHmac) {
      return this.#fail(checked, firstId, lastId, state, null, 'no_keyed_rows')
    }

    // Authenticate the state cursors themselves. Without this, a DB-only
    // attacker without the key could delete the live range and point `last_*`
    // / `archived_*` at each other, so an empty (or rolled-back) chain passes.
    // Seeded by the first keyed write (trust on first use); an empty MAC once
    // anything was ever chained means the state was rewritten out-of-band.
    if (this.#hmacKey !== undefined) {
      if (state.stateMac === '') {
        if (state.lastId !== 0 || state.archivedUntilId !== 0 || state.chainStartId !== 0) {
          return this.#fail(checked, firstId, lastId, state, null, 'state_mac_missing')
        }
      } else if (!digestEquals(computeStateMac(this.#hmacKey, state), state.stateMac)) {
        return this.#fail(checked, firstId, lastId, state, null, 'state_mac_mismatch')
      }
    }

    const expectedHeadId =
      state.archivedUntilId > state.chainStartId ? state.archivedUntilId : state.chainStartId
    const expectedHeadHash =
      state.archivedUntilId > state.chainStartId ? state.archivedUntilHash : ''
    // Empty chain: the head is the migration/archive cursor ('' hash); with
    // rows, the head must equal the last verified hash.
    const headOk =
      state.lastId === (lastId ?? expectedHeadId) &&
      (lastId === null
        ? state.lastHash === expectedHeadHash
        : digestEquals(state.lastHash, expectedPrev))
    if (!headOk) {
      return this.#fail(checked, firstId, lastId, state, null, 'head_mismatch')
    }

    return {
      ok: true,
      checked,
      firstId,
      lastId,
      head: { id: state.lastId, hash: state.lastHash },
    }
  }

  #fail(
    checked: number,
    firstId: number | null,
    lastId: number | null,
    state: AuditChainState,
    errorId: number | null,
    reason: string,
  ): AuditVerifyResult {
    return {
      ok: false,
      checked,
      firstId,
      lastId,
      head: { id: state.lastId, hash: state.lastHash },
      error: { id: errorId, reason },
    }
  }

  /** Number of stored audit events matching the filters; used for pagination totals. */
  count(filters: AuditListFilters = {}): number {
    const where = auditWhere(filters)
    const row = this.#db
      .prepare(`select count(*) as count from audit_events${where.sql}`)
      .get(...where.params) as { count: number }
    return row.count
  }

  /**
   * Returns one page and its filtered total from a single read transaction, so
   * a concurrent append (e.g. the idle reaper writing via another connection)
   * cannot make `total` disagree with the page that was returned.
   */
  listPage(
    limit: number,
    offset: number,
    filters: AuditListFilters = {},
  ): { events: AuditEvent[]; total: number } {
    const read = this.#db.transaction(() => ({
      events: this.list(limit, offset, filters),
      total: this.count(filters),
    }))
    return read()
  }

  /** Returns one page of events matching the filters, newest first. */
  list(limit: number, offset: number, filters: AuditListFilters = {}): AuditEvent[] {
    const where = auditWhere(filters)
    const rows = this.#db
      .prepare(
        `select id, kind, actor_id, target, detail_json, ip, user_agent, request_id,
                before_json, after_json, created_at
         from audit_events${where.sql}
         order by id desc
         limit ? offset ?`,
      )
      .all(
        ...where.params,
        clampCount(limit, MAX_LIST_LIMIT),
        clampCount(offset, Number.MAX_SAFE_INTEGER),
      ) as AuditRow[]

    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      actorId: row.actor_id,
      target: row.target,
      detail: parseDetail(row.detail_json),
      ip: row.ip,
      userAgent: row.user_agent,
      requestId: row.request_id,
      before: parseSnapshot(row.before_json),
      after: parseSnapshot(row.after_json),
      createdAt: row.created_at,
    }))
  }
}
