import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { Database } from 'better-sqlite3'
import { generateTotpSecret, otpauthUri, verifyTotp } from './totp.js'

/**
 * TOTP MFA storage and login challenges.
 *
 * Secrets are encrypted with a dedicated AES-256-GCM key derived from the
 * gateway's secrets master key (`HA_SECRETS_KEY`), with the userId bound
 * as AAD. Without a master key the whole feature is unavailable (`available`
 * is false) and endpoints fail closed — MFA is never silently downgraded.
 *
 * Recovery codes are stored as SHA-256 hashes, single use. Login challenges
 * (the 5-minute gap between a correct password and the TOTP prompt) only store
 * `sha256(token)` and are bound to the requesting IP.
 */

export const MFA_ISSUER = '百工'
const CHALLENGE_TTL_MS = 5 * 60 * 1000
const CHALLENGE_MAX_ATTEMPTS = 5
const RECOVERY_CODE_COUNT = 10
const RECOVERY_CODE_CHARS = 10
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export class MfaUnavailableError extends Error {}
export class MfaAlreadyEnabledError extends Error {}
export class MfaNotPendingError extends Error {}
export class MfaInvalidCodeError extends Error {}

export interface MfaStatusInfo {
  enabled: boolean
  confirmedAt: string | null
  recoveryCodesRemaining: number
}

export interface MfaChallenge {
  token: string
  expiresAt: string
}

/** 签发挑战的登录入口；本地密码与 LDAP 的挑战不能互相兑换。 */
export type MfaChallengeMethod = 'password' | 'ldap'

export interface MfaChallengeOptions {
  method?: MfaChallengeMethod
  /** LDAP 挑战绑定的身份源 id；本地密码挑战不设。 */
  providerId?: number
}

interface MfaRow {
  user_id: number
  secret_nonce: string
  secret_ciphertext: string
  secret_tag: string
  confirmed_at: string | null
  last_used_step: number
}

interface ChallengeRow {
  id: string
  user_id: number
  ip: string | null
  method: string
  provider_id: number | null
  expires_at: string
  attempts: number
  consumed_at: string | null
}

function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z2-7]/g, '')
}

function hashCode(code: string): string {
  return createHash('sha256').update(code).digest('hex')
}

/** `XXXXX-XXXXX`, 50 bits, from the base32 alphabet. */
function newRecoveryCode(): string {
  const raw = randomBytes(7)
  let chars = ''
  let bits = 0
  let value = 0
  for (const byte of raw) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5 && chars.length < RECOVERY_CODE_CHARS) {
      chars += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
    if (chars.length >= RECOVERY_CODE_CHARS) break
  }
  return `${chars.slice(0, 5)}-${chars.slice(5)}`
}

export class MfaStore {
  readonly #db: Database
  readonly #key: Buffer | null
  readonly #now: () => Date

  constructor(db: Database, masterKey: Buffer | null, now: () => Date = () => new Date()) {
    this.#db = db
    this.#now = now
    // Domain separation: this key can never decrypt personal credentials and
    // vice versa, even though both derive from the same master key.
    this.#key =
      masterKey === null
        ? null
        : createHash('sha256').update(masterKey).update('hundred-artisans-mfa-v1').digest()
  }

  get available(): boolean {
    return this.#key !== null
  }

  #requireKey(): Buffer {
    if (this.#key === null) throw new MfaUnavailableError()
    return this.#key
  }

