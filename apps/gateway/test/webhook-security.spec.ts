import { randomBytes } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import {
  checkWebhookUrl,
  decryptWebhookSecret,
  encryptWebhookSecret,
  generateWebhookSecret,
  isPublicAddress,
  signWebhookPayload,
} from '../src/webhooks/security'

const KEY = randomBytes(32)
const POLICY = { allowHttp: false, allowPrivate: false }

describe('webhook secret crypto', () => {
  test('generates a whsec_ secret with 32 bytes of entropy', () => {
    const secret = generateWebhookSecret()
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/)
    expect(generateWebhookSecret()).not.toBe(secret)
  })

  test('encrypts and decrypts with the subscription id as AAD', () => {
    const secret = generateWebhookSecret()
    const record = encryptWebhookSecret(KEY, 7, secret)
    expect(record.nonce).toHaveLength(12)
    expect(record.ciphertext.toString('utf8')).not.toContain(secret)
    expect(decryptWebhookSecret(KEY, 7, record)).toBe(secret)
  })

  test('refuses to decrypt under a different subscription id (AAD mismatch)', () => {
    const record = encryptWebhookSecret(KEY, 7, generateWebhookSecret())
    expect(() => decryptWebhookSecret(KEY, 8, record)).toThrow()
  })

  test('refuses to decrypt with the wrong key', () => {
    const record = encryptWebhookSecret(KEY, 7, generateWebhookSecret())
    expect(() => decryptWebhookSecret(randomBytes(32), 7, record)).toThrow()
  })

  test('signs t.body with HMAC-SHA256 (Stripe-style header)', () => {
    expect(signWebhookPayload('whsec_test', 1700000000, '{"a":1}')).toBe(
      't=1700000000,v1=38877139021993b830af32feea6e18a8da83eb2f6e49ee50bd9e4cf4ca4d3789',
    )
  })
})

describe('checkWebhookUrl', () => {
  test('accepts https URLs by default', () => {
    const result = checkWebhookUrl('https://hooks.example.com/dsh', POLICY)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.url.host).toBe('hooks.example.com')
  })

  test('rejects http unless explicitly allowed', () => {
    expect(checkWebhookUrl('http://hooks.example.com/x', POLICY)).toEqual({
      ok: false,
      reason: 'http_not_allowed',
    })
    expect(checkWebhookUrl('http://hooks.example.com/x', { allowHttp: true, allowPrivate: false }).ok).toBe(
      true,
    )
  })

  test('rejects userinfo, non-http schemes and malformed URLs', () => {
    expect(checkWebhookUrl('https://usr:pw@hooks.example.com/', POLICY)).toEqual({
      ok: false,
      reason: 'url_userinfo',
    })
    expect(checkWebhookUrl('ftp://hooks.example.com/', POLICY)).toEqual({
      ok: false,
      reason: 'unsupported_scheme',
    })
    expect(checkWebhookUrl('not a url', POLICY)).toEqual({ ok: false, reason: 'invalid_url' })
    expect(checkWebhookUrl('https://' + 'a'.repeat(2048), POLICY)).toEqual({
      ok: false,
      reason: 'invalid_url',
    })
  })
})

describe('isPublicAddress', () => {
  test('blocks loopback, private and reserved IPv4 ranges', () => {
    for (const address of [
      '0.0.0.0',
      '10.1.2.3',
      '127.0.0.1',
      '100.100.1.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '198.18.0.1',
      '224.0.0.1',
    ]) {
      expect(isPublicAddress(address), address).toBe(false)
    }
  })

  test('allows ordinary public IPv4 addresses', () => {
    for (const address of ['8.8.8.8', '203.0.114.10', '172.32.0.1', '192.169.0.1']) {
      expect(isPublicAddress(address), address).toBe(true)
    }
  })

  test('blocks loopback, ULA, link-local, multicast and documentation IPv6', () => {
    for (const address of ['::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1', '2001:db8::1']) {
      expect(isPublicAddress(address), address).toBe(false)
    }
  })

  test('applies the IPv4 rules to IPv4-mapped IPv6 addresses', () => {
    expect(isPublicAddress('::ffff:10.0.0.1')).toBe(false)
    expect(isPublicAddress('::ffff:8.8.8.8')).toBe(true)
  })
})
