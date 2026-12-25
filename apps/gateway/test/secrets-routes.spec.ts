import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'
import { ManagedBlockError } from '../src/secrets/managed-files'

// Deterministic fixture that satisfies the password policy; not a secret.
const PASSWORD = ['Secret', 'Routes', '1'].join('')
const SECRET_VALUE = 'fake-oag-token-for-tests'

type App = ReturnType<typeof buildApp>
type Headers = { cookie: string; 'x-csrf-token': string }

interface SetupOptions {
  mustChangePassword?: boolean
  applyToTenant?: (userId: number) => Promise<void>
}

async function setupApp(options: SetupOptions = {}) {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin')").run()
  const hash = await hashPassword(PASSWORD)
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values (1,'root','Root',1,?,'2026-01-01',?)",
  ).run(hash, options.mustChangePassword === true ? 1 : 0)
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values (2,'other','Other',1,?,'2026-01-01',0)",
  ).run(hash)
  const app = buildApp({
    db,
    sessions: new SessionStore(db),
    ...(options.applyToTenant === undefined ? {} : { applyToTenant: options.applyToTenant }),
  })
  return { db, app }
}

function rawCookies(setCookie: string | string[] | undefined): string[] {
  expect(setCookie).toBeDefined()
  return Array.isArray(setCookie) ? setCookie.map(String) : [String(setCookie)]
}

function cookieValue(cookies: string[], name: string): string | undefined {
  for (const raw of cookies) {
    const pair = raw.split(';')[0]
    const separator = pair.indexOf('=')
    if (separator === -1) continue
    if (pair.slice(0, separator) !== name) continue
    return pair.slice(separator + 1)
  }
  return undefined
}

function cookieHeader(cookies: string[]): string {
  return cookies.map((raw) => raw.split(';')[0]).join('; ')
}

async function login(app: App, username = 'root'): Promise<string[]> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username, password: PASSWORD },
  })
  expect(res.statusCode).toBe(200)
  return rawCookies(res.headers['set-cookie'])
}

async function authedHeaders(app: App, username = 'root'): Promise<Headers> {
  const cookies = await login(app, username)
  return {
    cookie: cookieHeader(cookies),
    'x-csrf-token': cookieValue(cookies, 'ha_csrf')!,
  }
}

let previousKey: string | undefined

beforeEach(() => {
  previousKey = process.env.HA_SECRETS_KEY
  process.env.HA_SECRETS_KEY = randomBytes(32).toString('base64')
})

afterEach(() => {
  if (previousKey === undefined) delete process.env.HA_SECRETS_KEY
  else process.env.HA_SECRETS_KEY = previousKey
})

test('anonymous requests are rejected with 401', async () => {
  const { app } = await setupApp()
  const list = await app.inject({ method: 'GET', url: '/api/me/secrets' })
  expect(list.statusCode).toBe(401)

  const put = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    payload: { value: SECRET_VALUE },
  })
  expect(put.statusCode).toBe(401)
})

test('users in the password-change window are blocked with 403', async () => {
  const { app } = await setupApp({ mustChangePassword: true })
  const headers = await authedHeaders(app)

  const list = await app.inject({ method: 'GET', url: '/api/me/secrets', headers })
  expect(list.statusCode).toBe(403)
  expect(list.json()).toEqual({ error: 'password_change_required' })
})

test('PUT stores a secret and GET returns metadata only', async () => {
  const { app, db } = await setupApp()
  const headers = await authedHeaders(app)

  const put = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers,
    payload: { value: SECRET_VALUE },
  })
  expect(put.statusCode).toBe(204)

  const list = await app.inject({ method: 'GET', url: '/api/me/secrets', headers })
  expect(list.statusCode).toBe(200)
  expect(list.headers['cache-control']).toBe('no-store')

  const body = list.json() as { secrets: Array<{ kind: string; configured: boolean; updatedAt: string | null }> }
  const oag = body.secrets.find((entry) => entry.kind === 'oag-pat')
  expect(oag).toBeDefined()
  expect(oag?.configured).toBe(true)
  expect(typeof oag?.updatedAt).toBe('string')

  // 未配置的类型也要出现，configured=false。
  const ssh = body.secrets.find((entry) => entry.kind === 'gitlab-ssh-key')
  expect(ssh).toMatchObject({ kind: 'gitlab-ssh-key', configured: false, updatedAt: null })

  // 响应与审计都不能出现明文。
  expect(JSON.stringify(body)).not.toContain(SECRET_VALUE)
  const auditRows = db
    .prepare("select detail_json from audit_events where kind = 'secret.set'")
    .all() as Array<{ detail_json: string }>
  expect(auditRows).toHaveLength(1)
  expect(JSON.parse(auditRows[0]!.detail_json)).toEqual({ kind: 'oag-pat' })
  expect(auditRows[0]!.detail_json).not.toContain(SECRET_VALUE)
  const stored = db.prepare('select * from user_secrets').all() as unknown[]
  expect(JSON.stringify(stored)).not.toContain(SECRET_VALUE)
})