  #encrypt(userId: number, secret: string): { nonce: string; ciphertext: string; tag: string } {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.#requireKey(), nonce)
    cipher.setAAD(Buffer.from(`${userId}:mfa-totp`))
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
    return {
      nonce: nonce.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
    }
  }

  #decrypt(userId: number, row: MfaRow): string {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.#requireKey(),
      Buffer.from(row.secret_nonce, 'base64'),
    )
    decipher.setAAD(Buffer.from(`${userId}:mfa-totp`))
    decipher.setAuthTag(Buffer.from(row.secret_tag, 'base64'))
    return Buffer.concat([
      decipher.update(Buffer.from(row.secret_ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8')
  }

  #row(userId: number): MfaRow | undefined {
    return this.#db
      .prepare(
        `select user_id, secret_nonce, secret_ciphertext, secret_tag, confirmed_at, last_used_step
         from user_mfa where user_id = ?`,
      )
      .get(userId) as MfaRow | undefined
  }

  status(userId: number): MfaStatusInfo {
    const row = this.#row(userId)
    const enabled = row !== undefined && row.confirmed_at !== null
    const remaining = enabled
      ? (
          this.#db
            .prepare(
              'select count(*) as c from mfa_recovery_codes where user_id = ? and used_at is null',
            )
            .get(userId) as { c: number }
        ).c
      : 0
    return {
      enabled,
      confirmedAt: enabled ? row!.confirmed_at : null,
      recoveryCodesRemaining: remaining,
    }
  }

  isEnabled(userId: number): boolean {
    return this.status(userId).enabled
  }

  /**
   * Starts (or restarts) enrollment: stores an unconfirmed secret and returns
   * it once with the otpauth URI. Nothing is trusted until `confirmEnrollment`.
   */
  beginEnrollment(userId: number, username: string): { secret: string; otpauthUri: string } {
    this.#requireKey()
    const existing = this.#row(userId)
    if (existing !== undefined && existing.confirmed_at !== null) {
      throw new MfaAlreadyEnabledError()
    }

    const secret = generateTotpSecret()
    const encrypted = this.#encrypt(userId, secret)
    const now = this.#now().toISOString()
    this.#db
      .prepare(
        `insert into user_mfa
           (user_id, secret_nonce, secret_ciphertext, secret_tag, confirmed_at, last_used_step, created_at, updated_at)
         values (?, ?, ?, ?, null, 0, ?, ?)
         on conflict(user_id) do update set
           secret_nonce = excluded.secret_nonce,
           secret_ciphertext = excluded.secret_ciphertext,
           secret_tag = excluded.secret_tag,
           confirmed_at = null,
           last_used_step = 0,
           updated_at = excluded.updated_at`,
      )
      .run(userId, encrypted.nonce, encrypted.ciphertext, encrypted.tag, now, now)

    return {
      secret,
      otpauthUri: otpauthUri({ secret, account: username, issuer: MFA_ISSUER }),
    }
  }

  /** Confirms the pending secret and returns the recovery codes exactly once. */
  confirmEnrollment(userId: number, code: string): string[] {
    const row = this.#row(userId)
    if (row === undefined || row.confirmed_at !== null) throw new MfaNotPendingError()

    const secret = this.#decrypt(userId, row)
    const result = verifyTotp(secret, code, { nowMs: this.#now().getTime() })
    if (!result.ok) throw new MfaInvalidCodeError()

    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => newRecoveryCode())
    const now = this.#now().toISOString()
    this.#db.transaction(() => {
      this.#db
        .prepare(
          'update user_mfa set confirmed_at = ?, last_used_step = ?, updated_at = ? where user_id = ?',
        )
        .run(now, result.step ?? 0, now, userId)
      this.#db.prepare('delete from mfa_recovery_codes where user_id = ?').run(userId)
      const insert = this.#db.prepare(
        'insert into mfa_recovery_codes (user_id, code_hash, created_at) values (?, ?, ?)',
      )
      for (const plain of codes) {
        insert.run(userId, hashCode(normalizeRecoveryCode(plain)), now)
      }
    })()
    return codes
  }

  /** Removes MFA entirely (disable or operator reset). */
  disable(userId: number): boolean {
    const existed = this.#row(userId) !== undefined
    this.#db.transaction(() => {
      this.#db.prepare('delete from user_mfa where user_id = ?').run(userId)
      this.#db.prepare('delete from mfa_recovery_codes where user_id = ?').run(userId)
    })()
    return existed
  }

  /** Login-time TOTP check; rejects replays below the last accepted step. */
  verifyLoginCode(userId: number, code: string): boolean {
    if (this.#key === null) return false
    const row = this.#row(userId)
    if (row === undefined || row.confirmed_at === null) return false

    let secret: string
    try {
      secret = this.#decrypt(userId, row)
    } catch {
      // A changed master key makes old secrets undecryptable: fail closed and
      // let the operator reset MFA instead of silently accepting a code.
      return false
    }
    const result = verifyTotp(secret, code, {
      nowMs: this.#now().getTime(),
      minStep: row.last_used_step,
    })
    if (!result.ok) return false

    this.#db
      .prepare('update user_mfa set last_used_step = ?, updated_at = ? where user_id = ?')
      .run(result.step ?? row.last_used_step, this.#now().toISOString(), userId)
    return true
  }

  /** One-time recovery code; the row is marked used in the same transaction. */
  verifyRecoveryCode(userId: number, code: string): boolean {
    const normalized = normalizeRecoveryCode(code)
    if (normalized.length !== RECOVERY_CODE_CHARS) return false
    const row = this.#db
      .prepare(
        'select id from mfa_recovery_codes where user_id = ? and code_hash = ? and used_at is null',
      )
      .get(userId, hashCode(normalized)) as { id: number } | undefined
    if (row === undefined) return false
    const info = this.#db
      .prepare('update mfa_recovery_codes set used_at = ? where id = ? and used_at is null')
      .run(this.#now().toISOString(), row.id)
    return info.changes === 1
  }

  /**
   * Creates a short-lived login challenge; only its hash is stored. The
   * issuing entry point is recorded so a challenge minted by one login route
   * can never be redeemed through the other.
   */
  createChallenge(
    userId: number,
    ip: string | null,
    options: MfaChallengeOptions = {},
  ): MfaChallenge {
    const token = randomBytes(32).toString('base64url')
    const now = this.#now()
    const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString()
    // Opportunistic cleanup keeps the table bounded without a background job.
    this.#db
      .prepare('delete from mfa_challenges where expires_at < ?')
      .run(new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString())
    this.#db
      .prepare(
        `insert into mfa_challenges
           (id, user_id, ip, method, provider_id, created_at, expires_at, attempts)
         values (?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        hashCode(token),
        userId,
        ip,
        options.method ?? 'password',
        options.providerId ?? null,
        now.toISOString(),
        expiresAt,
      )
    return { token, expiresAt }
  }

  /**
   * Runs `verify` against a live challenge. A failed check consumes one of the
   * five attempts; success marks the challenge used, so a token is single-use
   * even when the TOTP step would still be inside its window.
   */
  attemptChallenge(
    token: string,
    ip: string | null,
    verify: (userId: number) => boolean,
    options: MfaChallengeOptions = {},
  ): { ok: boolean; userId?: number; method?: MfaChallengeMethod; providerId?: number } {
    const id = hashCode(token)
    const row = this.#db
      .prepare(
        `select id, user_id, ip, method, provider_id, expires_at, attempts, consumed_at
         from mfa_challenges where id = ?`,
      )
      .get(id) as ChallengeRow | undefined

    if (row === undefined || row.consumed_at !== null) return { ok: false }
    const now = this.#now()
    if (Date.parse(row.expires_at) <= now.getTime()) return { ok: false }
    // IP binding: a challenge harvested from a different address is dead.
    if (row.ip !== null && ip !== null && row.ip !== ip) return { ok: false }

    // Entry-point binding: a mismatch is not a wrong code, so it neither
    // consumes an attempt nor reveals which entry point minted the token.
    const method: MfaChallengeMethod = row.method === 'ldap' ? 'ldap' : 'password'
    if (options.method !== undefined && options.method !== method) return { ok: false }
    if (options.providerId !== undefined && row.provider_id !== options.providerId) {
      return { ok: false }
    }

    let passed = false
    try {
      passed = verify(row.user_id)
    } catch {
      passed = false
    }

    if (passed) {
      this.#db
        .prepare('update mfa_challenges set consumed_at = ? where id = ?')
        .run(now.toISOString(), id)
      return {
        ok: true,
        userId: row.user_id,
        method,
        ...(row.provider_id === null ? {} : { providerId: row.provider_id }),
      }
    }

    const attempts = row.attempts + 1
    if (attempts >= CHALLENGE_MAX_ATTEMPTS) {
      this.#db.prepare('delete from mfa_challenges where id = ?').run(id)
    } else {
      this.#db.prepare('update mfa_challenges set attempts = ? where id = ?').run(attempts, id)
    }
    return { ok: false }
  }
}
