import { realpathSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { Database } from 'better-sqlite3'
import {
  PasswordPolicyError,
  assertPasswordPolicy,
  hashPassword,
} from '../auth/password.js'
import { loadConfig } from '../config.js'
import { migrate, openDb } from '../db.js'
import { ProjectStore } from '../projects/store.js'

/** The display name given to the root admin role when one has to be created. */
export const ROOT_ADMIN_ROLE_NAME = '管理员'

/**
 * A bootstrap failure with a message safe to print: it never contains the
 * plaintext password or a hash.
 */
export class BootstrapError extends Error {
  override name = 'BootstrapError'
}

export interface BootstrapAdminInput {
  username: string
  password: string
  displayName?: string
}

export interface BootstrapAdminResult {
  /** True when a new user was inserted; false when the username already existed. */
  created: boolean
}

/** True when a unique-constraint violation surfaced from native sqlite. */
function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT_UNIQUE')
}

function findAdminRoleId(db: Database): number | undefined {
  const row = db
    .prepare("select id from roles where kind = 'admin' order by id limit 1")
    .get() as { id: number } | undefined
  return row?.id
}

function ensureAdminRole(db: Database): number {
  const existing = findAdminRoleId(db)
  if (existing !== undefined) return existing
  const result = db
    .prepare("insert into roles (parent_id, name, kind) values (null, ?, 'admin')")
    .run(ROOT_ADMIN_ROLE_NAME)
  return Number(result.lastInsertRowid)
}

/**
 * Creates the first administrator account: ensures a root role with
 * `kind='admin'` exists (reusing any existing one) and inserts an active user
 * assigned to it with `must_change_password=1` and a hashed password.
 *
 * When the username is already taken the existing user is left untouched and
 * `{ created: false }` is returned. Invalid input raises {@link BootstrapError}.
 */
export async function bootstrapAdmin(
  db: Database,
  input: BootstrapAdminInput,
): Promise<BootstrapAdminResult> {
  const username = typeof input.username === 'string' ? input.username.trim() : ''
  if (username === '') {
    throw new BootstrapError('username must not be blank')
  }

  try {
    assertPasswordPolicy(input.password)
  } catch (error) {
    if (error instanceof PasswordPolicyError) {
      throw new BootstrapError(error.message)
    }
    throw error
  }

  const existing = db.prepare('select id from users where username = ?').get(username)
  if (existing !== undefined) {
    return { created: false }
  }

  const displayName = input.displayName?.trim() || username
  // Hashing is async and cannot run inside the synchronous transaction; an
  // argon2 failure therefore leaves no role behind because the role is only
  // created once the hash exists.
  const passwordHash = await hashPassword(input.password)

  try {
    db.transaction(() => {
      const roleId = ensureAdminRole(db)
      const result = db
        .prepare(
          `insert into users (username, display_name, role_id, password_hash, status, must_change_password, created_at)
           values (?, ?, ?, ?, 'active', 1, ?)`,
        )
        .run(username, displayName, roleId, passwordHash, new Date().toISOString())
      // 首个管理员自动成为默认项目 owner；迁移时默认项目可能还不存在，
      // addDefaultMember 的 insert ... select 此时是空操作。
      new ProjectStore(db).addDefaultMember(Number(result.lastInsertRowid), 'owner')
    })()
  } catch (error) {
    // Another bootstrap may have created the same username concurrently.
    if (isUniqueViolation(error)) return { created: false }
    throw error
  }

  return { created: true }
}

/** Where the password came from; `null` means it must still be prompted for. */
export type PasswordSource = 'argv' | 'env' | 'stdin' | 'prompt' | null

export interface ParsedCliArgs {
  username: string
  password: string | undefined
  displayName: string | undefined
  /** `--password-stdin` was given: read the password from piped stdin. */
  passwordStdin: boolean
  passwordSource: PasswordSource
}

export interface CliOptions extends Omit<ParsedCliArgs, 'password' | 'passwordSource'> {
  dbPath: string
  password: string
}

export interface ParseCliOptions {
  /** When true, a missing password is deferred to the interactive prompt. */
  stdinIsTTY?: boolean
}

/**
 * A one-line warning for a password source that exposes the value to
 * shell history, the process table or the environment. Never includes the value.
 */
export function passwordSourceWarning(source: PasswordSource): string | null {
  if (source === 'argv') {
    return 'warning: --password is visible in shell history and process listings; prefer --password-stdin or the interactive prompt'
  }
  if (source === 'env') {
    return 'warning: ADMIN_PASSWORD is visible in the process environment; prefer --password-stdin or the interactive prompt'
  }
  return null
}

function takeValue(argv: string[], index: number, flag: string): [string, number] {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new BootstrapError(`missing value for ${flag}`)
  }
  return [value, index + 1]
}

/**
 * Parses `--username`, `--password`, `--password-stdin`, `--display-name`
 * (also accepting `--flag=value`), falling back to ADMIN_USERNAME / ADMIN_PASSWORD
 * from the environment. A missing password is allowed with
 * `--password-stdin` or when stdin is a TTY (interactive prompt).
 */
