import { randomBytes } from 'node:crypto'
import { expect, test } from 'vitest'
import { decryptSecret, encryptSecret, loadSecretsKey } from '../src/secrets/crypto'

test('encrypt/decrypt round-trips with the same AAD', () => {
  const key = randomBytes(32)
  const rec = encryptSecret(key, 7, 'oag-pat', 'abc')
  expect(decryptSecret(key, 7, 'oag-pat', rec)).toBe('abc')
  // 同一个明文每次加密的 nonce 都不同（不做缓存、不复用）。
  expect(encryptSecret(key, 7, 'oag-pat', 'abc').nonce.equals(rec.nonce)).toBe(false)
})

test('AAD binds ciphertext to user and kind', () => {
  const key = randomBytes(32)
  const rec = encryptSecret(key, 7, 'oag-pat', 'abc')
  expect(() => decryptSecret(key, 8, 'oag-pat', rec)).toThrow()
  expect(() => decryptSecret(key, 7, 'mail-authcode', rec)).toThrow()
})

test('tampered ciphertext or tag is rejected', () => {
  const key = randomBytes(32)
  const rec = encryptSecret(key, 7, 'gitlab-pat', 'glpat-xyz')
  expect(() =>
    decryptSecret(key, 7, 'gitlab-pat', { ...rec, ciphertext: Buffer.from('zz') }),
  ).toThrow()
  expect(() =>
    decryptSecret(key, 7, 'gitlab-pat', { ...rec, tag: Buffer.alloc(16) }),
  ).toThrow()
  expect(() => decryptSecret(randomBytes(32), 7, 'gitlab-pat', rec)).toThrow()
})

test('loadSecretsKey accepts a base64 32-byte key', () => {
  const raw = randomBytes(32)
  expect(loadSecretsKey({ HA_SECRETS_KEY: raw.toString('base64') })?.equals(raw)).toBe(true)
})

test('loadSecretsKey rejects missing or malformed values', () => {
  expect(loadSecretsKey({ HA_SECRETS_KEY: 'not-base64' })).toBeNull()
  expect(loadSecretsKey({})).toBeNull()
  expect(loadSecretsKey({ HA_SECRETS_KEY: '' })).toBeNull()
  // 长度不对的 base64（16 字节）也不能当主密钥用。
  expect(loadSecretsKey({ HA_SECRETS_KEY: randomBytes(16).toString('base64') })).toBeNull()
})
