import { Readable } from 'node:stream'
import { expect, test } from 'vitest'
import { openDb, migrate } from '../src/db'
import {
  BootstrapError,
  bootstrapAdmin,
  parseCliArgs,
  passwordSourceWarning,
  readPasswordFromStdin,
} from '../src/cli/bootstrap-admin'
import { verifyPassword } from '../src/auth/password'

// Deterministic fixtures that are guaranteed to satisfy the password policy.
const PW_A = ['Admin', 'Pass', '1'].join('')
const PW_B = ['Admin', 'Pass', '2'].join('')

test('creates admin role and user once', async () => {
  const db = openDb(':memory:'); migrate(db)
  const r1 = await bootstrapAdmin(db, { username: 'root', password: 'secret123A' })
  expect(r1.created).toBe(true)
  const r2 = await bootstrapAdmin(db, { username: 'root', password: 'secret123A' })
  expect(r2.created).toBe(false)
})

test('creates exactly one admin-kind role named 管理员 and assigns it to the user', async () => {
  const db = openDb(':memory:')
  migrate(db)
  await bootstrapAdmin(db, { username: 'alice', password: PW_A })
  await bootstrapAdmin(db, { username: 'bob', password: PW_B })

  const roles = db.prepare("select id, name, kind from roles where kind = 'admin'").all() as {
    id: number
    name: string
    kind: string
  }[]
  expect(roles).toHaveLength(1)
  expect(roles[0]?.name).toBe('管理员')

  const users = db
    .prepare(
      `select u.username, u.status, u.must_change_password, r.kind as role_kind
       from users u join roles r on r.id = u.role_id order by u.id`,
    )
    .all() as { username: string; status: string; must_change_password: number; role_kind: string }[]
  expect(users).toHaveLength(2)
  for (const user of users) {
    expect(user.status).toBe('active')
    expect(user.must_change_password).toBe(1)
    expect(user.role_kind).toBe('admin')
  }
})

test('reuses an existing admin-kind role', async () => {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id, parent_id, name, kind) values (7, null, '超级管理员', 'admin')").run()

  await bootstrapAdmin(db, { username: 'carol', password: PW_A })

  const roles = db.prepare("select id from roles where kind = 'admin'").all()
  expect(roles).toHaveLength(1)
  const user = db.prepare("select role_id from users where username = 'carol'").get() as {
    role_id: number
  }
  expect(user.role_id).toBe(7)
})

test('does not modify an existing user and stores a hashed password', async () => {
  const db = openDb(':memory:')
  migrate(db)
  await bootstrapAdmin(db, { username: 'root', password: PW_A })
  const before = db.prepare("select password_hash from users where username = 'root'").get() as {
    password_hash: string
  }

  const result = await bootstrapAdmin(db, { username: 'root', password: PW_B })
  expect(result.created).toBe(false)

  const after = db.prepare("select password_hash from users where username = 'root'").get() as {
    password_hash: string
  }
  expect(after.password_hash).toBe(before.password_hash)
  expect(after.password_hash).not.toBe(PW_A)
  expect(await verifyPassword(after.password_hash, PW_A)).toBe(true)
})

test('rejects a password that fails policy and a blank username', async () => {
  const db = openDb(':memory:')
  migrate(db)
  await expect(bootstrapAdmin(db, { username: 'root', password: 'short' })).rejects.toBeInstanceOf(
    BootstrapError,
  )
  await expect(bootstrapAdmin(db, { username: '   ', password: PW_A })).rejects.toBeInstanceOf(
    BootstrapError,
  )
  expect(db.prepare('select count(*) as count from users').get()).toEqual({ count: 0 })
})

test('parseCliArgs reads --flag value pairs', () => {
  const parsed = parseCliArgs(
    ['--username', 'root', '--password', PW_A, '--display-name', 'Root User'],
    {},
  )
  expect(parsed).toEqual({
    username: 'root',
    password: PW_A,
    displayName: 'Root User',
    passwordStdin: false,
    passwordSource: 'argv',
  })
})

test('parseCliArgs reads --flag=value forms', () => {
  const parsed = parseCliArgs([`--username=root`, `--password=${PW_A}`, '--display-name=Root'], {})
  expect(parsed).toEqual({
    username: 'root',
    password: PW_A,
    displayName: 'Root',
    passwordStdin: false,
    passwordSource: 'argv',
  })
})

