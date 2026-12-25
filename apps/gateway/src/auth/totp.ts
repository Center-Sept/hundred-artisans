import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * RFC 6238 TOTP (SHA-1, 6 digits, 30 s) — the profile every mainstream
 * authenticator app (Google/Microsoft/Authy/1Password) supports by default.
 *
 * Implemented here instead of a dependency: it is ~80 lines, the RFC publishes
 * test vectors (see totp.spec.ts), and the offline delivery package must not
 * grow a supply-chain surface for it.
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const SECRET_BYTES = 20
const DIGITS = 6
const PERIOD_SECONDS = 30
const PERIOD_MS = PERIOD_SECONDS * 1000
/** Accept the adjacent steps for clock drift, like common server defaults. */
const DEFAULT_WINDOW_STEPS = 1

/** 160-bit secret in unpadded base32 (what authenticator apps accept). */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(SECRET_BYTES))
}

export function base32Encode(data: Buffer): string {
  let bits = 0
  let value = 0
  let output = ''
  for (const byte of data) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  return output
}

/** Decodes base32, ignoring spaces, dashes and `=`. Throws on foreign characters. */
export function base32Decode(input: string): Buffer {
  const normalized = input.toUpperCase().replace(/[\s=-]/g, '')
  if (normalized === '') throw new Error('empty base32 input')
  let bits = 0
  let value = 0
  const bytes: number[] = []
  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char)
    if (index === -1) throw new Error(`invalid base32 character: ${char}`)
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(bytes)
}

/** HOTP (RFC 4226) for one counter value, as a zero-padded string. */
export function hotp(secret: Buffer, counter: number, digits = DIGITS): string {
  const block = Buffer.alloc(8)
  block.writeBigUInt64BE(BigInt(counter))
  const mac = createHmac('sha1', secret).update(block).digest()
  const offset = mac[mac.length - 1]! & 0x0f
  const binary =
    (((mac[offset]! & 0x7f) << 24) |
      (mac[offset + 1]! << 16) |
      (mac[offset + 2]! << 8) |
      mac[offset + 3]!) >>>
    0
  return String(binary % 10 ** digits).padStart(digits, '0')
}

export interface TotpVerifyResult {
  ok: boolean
  /** The accepted step; callers store it to reject replays. */
  step?: number
}

export interface TotpVerifyOptions {
  /** Current time in ms; injectable for tests. */
  nowMs?: number
  /** Adjacent steps accepted on either side; defaults to 1. */
  window?: number
  /**
   * Reject steps at or below this value (the last accepted step), so a code
   * cannot be replayed inside its window.
   */
  minStep?: number
}

/** Verifies a 6-digit code in constant time against the accepted step window. */
export function verifyTotp(
  secret: string,
  code: string,
  options: TotpVerifyOptions = {},
): TotpVerifyResult {
  const normalized = code.replace(/\s+/g, '')
  if (!/^\d{6}$/.test(normalized)) return { ok: false }

  let key: Buffer
  try {
    key = base32Decode(secret)
  } catch {
    return { ok: false }
  }

  const currentStep = Math.floor((options.nowMs ?? Date.now()) / PERIOD_MS)
  const window = options.window ?? DEFAULT_WINDOW_STEPS
  const minStep = options.minStep ?? -1
  const presented = Buffer.from(normalized)
  for (let delta = -window; delta <= window; delta++) {
    const candidate = currentStep + delta
    if (candidate <= minStep) continue
    const expected = Buffer.from(hotp(key, candidate))
    if (expected.length === presented.length && timingSafeEqual(expected, presented)) {
      return { ok: true, step: candidate }
    }
  }
  return { ok: false }
}

/** `otpauth://totp/Issuer:account?secret=…` for manual entry in authenticator apps. */
export function otpauthUri(options: { secret: string; account: string; issuer: string }): string {
  const label = `${options.issuer}:${options.account}`
  const query = new URLSearchParams({
    secret: options.secret,
    issuer: options.issuer,
    algorithm: 'SHA1',
    digits: String(DIGITS),
    period: String(PERIOD_SECONDS),
  })
  return `otpauth://totp/${encodeURIComponent(label)}?${query.toString()}`
}
