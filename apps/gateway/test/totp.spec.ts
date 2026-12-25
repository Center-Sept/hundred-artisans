import { expect, test } from 'vitest'
import {
  base32Decode,
  base32Encode,
  generateTotpSecret,
  hotp,
  otpauthUri,
  verifyTotp,
} from '../src/auth/totp'

// RFC 6238 Appendix B, SHA-1 seed "12345678901234567890".
const RFC_SECRET = base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')

test('base32 encode/decode round-trips arbitrary bytes', () => {
  for (const text of ['f', 'fo', 'foo', 'foobar', '12345678901234567890']) {
    const encoded = base32Encode(Buffer.from(text, 'utf8'))
    expect(base32Decode(encoded).toString('utf8')).toBe(text)
  }
  // An empty secret is invalid, never "an empty key".
  expect(() => base32Decode('')).toThrow('empty base32 input')
})

test('generateTotpSecret is 32 base32 chars (160 bits)', () => {
  const secret = generateTotpSecret()
  expect(secret).toMatch(/^[A-Z2-7]{32}$/)
  expect(base32Decode(secret).length).toBe(20)
  expect(generateTotpSecret()).not.toBe(secret)
})

test('RFC 6238 SHA-1 test vectors (8 digits)', () => {
  const vectors: Array<[number, string]> = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ]
  for (const [seconds, expected] of vectors) {
    expect(hotp(RFC_SECRET, Math.floor(seconds / 30), 8)).toBe(expected)
  }
})

test('verifyTotp accepts the current 6-digit code and reports its step', () => {
  const nowMs = 59_000
  const step = Math.floor(nowMs / 30_000)
  const code = hotp(RFC_SECRET, step)
  expect(code).toBe('287082')
  expect(verifyTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', code, { nowMs })).toEqual({
    ok: true,
    step,
  })
})

test('verifyTotp tolerates one adjacent step for clock drift', () => {
  const nowMs = 100 * 30_000
  const previous = hotp(RFC_SECRET, 99)
  const next = hotp(RFC_SECRET, 101)
  expect(verifyTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', previous, { nowMs }).ok).toBe(true)
  expect(verifyTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', next, { nowMs }).ok).toBe(true)
  const far = hotp(RFC_SECRET, 97)
  expect(verifyTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', far, { nowMs }).ok).toBe(false)
})

test('verifyTotp rejects replay at or below the last accepted step', () => {
  const nowMs = 100 * 30_000
  const code = hotp(RFC_SECRET, 100)
  expect(
    verifyTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', code, { nowMs, minStep: 100 }).ok,
  ).toBe(false)
  expect(
    verifyTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', code, { nowMs, minStep: 99 }).ok,
  ).toBe(true)
})

test('verifyTotp rejects malformed codes and secrets', () => {
  expect(verifyTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', '12345', { nowMs: 0 }).ok).toBe(false)
  expect(verifyTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 'abcdef', { nowMs: 0 }).ok).toBe(false)
  expect(verifyTotp('not-base32!', '123456', { nowMs: 0 }).ok).toBe(false)
})

test('otpauthUri carries issuer, account and standard parameters', () => {
  const uri = otpauthUri({ secret: 'ABC234', account: 'alice', issuer: '百工' })
  const url = new URL(uri)
  expect(url.protocol).toBe('otpauth:')
  expect(url.host).toBe('totp')
  expect(decodeURIComponent(url.pathname)).toBe('/百工:alice')
  expect(url.searchParams.get('secret')).toBe('ABC234')
  expect(url.searchParams.get('issuer')).toBe('百工')
  expect(url.searchParams.get('algorithm')).toBe('SHA1')
  expect(url.searchParams.get('digits')).toBe('6')
  expect(url.searchParams.get('period')).toBe('30')
})