test('PUT rejects unknown secret kinds with 400', async () => {
  const { app } = await setupApp()
  const headers = await authedHeaders(app)

  const res = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/model-key',
    headers,
    payload: { value: SECRET_VALUE },
  })
  expect(res.statusCode).toBe(400)
  expect(res.json()).toEqual({ error: 'invalid_kind' })
})

test('PUT rejects values above the per-kind size limit with 413', async () => {
  const { app } = await setupApp()
  const headers = await authedHeaders(app)

  const small = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers,
    payload: { value: 'a'.repeat(4 * 1024) },
  })
  expect(small.statusCode).toBe(204)

  const tooBig = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers,
    payload: { value: 'a'.repeat(4 * 1024 + 1) },
  })
  expect(tooBig.statusCode).toBe(413)

  // 合法的 PEM 头 + 填充，凑满 32 KiB 上限。
  const sshValue = `-----BEGIN OPENSSH PRIVATE KEY-----\n${'a'.repeat(32 * 1024 - 37)}\n`
  expect(Buffer.byteLength(sshValue, 'utf8')).toBe(32 * 1024)
  const sshJustFits = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/gitlab-ssh-key',
    headers,
    payload: { value: sshValue },
  })
  expect(sshJustFits.statusCode).toBe(204)

  const sshTooBig = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/deploy-env',
    headers,
    payload: { value: 'a'.repeat(32 * 1024 + 1) },
  })
  expect(sshTooBig.statusCode).toBe(413)
})

test('missing master key fails closed with 503', async () => {
  delete process.env.HA_SECRETS_KEY
  const { app } = await setupApp()
  const headers = await authedHeaders(app)

  const list = await app.inject({ method: 'GET', url: '/api/me/secrets', headers })
  expect(list.statusCode).toBe(503)
  expect(list.json()).toEqual({ error: 'secrets_unavailable' })

  const put = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers,
    payload: { value: SECRET_VALUE },
  })
  expect(put.statusCode).toBe(503)
})

test('writes require the csrf double-submit token', async () => {
  const { app } = await setupApp()
  const headers = await authedHeaders(app)

  const res = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers: { cookie: headers.cookie },
    payload: { value: SECRET_VALUE },
  })
  expect(res.statusCode).toBe(403)
  expect(res.json()).toEqual({ error: 'csrf' })

  const del = await app.inject({
    method: 'DELETE',
    url: '/api/me/secrets/oag-pat',
    headers: { cookie: headers.cookie },
  })
  expect(del.statusCode).toBe(403)
})

test('DELETE removes the secret and audits secret.delete', async () => {
  const { app, db } = await setupApp()
  const headers = await authedHeaders(app)

  await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/mail-authcode',
    headers,
    payload: { value: SECRET_VALUE },
  })
  const del = await app.inject({
    method: 'DELETE',
    url: '/api/me/secrets/mail-authcode',
    headers,
  })
  expect(del.statusCode).toBe(204)

  const list = await app.inject({ method: 'GET', url: '/api/me/secrets', headers })
  const mail = (list.json() as { secrets: Array<{ kind: string; configured: boolean }> }).secrets.find(
    (entry) => entry.kind === 'mail-authcode',
  )
  expect(mail?.configured).toBe(false)

  const auditRows = db
    .prepare("select detail_json from audit_events where kind = 'secret.delete'")
    .all() as Array<{ detail_json: string }>
  expect(auditRows).toHaveLength(1)
  expect(JSON.parse(auditRows[0]!.detail_json)).toEqual({ kind: 'mail-authcode' })
})

