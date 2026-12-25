import { expect, test } from 'vitest'
import { LoginRateLimiter } from '../src/auth/rate-limit'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'

const PASSWORD = 'AlicePassw0rd'

async function setupApp(rateLimiter: LoginRateLimiter) {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'admin','admin')").run()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values (1,'alice','Alice',1,?,'2026-01-01',0)",
  ).run(await hashPassword(PASSWORD))
  return buildApp({ db, sessions: new SessionStore(db), rateLimiter })
}

test('locks after max failures then resets', () => {
  let t = new Date('2026-01-01T00:00:00Z')
  const rl = new LoginRateLimiter(3, 1000, () => t)
  const key = 'alice|1.2.3.4'
  for (let i = 0; i < 3; i++) rl.recordFailure(key)
  expect(rl.check(key).allowed).toBe(false)
  expect(rl.check(key).retryAfterMs).toBeGreaterThan(0)
  t = new Date('2026-01-01T00:00:02Z')
  expect(rl.check(key).allowed).toBe(true)
  rl.reset(key)
})

test('defaults lock after five failures and report the remaining window', () => {
  const t = new Date('2026-01-01T00:00:00Z')
  const rl = new LoginRateLimiter(undefined, undefined, () => t)
  const key = 'bob|10.0.0.1'
  for (let i = 0; i < 4; i++) rl.recordFailure(key)
  expect(rl.check(key).allowed).toBe(true)
  rl.recordFailure(key)
  const locked = rl.check(key)
  expect(locked.allowed).toBe(false)
  expect(locked.retryAfterMs).toBe(15 * 60 * 1000)
  expect(rl.check('bob|10.0.0.2').allowed).toBe(true)
})

test('a success resets the failure count', () => {
  const t = new Date('2026-01-01T00:00:00Z')
  const rl = new LoginRateLimiter(2, 60_000, () => t)
  const key = 'carol|10.0.0.3'
  rl.recordFailure(key)
  rl.recordFailure(key)
  expect(rl.check(key).allowed).toBe(false)
  rl.reset(key)
  expect(rl.check(key).allowed).toBe(true)
  rl.recordFailure(key)
  expect(rl.check(key).allowed).toBe(true)
})

test('failures older than the window do not lock', () => {
  let t = new Date('2026-01-01T00:00:00Z')
  const rl = new LoginRateLimiter(2, 1000, () => t)
  const key = 'dave|10.0.0.4'
  rl.recordFailure(key)
  t = new Date('2026-01-01T00:00:02Z')
  rl.recordFailure(key)
  expect(rl.check(key).allowed).toBe(true)
})

test('login returns 429 once the username+ip key is locked', async () => {
  const app = await setupApp(new LoginRateLimiter(2, 60_000))
  const bad = { username: 'alice', password: 'WrongPassw0rd' }

  expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: bad })).statusCode).toBe(401)
  expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: bad })).statusCode).toBe(401)

  const locked = await app.inject({ method: 'POST', url: '/api/auth/login', payload: bad })
  expect(locked.statusCode).toBe(429)
  expect(locked.json().error).toBe('too_many_attempts')
  expect(locked.json().retryAfterMs).toBeGreaterThan(0)
  expect(Number(locked.headers['retry-after'])).toBeGreaterThanOrEqual(1)
})

test('a successful login clears prior failures for the key', async () => {
  const app = await setupApp(new LoginRateLimiter(2, 60_000))
  const bad = { username: 'alice', password: 'WrongPassw0rd' }
  const good = { username: 'alice', password: PASSWORD }

  expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: bad })).statusCode).toBe(401)
  expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: good })).statusCode).toBe(200)
  // Had the failure not been reset, this second failure would lock the key.
  expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: bad })).statusCode).toBe(401)
  expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: good })).statusCode).toBe(200)
})