test('parseCliArgs falls back to ADMIN_USERNAME and ADMIN_PASSWORD', () => {
  const parsed = parseCliArgs([], { ADMIN_USERNAME: 'envroot', ADMIN_PASSWORD: PW_B })
  expect(parsed).toEqual({
    username: 'envroot',
    password: PW_B,
    displayName: undefined,
    passwordStdin: false,
    passwordSource: 'env',
  })
})

test('parseCliArgs flags override the environment', () => {
  const parsed = parseCliArgs(['--username', 'flagroot', '--password', PW_A], {
    ADMIN_USERNAME: 'envroot',
    ADMIN_PASSWORD: PW_B,
  })
  expect(parsed.username).toBe('flagroot')
  expect(parsed.password).toBe(PW_A)
})

test('parseCliArgs rejects a missing flag value without leaking a following flag value', () => {
  expect(() => parseCliArgs(['--username'], {})).toThrow(BootstrapError)
  expect(() => parseCliArgs(['--username', 'root', '--password'], {})).toThrow(
    /missing value for --password/,
  )
})

test('parseCliArgs rejects a value beginning with -- as a missing value without echoing it', () => {
  const looksLikePassword = ['--', 'Admin', 'Pass', '1'].join('')
  try {
    parseCliArgs(['--username', 'root', '--password', looksLikePassword], {})
    expect.unreachable('expected BootstrapError')
  } catch (error) {
    expect(error).toBeInstanceOf(BootstrapError)
    expect((error as Error).message).not.toContain(looksLikePassword)
  }
})

test('parseCliArgs rejects unknown flags and redacts positional tokens', () => {
  expect(() => parseCliArgs(['--bogus', 'x'], {})).toThrow(/unknown argument: --bogus/)

  const positionallyPassedPassword = ['Pos', 'Pass', '1'].join('')
  try {
    parseCliArgs(['--username', 'root', '--password', PW_A, positionallyPassedPassword], {})
    expect.unreachable('expected BootstrapError')
  } catch (error) {
    expect(error).toBeInstanceOf(BootstrapError)
    expect((error as Error).message).not.toContain(positionallyPassedPassword)
    expect((error as Error).message).toContain('unexpected positional argument')
  }
})

test('parseCliArgs requires a username and password from flags or env', () => {
  expect(() => parseCliArgs(['--password', PW_A], {})).toThrow(/missing --username/)
  expect(() => parseCliArgs(['--username', 'root'], {})).toThrow(/missing password/)
})

test('parseCliArgs accepts --password-stdin without a literal password', () => {
  const parsed = parseCliArgs(['--username', 'root', '--password-stdin'], {})
  expect(parsed).toEqual({
    username: 'root',
    password: undefined,
    displayName: undefined,
    passwordStdin: true,
    passwordSource: null,
  })
  expect(() =>
    parseCliArgs(['--username', 'root', '--password', PW_A, '--password-stdin'], {}),
  ).toThrow(/not both/)
})

test('parseCliArgs defers a missing password to the TTY prompt only when stdin is a TTY', () => {
  const parsed = parseCliArgs(['--username', 'root'], {}, { stdinIsTTY: true })
  expect(parsed.password).toBeUndefined()
  expect(parsed.passwordSource).toBeNull()
  expect(() => parseCliArgs(['--username', 'root'], {}, { stdinIsTTY: false })).toThrow(
    /missing password/,
  )
})

test('readPasswordFromStdin reads a piped password and strips one trailing newline', async () => {
  await expect(readPasswordFromStdin(Readable.from([`${PW_A}\n`]))).resolves.toBe(PW_A)
  await expect(readPasswordFromStdin(Readable.from([PW_B, '\r\n']))).resolves.toBe(PW_B)
  await expect(readPasswordFromStdin(Readable.from(['\n']))).rejects.toBeInstanceOf(BootstrapError)
})

test('passwordSourceWarning covers argv and env sources without echoing the password', () => {
  const argvWarning = passwordSourceWarning('argv')
  expect(argvWarning).toContain('shell history')
  expect(argvWarning).toContain('--password-stdin')
  const envWarning = passwordSourceWarning('env')
  expect(envWarning).toContain('ADMIN_PASSWORD')
  expect(envWarning).toContain('--password-stdin')
  expect(passwordSourceWarning('stdin')).toBeNull()
  expect(passwordSourceWarning('prompt')).toBeNull()
  expect(passwordSourceWarning(null)).toBeNull()
})