test('DELETE with JSON content-type and an empty body is accepted; malformed JSON is 400', async () => {
  const { app } = await setupApp()
  const headers = await authedHeaders(app)

  const empty = await app.inject({
    method: 'DELETE',
    url: '/api/me/secrets/oag-pat',
    headers: { ...headers, 'content-type': 'application/json' },
  })
  expect(empty.statusCode).toBe(204)

  const malformed = await app.inject({
    method: 'DELETE',
    url: '/api/me/secrets/oag-pat',
    headers: { ...headers, 'content-type': 'application/json' },
    payload: '{"broken":',
  })
  expect(malformed.statusCode).toBe(400)

  // A normal JSON object body still parses as an object (Fastify default shape).
  const objectBody = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers,
    payload: { value: SECRET_VALUE },
  })
  expect(objectBody.statusCode).toBe(204)
})

test('secrets are scoped to the requesting user', async () => {
  const applied: number[] = []
  const { app } = await setupApp({ applyToTenant: async (userId) => void applied.push(userId) })
  const rootHeaders = await authedHeaders(app, 'root')
  const otherHeaders = await authedHeaders(app, 'other')

  await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers: rootHeaders,
    payload: { value: SECRET_VALUE },
  })
  await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/gitlab-pat',
    headers: otherHeaders,
    payload: { value: 'other-value' },
  })

  const rootList = await app.inject({ method: 'GET', url: '/api/me/secrets', headers: rootHeaders })
  const otherList = await app.inject({ method: 'GET', url: '/api/me/secrets', headers: otherHeaders })

  const configuredFor = (res: typeof rootList): string[] =>
    (res.json() as { secrets: Array<{ kind: string; configured: boolean }> }).secrets
      .filter((entry) => entry.configured)
      .map((entry) => entry.kind)

  expect(configuredFor(rootList)).toEqual(['oag-pat'])
  expect(configuredFor(otherList)).toEqual(['gitlab-pat'])
  expect(applied).toEqual([1, 2])
})

test('PUT rejects empty values and control characters with 400', async () => {
  const { app } = await setupApp()
  const headers = await authedHeaders(app)

  for (const value of ['', 'line\rreturn', 'nul\0byte']) {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/me/secrets/oag-pat',
      headers,
      payload: { value },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ error: 'invalid_value' })
  }
})

test('a PAT with internal whitespace is rejected before it is persisted', async () => {
  const applied: number[] = []
  const { app, db } = await setupApp({ applyToTenant: async (userId) => void applied.push(userId) })
  const headers = await authedHeaders(app)

  const res = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/gitlab-pat',
    headers,
    payload: { value: 'part one part-two' },
  })
  expect(res.statusCode).toBe(400)
  expect(res.json()).toEqual({ error: 'invalid_value' })

  // 非法值不能落库，也不能触发热应用（否则会一直 502 并挡住其它凭据）。
  const row = db.prepare('select count(*) as count from user_secrets').get() as { count: number }
  expect(row.count).toBe(0)
  expect(applied).toEqual([])
})

test('a corrupt managed block during apply maps to 409 and keeps the stored secret', async () => {
  const { app, db } = await setupApp({
    applyToTenant: async () => {
      throw new ManagedBlockError('markers incomplete')
    },
  })
  const headers = await authedHeaders(app)

  const put = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers,
    payload: { value: SECRET_VALUE },
  })
  expect(put.statusCode).toBe(409)
  expect(put.json()).toEqual({ error: 'corrupt_managed_block' })

  // 库内密文保留，供修复标记后重试。
  const row = db.prepare('select count(*) as count from user_secrets').get() as { count: number }
  expect(row.count).toBe(1)
  const audited = db.prepare("select count(*) as count from audit_events where kind = 'secret.set'").get() as {
    count: number
  }
  expect(audited.count).toBe(0)
})

test('gitlab-ssh-key values must look like a private key', async () => {
  const { app } = await setupApp()
  const headers = await authedHeaders(app)

  const notAKey = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/gitlab-ssh-key',
    headers,
    payload: { value: 'not a key' },
  })
  expect(notAKey.statusCode).toBe(400)
  expect(notAKey.json()).toEqual({ error: 'invalid_value' })

  // Leading newline means the raw string does not start with the marker.
  const leadingNewline = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/gitlab-ssh-key',
    headers,
    payload: { value: '\n-----BEGIN OPENSSH PRIVATE KEY-----\nbody\n' },
  })
  expect(leadingNewline.statusCode).toBe(400)

  const properKey = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/gitlab-ssh-key',
    headers,
    payload: { value: '-----BEGIN OPENSSH PRIVATE KEY-----\nbody\n' },
  })
  expect(properKey.statusCode).toBe(204)
})

