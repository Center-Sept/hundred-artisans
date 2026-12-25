import { expect, test } from 'vitest'
import { assertPasswordPolicy, hashPassword, PasswordPolicyError, verifyPassword } from '../src/auth/password'

test('hash and verify', async () => {
  const h = await hashPassword('abc12345XY')
  expect(h).not.toContain('abc12345XY')
  expect(await verifyPassword(h, 'abc12345XY')).toBe(true)
  expect(await verifyPassword(h, 'wrong-pass1')).toBe(false)
})

test('policy requires length and letter+digit', () => {
  expect(() => assertPasswordPolicy('short1')).toThrowError(PasswordPolicyError)
  expect(() => assertPasswordPolicy('abcdefghij')).toThrowError(PasswordPolicyError)
  expect(() => assertPasswordPolicy('1234567890')).toThrowError(PasswordPolicyError)
  expect(() => assertPasswordPolicy('abcdefgh12')).not.toThrow()
})
