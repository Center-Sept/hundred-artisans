import { createHash, randomBytes } from 'node:crypto'
import type { Database } from 'better-sqlite3'
import type { SessionSummary } from '@hundred-artisans/shared'

const DEFAULT_TTL_MS = 8 * 60 * 60 * 1000
/** Length of the public session id shown in the UI (prefix of the token hash). */
const PUBLIC_ID_LENGTH = 12

interface SessionRow {
  user_id: number
  status: string
  expires_at: string
  mfa_pending: number
}

interface StoredSessionRow {
  id: string
  created_at: string
  last_seen_at: string
  expires_at: string
  ip: string | null
  user_agent: string | null
}

export interface ValidatedSession {
  userId: number
  sessionId: string
  /** True when the session may only be used to finish MFA enrollment. */
  mfaPending: boolean
}

/** Login sessions keyed by sha256(token); raw tokens never touch the database. */
export class SessionStore {
  readonly #db: Database
  readonly #ttlMs: number
  readonly #now: () => Date

  constructor(db: Database, ttlMs = DEFAULT_TTL_MS, now: () => Date = () => new Date()) {
    this.#db = db
    this.#ttlMs = ttlMs
    this.#now = now
  }

  #hash(token: string): string {
    return createHash('sha256').update(token).digest('hex')
  }

  #expiry(now: Date): string {
    return new Date(now.getTime() + this.#ttlMs).toISOString()
  }

  /** Creates a session and returns the raw token; only its hash is stored. */
  create(
    userId: number,
    meta: { ip?: string; userAgent?: string } = {},
    options: { mfaPending?: boolean } = {},
  ): string {
    const token = randomBytes(32).toString('base64url')
    const now = this.#now()
    this.#db
      .prepare(
        `insert into login_sessions (id, user_id, created_at, last_seen_at, expires_at, ip, user_agent, mfa_pending)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.#hash(token),
        userId,
        now.toISOString(),
        now.toISOString(),
        this.#expiry(now),
        meta.ip ?? null,
        meta.userAgent ?? null,
        options.mfaPending === true ? 1 : 0,
      )
    return token
  }

  /**
   * Resolves a token to its session. Expired sessions and sessions of disabled
   * users are deleted and rejected. Valid sessions slide their expiry to now + ttl.
   */
  validate(token: string): ValidatedSession | null {
    const sessionId = this.#hash(token)
    const row = this.#db
      .prepare(
        `select s.user_id, u.status, s.expires_at, s.mfa_pending
         from login_sessions s join users u on u.id = s.user_id
         where s.id = ?`,
      )
      .get(sessionId) as SessionRow | undefined

    if (row === undefined) return null
    const now = this.#now()

    if (Date.parse(row.expires_at) <= now.getTime() || row.status !== 'active') {
      this.#db.prepare('delete from login_sessions where id = ?').run(sessionId)
      return null
    }

    this.#db
      .prepare('update login_sessions set last_seen_at = ?, expires_at = ? where id = ?')
      .run(now.toISOString(), this.#expiry(now), sessionId)
    return { userId: row.user_id, sessionId, mfaPending: row.mfa_pending === 1 }
  }

  /** Slides a session's expiry without resolving it; no-op for unknown tokens. */
  touch(token: string): void {
    const now = this.#now()
    this.#db
      .prepare('update login_sessions set last_seen_at = ?, expires_at = ? where id = ?')
      .run(now.toISOString(), this.#expiry(now), this.#hash(token))
  }

  revoke(token: string): void {
    this.#db.prepare('delete from login_sessions where id = ?').run(this.#hash(token))
  }

  revokeAllForUser(userId: number): void {
    this.#db.prepare('delete from login_sessions where user_id = ?').run(userId)
  }

  /** Lifts the enrollment-only restriction once MFA confirmation succeeds. */
  clearMfaPending(sessionId: string): void {
    this.#db.prepare('update login_sessions set mfa_pending = 0 where id = ?').run(sessionId)
  }

  /** Lists a user's unexpired sessions, newest activity first, with short ids. */
  list(userId: number, currentToken?: string): SessionSummary[] {
    const now = this.#now()
    // Listing is a natural place to drop rows that can never validate again.
    this.#db
      .prepare('delete from login_sessions where user_id = ? and expires_at <= ?')
      .run(userId, now.toISOString())

    const currentId = currentToken === undefined ? null : this.#hash(currentToken)
    const rows = this.#db
      .prepare(
        `select id, created_at, last_seen_at, expires_at, ip, user_agent
         from login_sessions where user_id = ? order by last_seen_at desc`,
      )
      .all(userId) as StoredSessionRow[]

    return rows.map((row) => ({
      id: row.id.slice(0, PUBLIC_ID_LENGTH),
      current: row.id === currentId,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      expiresAt: row.expires_at,
      ip: row.ip,
      userAgent: row.user_agent,
    }))
  }

  /**
   * Revokes one of the user's sessions by public id prefix. A prefix that
   * matches no row or more than one row is refused (returns false).
   */
  revokeOne(userId: number, idPrefix: string): boolean {
    if (!/^[0-9a-f]{8,64}$/.test(idPrefix)) return false
    const matches = this.#db
      .prepare('select id from login_sessions where user_id = ? and id like ?')
      .all(userId, `${idPrefix}%`) as { id: string }[]
    if (matches.length !== 1) return false
    const info = this.#db
      .prepare('delete from login_sessions where id = ? and user_id = ?')
      .run(matches[0]!.id, userId)
    return info.changes === 1
  }

  /** Revokes every session of the user except the caller's; returns the count. */
  revokeOthers(userId: number, currentToken: string): number {
    const info = this.#db
      .prepare('delete from login_sessions where user_id = ? and id != ?')
      .run(userId, this.#hash(currentToken))
    return info.changes
  }
}