test('the ssh key format guard applies only to gitlab-ssh-key', async () => {
  const { app } = await setupApp()
  const headers = await authedHeaders(app)

  const res = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers,
    payload: { value: 'token-----with-dashes' },
  })
  expect(res.statusCode).toBe(204)
})

test('a failed tenant apply returns 502 but keeps the stored secret', async () => {
  const { app, db } = await setupApp({
    applyToTenant: async () => {
      throw new Error('runtime down')
    },
  })
  const headers = await authedHeaders(app)

  const put = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers,
    payload: { value: SECRET_VALUE },
  })
  expect(put.statusCode).toBe(502)
  expect(put.json()).toEqual({ error: 'apply_failed' })

  const row = db.prepare('select count(*) as count from user_secrets').get() as { count: number }
  expect(row.count).toBe(1)
})

interface RawSecretRow {
  nonce: Buffer
  ciphertext: Buffer
  tag: Buffer
  updated_at: string
}

function rawSecretRow(db: ReturnType<typeof openDb>, userId: number, kind: string): RawSecretRow | undefined {
  return db
    .prepare('select nonce, ciphertext, tag, updated_at from user_secrets where user_id = ? and kind = ?')
    .get(userId, kind) as RawSecretRow | undefined
}

test('DELETE restores the stored row when the tenant apply fails', async () => {
  let failApply = false
  const { app, db } = await setupApp({
    applyToTenant: async () => {
      if (failApply) throw new Error('runtime down')
    },
  })
  const headers = await authedHeaders(app)

  const put = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers,
    payload: { value: SECRET_VALUE },
  })
  expect(put.statusCode).toBe(204)

  const before = rawSecretRow(db, 1, 'oag-pat')
  expect(before).toBeDefined()

  failApply = true
  const del = await app.inject({ method: 'DELETE', url: '/api/me/secrets/oag-pat', headers })
  expect(del.statusCode).toBe(502)
  expect(del.json()).toEqual({ error: 'apply_failed' })

  const after = rawSecretRow(db, 1, 'oag-pat')
  expect(after).toBeDefined()
  expect(after!.nonce.equals(before!.nonce)).toBe(true)
  expect(after!.ciphertext.equals(before!.ciphertext)).toBe(true)
  expect(after!.tag.equals(before!.tag)).toBe(true)
  expect(after!.updated_at).toBe(before!.updated_at)

  const list = await app.inject({ method: 'GET', url: '/api/me/secrets', headers })
  const oag = (list.json() as { secrets: Array<{ kind: string; configured: boolean }> }).secrets.find(
    (entry) => entry.kind === 'oag-pat',
  )
  expect(oag?.configured).toBe(true)

  // A failed apply must not audit a delete.
  const auditRows = db
    .prepare("select count(*) as count from audit_events where kind = 'secret.delete'")
    .get() as { count: number }
  expect(auditRows.count).toBe(0)
})

test('DELETE removes the row when the tenant apply succeeds', async () => {
  const { app, db } = await setupApp({ applyToTenant: async () => {} })
  const headers = await authedHeaders(app)

  await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers,
    payload: { value: SECRET_VALUE },
  })
  expect(rawSecretRow(db, 1, 'oag-pat')).toBeDefined()

  const del = await app.inject({ method: 'DELETE', url: '/api/me/secrets/oag-pat', headers })
  expect(del.statusCode).toBe(204)
  expect(rawSecretRow(db, 1, 'oag-pat')).toBeUndefined()
})

test('audit records secret.set only after a successful apply', async () => {
  let failApply = true
  const { app, db } = await setupApp({
    applyToTenant: async () => {
      if (failApply) throw new Error('runtime down')
    },
  })
  const headers = await authedHeaders(app)

  const failed = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers,
    payload: { value: SECRET_VALUE },
  })
  expect(failed.statusCode).toBe(502)

  const countSet = (): number =>
    (db.prepare("select count(*) as count from audit_events where kind = 'secret.set'").get() as {
      count: number
    }).count
  expect(countSet()).toBe(0)

  failApply = false
  const ok = await app.inject({
    method: 'PUT',
    url: '/api/me/secrets/oag-pat',
    headers,
    payload: { value: SECRET_VALUE },
  })
  expect(ok.statusCode).toBe(204)
  expect(countSet()).toBe(1)
})