test('attempt reserves slots synchronously so concurrent calls cannot overshoot', () => {
  const t = new Date('2026-01-01T00:00:00Z')
  const rl = new LoginRateLimiter(5, 60_000, () => t)
  const key = 'erin|10.0.0.5'

  const firstFive = Array.from({ length: 5 }, () => rl.attempt(key))
  expect(firstFive.every((result) => result.allowed)).toBe(true)

  const sixth = rl.attempt(key)
  expect(sixth.allowed).toBe(false)
  expect(sixth.retryAfterMs).toBeGreaterThan(0)

  // Retries against a locked key are not recorded again.
  expect(rl.attempt(key).retryAfterMs).toBe(sixth.retryAfterMs)
})

test('username casing and whitespace share one rate-limit key', async () => {
  const app = await setupApp(new LoginRateLimiter(1, 60_000))
  const bad = { username: 'alice', password: 'WrongPassw0rd' }

  expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: bad })).statusCode).toBe(401)
  const variant = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: '  ALICE ', password: 'WrongPassw0rd' },
  })
  expect(variant.statusCode).toBe(429)
})

test('expired entries are swept opportunistically', () => {
  let t = new Date('2026-01-01T00:00:00Z')
  const rl = new LoginRateLimiter(5, 1000, () => t)
  rl.recordFailure('stale|1.1.1.1')
  expect(rl.size).toBe(1)

  t = new Date('2026-01-01T00:00:05Z')
  for (let i = 0; i < 300; i++) rl.attempt('fresh|2.2.2.2')

  expect(rl.size).toBeLessThanOrEqual(2)
  expect(rl.check('stale|1.1.1.1').allowed).toBe(true)
})

test('the tracked-key map is capped at 10,000 entries', () => {
  const t = new Date('2026-01-01T00:00:00Z')
  const rl = new LoginRateLimiter(5, 60_000, () => t)
  for (let i = 0; i < 10_005; i++) rl.recordFailure(`key-${i}|1.1.1.1`)

  rl.attempt('overflow|1.1.1.1')
  expect(rl.size).toBeLessThanOrEqual(10_000)
})

test('cap pressure never evicts a locked key', () => {
  const t = new Date('2026-01-01T00:00:00Z')
  const rl = new LoginRateLimiter(2, 60_000, () => t)
  const victim = 'victim|1.1.1.1'
  rl.recordFailure(victim)
  rl.recordFailure(victim)
  expect(rl.check(victim).allowed).toBe(false)

  // Fill the map to the cap with live entries; the victim is the oldest key,
  // so the previous drop-oldest policy would have removed its lock here.
  for (let i = 0; i < 10_000; i++) rl.attempt(`filler-${i}|1.1.1.1`)
  expect(rl.size).toBe(10_000)

  expect(rl.check(victim).allowed).toBe(false)
  expect(rl.check(victim).retryAfterMs).toBe(60_000)
  // A locked key stays blocked even under cap pressure.
  expect(rl.attempt(victim).allowed).toBe(false)
})

test('at the cap new keys are admitted untracked without evicting live entries', () => {
  const t = new Date('2026-01-01T00:00:00Z')
  const rl = new LoginRateLimiter(5, 60_000, () => t)
  for (let i = 0; i < 10_000; i++) {
    expect(rl.attempt(`filler-${i}|1.1.1.1`).allowed).toBe(true)
  }
  expect(rl.size).toBe(10_000)

  const newcomer = 'newcomer|1.1.1.1'
  expect(rl.attempt(newcomer)).toEqual({ allowed: true, retryAfterMs: 0 })
  expect(rl.size).toBe(10_000)

  // Untracked means failures are not recorded: repeated attempts stay allowed.
  expect(rl.attempt(newcomer)).toEqual({ allowed: true, retryAfterMs: 0 })
  expect(rl.size).toBe(10_000)

  // Existing keys are still tracked and can still attempt.
  expect(rl.attempt('filler-0|1.1.1.1').allowed).toBe(true)
})
