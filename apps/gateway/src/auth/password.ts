import argon2 from 'argon2'

export class PasswordPolicyError extends Error {
  override name = 'PasswordPolicyError'

  constructor(message = 'password does not meet policy requirements') {
    super(message)
  }
}

/**
 * Password policy: at least 10 characters, containing at least one letter and
 * one digit. Throws PasswordPolicyError when violated. The message never
 * includes the plaintext password.
 */
export function assertPasswordPolicy(plain: string): void {
  if (plain.length < 10 || !/[A-Za-z]/.test(plain) || !/\d/.test(plain)) {
    throw new PasswordPolicyError()
  }
}

export function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, { type: argon2.argon2id })
}

export function verifyPassword(hash: string, plain: string): Promise<boolean> {
  return argon2.verify(hash, plain)
}
