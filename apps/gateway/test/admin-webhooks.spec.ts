import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { loadSecretsKey } from '../src/secrets/crypto'
import { WebhookService } from '../src/webhooks/service'

type Db = ReturnType<typeof openDb>
type App = ReturnType<typeof buildApp>

let previousKey: string | undefined

beforeEach(() => {
  previousKey = process.env.HA_SECRETS_KEY
  process.env.HA_SECRETS_KEY = randomBytes(32).toString('base64')
})

afterEach(() => {
  if (previousKey === undefined) delete process.env.HA_SECRETS_KEY
  else process.env.HA_SECRETS_KEY = previousKey
})

function setup(options: { deliver?: () => Promise<{ ok: boolean; status?: number; error?: string }> } = {}): {
  db: Db
  app: App
  sessions: SessionStore
} {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  const insertUser = db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (?, ?, ?, ?, 'x', 'active', '2026-01-01T00:00:00.000Z', 0)`,
  )
  insertUser.run(1, 'root', 'Root', 1)
  insertUser.run(2, 'alice', 'Alice', 2)
  db.prepare(
    `insert into projects(id,name,description,is_system,created_by,created_at,updated_at)
     values (101,'Alpha','','0',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`,
  ).run()

  const sessions = new SessionStore(db)
  const webhooks = new WebhookService({
    db,
    now: () => new Date('2026-12-10T08:00:00.000Z'),
    secretsKey: loadSecretsKey(process.env),
    policy: { allowHttp: false, allowPrivate: false },
    deliver:
      options.deliver ??
      (async () => ({ ok: true, status: 200 })),
  })
  const app = buildApp({ db, sessions, webhooks })
  return { db, app, sessions }
}

function headersFor(
  sessions: SessionStore,
  userId: number,
  options: { csrf?: boolean } = {},
): Record<string, string> {
  const token = sessions.create(userId)
  const cookies = [`ha_session=${token}`]
  const headers: Record<string, string> = {}
  if (options.csrf !== false) {
    const csrf = `csrf-${userId}-${Math.random().toString(36).slice(2)}`
    cookies.push(`ha_csrf=${csrf}`)
    headers['x-csrf-token'] = csrf
  }
  headers.cookie = cookies.join('; ')
  return headers
}

async function createWebhook(
  app: App,
  headers: Record<string, string>,
  overrides: Record<string, unknown> = {},
): Promise<{ id: number; secret: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/admin/webhooks',
    headers,
    payload: {
      name: '发布事件回调',
      url: 'https://hooks.example.com/dsh',
      events: ['project.created', 'project.updated'],
      ...overrides,
    },
  })
  expect(response.statusCode).toBe(201)
  const body = response.json() as { subscription: { id: number }; secret: string }
  return { id: body.subscription.id, secret: body.secret }
}

test('admin creates a webhook and sees metadata without the signing secret', async () => {
  const { db, app, sessions } = setup()
  const headers = headersFor(sessions, 1)
  const { id, secret } = await createWebhook(app, headers)
  expect(secret).toMatch(/^whsec_/)

  const list = await app.inject({ method: 'GET', url: '/api/admin/webhooks', headers })
  expect(list.statusCode).toBe(200)
  expect(list.body).not.toContain(secret)
  const webhooks = list.json().webhooks as { id: number; url: string; events: string[] }[]
  expect(webhooks).toHaveLength(1)
  expect(webhooks[0]!.events).toEqual(['project.created', 'project.updated'])

  const deliveries = await app.inject({
    method: 'GET',
    url: `/api/admin/webhooks/${id}/deliveries`,
    headers,
  })
  expect(deliveries.statusCode).toBe(200)
  expect(deliveries.json().deliveries).toEqual([])

  const audit = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?kind=webhook.create',
    headers,
  })
  expect(audit.statusCode).toBe(200)
  expect(audit.json().events.length).toBeGreaterThanOrEqual(1)
  expect(audit.body).not.toContain(secret)
  expect(audit.body).toContain('hooks.example.com')

  // 密文落库、明文不落库。
  const row = db
    .prepare('select secret_ciphertext from webhook_subscriptions where id = ?')
    .get(id) as { secret_ciphertext: Buffer }
  expect(row.secret_ciphertext.toString('utf8')).not.toContain(secret)
})

test('validates webhook input, project binding and CSRF', async () => {
  const { app, sessions } = setup()
  const headers = headersFor(sessions, 1)
  const post = (payload: Record<string, unknown>, opts: { csrf?: boolean } = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/admin/webhooks',
      headers: headersFor(sessions, 1, opts),
      payload,
    })

  expect((await post({ url: 'https://h.example.com', events: ['project.created'] })).json()).toEqual({
    error: 'invalid_name',
  })
  expect(
    (await post({ name: 'x', url: 'https://h.example.com', events: [] })).json(),
  ).toEqual({ error: 'invalid_events' })
  expect(
    (await post({ name: 'x', url: 'https://h.example.com', events: ['webhook.test'] })).json(),
  ).toEqual({ error: 'invalid_events' })
  expect(
    (await post({ name: 'x', url: 'http://h.example.com', events: ['project.created'] })).json(),
  ).toEqual({ error: 'http_not_allowed' })
  expect(
    (await post({ name: 'x', url: 'https://u:p@h.example.com', events: ['project.created'] })).json(),
  ).toEqual({ error: 'url_userinfo' })
  expect(
    (
      await post({
        name: 'x',
        url: 'https://h.example.com',
        events: ['project.created'],
        projectId: 999,
      })
    ).json(),
  ).toEqual({ error: 'invalid_project' })
  expect(
    (
      await post(
        { name: 'x', url: 'https://h.example.com', events: ['project.created'] },
        { csrf: false },
      )
    ).statusCode,
  ).toBe(403)

  const member = headersFor(sessions, 2)
  const denied = await app.inject({ method: 'GET', url: '/api/admin/webhooks', headers: member })
  expect(denied.statusCode).toBe(403)

  // 合法项目绑定可创建。
  const ok = await post({
    name: '项目回调',
    url: 'https://h.example.com',
    events: ['project.created'],
    projectId: 101,
  })
  expect(ok.statusCode).toBe(201)
  expect(ok.json().subscription.projectName).toBe('Alpha')

  // 未知 id 的投递记录 404。
  const missing = await app.inject({
    method: 'GET',
    url: '/api/admin/webhooks/999/deliveries',
    headers,
  })
  expect(missing.statusCode).toBe(404)
})

test('updates, disables, re-enables and rotates the secret', async () => {
  const { app, sessions } = setup()
  const headers = headersFor(sessions, 1)
  const { id, secret } = await createWebhook(app, headers)

  const patched = await app.inject({
    method: 'PATCH',
    url: `/api/admin/webhooks/${id}`,
    headers,
    payload: { name: '改名', events: ['api_key.created'] },
  })
  expect(patched.statusCode).toBe(200)
  expect(patched.json().webhook.name).toBe('改名')
  expect(patched.json().webhook.events).toEqual(['api_key.created'])

  const disabled = await app.inject({
    method: 'POST',
    url: `/api/admin/webhooks/${id}/disable`,
    headers,
    payload: { reason: 'receiver down' },
  })
  expect(disabled.statusCode).toBe(200)
  expect(disabled.json().webhook.enabled).toBe(false)
  expect(disabled.json().webhook.disabledReason).toBe('receiver down')

  const reenabled = await app.inject({
    method: 'PATCH',
    url: `/api/admin/webhooks/${id}`,
    headers,
    payload: { enabled: true },
  })
  expect(reenabled.json().webhook.enabled).toBe(true)
  expect(reenabled.json().webhook.disabledReason).toBeNull()

  const rotated = await app.inject({
    method: 'POST',
    url: `/api/admin/webhooks/${id}/rotate-secret`,
    headers,
  })
  expect(rotated.statusCode).toBe(200)
  const rotatedBody = rotated.json() as { secret: string }
  expect(rotatedBody.secret).toMatch(/^whsec_/)
  expect(rotatedBody.secret).not.toBe(secret)
  const list = await app.inject({ method: 'GET', url: '/api/admin/webhooks', headers })
  expect(list.body).not.toContain(rotatedBody.secret)
  expect(list.body).not.toContain(secret)

  const audit = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?kind=webhook.secret.rotate',
    headers,
  })
  expect(audit.json().events.length).toBeGreaterThanOrEqual(1)
  expect(audit.body).not.toContain(rotatedBody.secret)
})

test('test delivery returns the attempt result and records it', async () => {
  const { app, sessions } = setup({
    deliver: async () => ({ ok: false, status: 500, error: 'http_500' }),
  })
  const headers = headersFor(sessions, 1)
  const { id } = await createWebhook(app, headers)

  const test = await app.inject({
    method: 'POST',
    url: `/api/admin/webhooks/${id}/test`,
    headers,
  })
  expect(test.statusCode).toBe(200)
  const result = test.json().result as {
    ok: boolean
    deliveryId: number
    status?: number
    error?: string
  }
  expect(result.ok).toBe(false)
  expect(result.status).toBe(500)
  expect(result.error).toBe('http_500')

  const deliveries = await app.inject({
    method: 'GET',
    url: `/api/admin/webhooks/${id}/deliveries`,
    headers,
  })
  const summary = deliveries.json().deliveries[0] as {
    id: number
    eventKind: string
    status: string
    attempts: number
    lastError: string
  }
  expect(summary.id).toBe(result.deliveryId)
  expect(summary.eventKind).toBe('webhook.test')
  expect(summary.status).toBe('pending')
  expect(summary.attempts).toBe(1)
  expect(summary.lastError).toBe('http_500')

  const audit = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?kind=webhook.test',
    headers,
  })
  expect(audit.json().events.length).toBeGreaterThanOrEqual(1)
})

test('creating and rotating return 503 when the secrets key is missing', async () => {
  delete process.env.HA_SECRETS_KEY
  const { app, sessions } = setup()
  const headers = headersFor(sessions, 1)

  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/webhooks',
    headers,
    payload: { name: 'x', url: 'https://h.example.com', events: ['project.created'] },
  })
  expect(created.statusCode).toBe(503)
  expect(created.json()).toEqual({ error: 'secrets_key_missing' })
})
