import { expect, test } from 'vitest'
import { openDb, migrate } from '../src/db'
import { buildApp } from '../src/http/app'
import { SessionStore } from '../src/auth/sessions'

function freshApp(options: { trustProxy?: boolean } = {}) {
  const db = openDb(':memory:')
  migrate(db)
  return buildApp({ db, sessions: new SessionStore(db), ...options })
}

test('API responses carry the security baseline headers', async () => {
  const app = freshApp()
  const res = await app.inject({ method: 'GET', url: '/api/auth/me' })
  expect(res.statusCode).toBe(401)
  expect(res.headers['x-content-type-options']).toBe('nosniff')
  expect(res.headers['referrer-policy']).toBe('no-referrer')
  expect(res.headers['x-frame-options']).toBe('DENY')
  expect(res.headers['content-security-policy']).toContain("default-src 'none'")
  expect(res.headers['cache-control']).toBe('no-store')
  // 明文 HTTP 不下发 HSTS。
  expect(res.headers['strict-transport-security']).toBeUndefined()
})

test('HSTS is added when the trusted proxy reports HTTPS', async () => {
  const app = freshApp({ trustProxy: true })
  const res = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { 'x-forwarded-proto': 'https' },
  })
  expect(res.statusCode).toBe(401)
  expect(res.headers['strict-transport-security']).toBe('max-age=31536000')
})

test('non-API routes are left alone', async () => {
  const app = freshApp()
  const res = await app.inject({ method: 'GET', url: '/healthz' })
  expect(res.statusCode).toBe(200)
  expect(res.headers['content-security-policy']).toBeUndefined()
})