export function parseCliArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  options: ParseCliOptions = {},
): ParsedCliArgs {
  let username: string | undefined
  let password: string | undefined
  let displayName: string | undefined
  let passwordStdin = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined]

    const value = (): string => {
      if (inline !== undefined) return inline
      const [taken, next] = takeValue(argv, i, flag)
      i = next
      return taken
    }

    switch (flag) {
      case '--username':
        username = value()
        break
      case '--password':
        password = value()
        break
      case '--password-stdin':
        if (inline !== undefined) {
          throw new BootstrapError('--password-stdin does not take a value')
        }
        passwordStdin = true
        break
      case '--display-name':
        displayName = value()
        break
      default:
        // Only echo recognized flag names. A bare positional token could be a
        // misplaced password, so it is never repeated back.
        if (flag.startsWith('--')) {
          throw new BootstrapError(`unknown argument: ${flag}`)
        }
        throw new BootstrapError('unexpected positional argument (pass values with flags)')
    }
  }

  const resolvedUsername = username ?? env.ADMIN_USERNAME
  if (resolvedUsername === undefined || resolvedUsername.trim() === '') {
    throw new BootstrapError('missing --username (or ADMIN_USERNAME)')
  }

  if (passwordStdin && password !== undefined) {
    throw new BootstrapError('use either --password or --password-stdin, not both')
  }

  let passwordSource: PasswordSource = null
  if (password !== undefined) {
    passwordSource = 'argv'
  } else if (env.ADMIN_PASSWORD !== undefined && env.ADMIN_PASSWORD !== '') {
    password = env.ADMIN_PASSWORD
    passwordSource = 'env'
  } else if (!passwordStdin && options.stdinIsTTY !== true) {
    throw new BootstrapError(
      'missing password: pass --password-stdin, use the interactive prompt on a TTY, or set ADMIN_PASSWORD',
    )
  }

  return { username: resolvedUsername, password, displayName, passwordStdin, passwordSource }
}

/** Reads a password from a piped stream, stripping one trailing newline. */
export async function readPasswordFromStdin(input: AsyncIterable<Buffer | string>): Promise<string> {
  let raw = ''
  for await (const chunk of input) {
    raw += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  }
  const password = raw.replace(/\r?\n$/, '')
  if (password === '') {
    throw new BootstrapError('empty password on stdin')
  }
  return password
}

/** A Writable that discards everything, so readline echoes no typed characters. */
const MUTED_OUTPUT = new Writable({
  write(_chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    callback()
  },
})

/**
 * Prompts on the terminal with echo disabled. The prompt text goes to stderr;
 * readline writes its echo/control sequences to a muted sink and restores the
 * terminal when the interface closes.
 */
export async function promptPassword(): Promise<string> {
  if (process.stdin.isTTY !== true) {
    throw new BootstrapError('interactive prompt requires a TTY; use --password-stdin')
  }
  process.stderr.write('Admin password: ')
  const rl = createInterface({ input: process.stdin, output: MUTED_OUTPUT, terminal: true })
  try {
    return await new Promise<string>((resolve, reject) => {
      rl.question('', (answer) => {
        rl.close()
        resolve(answer)
      })
      rl.on('SIGINT', () => {
        rl.close()
        reject(new BootstrapError('cancelled at password prompt'))
      })
    })
  } finally {
    process.stderr.write('\n')
  }
}

async function resolvePassword(parsed: ParsedCliArgs): Promise<string> {
  if (parsed.passwordStdin) {
    if (process.stdin.isTTY === true) {
      throw new BootstrapError('--password-stdin requires piped stdin, not a TTY')
    }
    return await readPasswordFromStdin(process.stdin)
  }
  if (parsed.password !== undefined) return parsed.password
  return await promptPassword()
}

async function run(argv: string[]): Promise<number> {
  let options: CliOptions
  try {
    const config = loadConfig()
    const parsed = parseCliArgs(argv, process.env, { stdinIsTTY: process.stdin.isTTY === true })
    const password = await resolvePassword(parsed)
    options = {
      username: parsed.username,
      displayName: parsed.displayName,
      passwordStdin: parsed.passwordStdin,
      dbPath: config.dbPath,
      password,
    }
    const warning = passwordSourceWarning(parsed.passwordSource)
    if (warning !== null) process.stderr.write(`bootstrap-admin: ${warning}\n`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`bootstrap-admin: ${message}\n`)
    return 1
  }

  let db: Database | undefined
  try {
    db = openDb(options.dbPath)
    migrate(db)
    const result = await bootstrapAdmin(db, options)
    const label = options.username.trim()
    process.stdout.write(
      result.created
        ? `bootstrap-admin: created administrator ${label}\n`
        : `bootstrap-admin: user ${label} already exists, nothing changed\n`,
    )
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`bootstrap-admin: failed: ${message}\n`)
    return 1
  } finally {
    db?.close()
  }
}

/** True when this module is the process entry point (not imported by a test). */
function isEntryPoint(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return realpathSync(entry) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  process.exitCode = await run(process.argv.slice(2))
}
