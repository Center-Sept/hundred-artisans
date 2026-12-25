import { randomBytes } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import { openDb, migrate } from '../src/db'
import { SecretsKeyMissingError } from '../src/secrets/store'
import { WebhookService, type WebhookServiceOptions } from '../src/webhooks/service'
import { signWebhookPayload, decryptWebhookSecret } from '../src/webhooks/security'

const KEY = randomBytes(32)
const START = new Date('2026-12-10T08:00:00.000Z')
const POLICY = { allowHttp: true, allowPrivate: true }

type Db = ReturnType<typeof openDb>

interface Delivered {
  url: string
  body: string
  headers: Record<string, string>
}

function setup(options: Partial<WebhookServiceOptions> = {}): {
  db: Db
  service: WebhookService
  clock: { value: Date }
  delivered: Delivered[]
  replies: { ok: boolean; status?: number; error?: string }[]
} {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (1,'root','Root',1,'x','active','2026-01-01T00:00:00.000Z',0),
            (2,'alice','Alice',2,'x','active','2026-01-01T00:00:00.000Z',0)`,
  ).run()
  db.prepare(
    `insert into projects(id,name,description,is_system,created_by,created_at,updated_at)
     values (101,'Alpha','','0',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`,
  ).run()

  const clock = { value: new Date(START) }
  const delivered: Delivered[] = []
  const replies: { ok: boolean; status?: number; error?: string }[] = []
  const service = new WebhookService({
    db,
    now: () => clock.value,
    secretsKey: KEY,
    policy: POLICY,
    timeoutMs: 5000,
    ...options,
    // 后置覆盖：测试默认注入投递桩，避免任何真实网络。
    deliver: async (input) => {
      delivered.push({
        url: input.url.toString(),
        body: input.body,
        headers: input.headers,
      })
      return replies.shift() ?? { ok: true, status: 200 }
    },
  })
  return { db, service, clock, delivered, replies }
}

function create(service: WebhookService, events = ['project.created' as const]) {
  return service.create({
    name: 'Hooks',
    url: 'https://hooks.example.com/dsh',
    events,
    projectId: null,
    createdBy: 2,
  })
}

describe('WebhookService', () => {
  test('creates a subscription with a one-time secret that is decryptable server-side', () => {
    const { db, service } = setup()
    const created = create(service)
    expect(created.secret).toMatch(/^whsec_/)
    const record = service.list()[0]!
    expect(JSON.stringify(record)).not.toContain(created.secret)
    const row = db
      .prepare(
        'select secret_nonce as nonce, secret_ciphertext as ciphertext, secret_tag as tag from webhook_subscriptions where id = ?',
      )
      .get(created.subscription.id) as { nonce: Buffer; ciphertext: Buffer; tag: Buffer }
    expect(decryptWebhookSecret(KEY, created.subscription.id, row)).toBe(created.secret)

    const rotated = service.rotateSecret(created.subscription.id)!
    expect(rotated.secret).not.toBe(created.secret)
    const nextRow = db
      .prepare(
        'select secret_nonce as nonce, secret_ciphertext as ciphertext, secret_tag as tag from webhook_subscriptions where id = ?',
      )
      .get(created.subscription.id) as { nonce: Buffer; ciphertext: Buffer; tag: Buffer }
    expect(decryptWebhookSecret(KEY, created.subscription.id, nextRow)).toBe(rotated.secret)
  })

  test('publish enqueues matching deliveries and masks sensitive fields in the payload', () => {
    const { db, service } = setup()
    create(service)

    const sensitiveValue = ['not', 'for', 'payload'].join('-')
    service.publish({
      kind: 'project.created',
      projectId: 101,
      actor: { id: 2, username: 'alice' },
      data: { projectId: 101, name: 'Alpha', password: sensitiveValue },
    })
    service.publish({ kind: 'api_key.created', data: { keyId: 9 } })

    const rows = db
      .prepare('select event_kind, payload_json from webhook_deliveries order by id')
      .all() as { event_kind: string; payload_json: string }[]
    expect(rows).toHaveLength(1)
    expect(rows[0]!.event_kind).toBe('project.created')
    const payload = JSON.parse(rows[0]!.payload_json) as {
      id: string
      kind: string
      projectId: number
      actor: { id: number; username: string }
      data: Record<string, unknown>
    }
    expect(payload.kind).toBe('project.created')
    expect(payload.projectId).toBe(101)
    expect(payload.actor).toEqual({ id: 2, username: 'alice' })
    expect(payload.data.name).toBe('Alpha')
    expect(payload.data.password).toBeUndefined()
    expect(rows[0]!.payload_json).not.toContain(sensitiveValue)
  })

  test('publish drops oversized payloads instead of failing the business action', () => {
    const { db, service } = setup()
    create(service)
    service.publish({ kind: 'project.created', data: { big: 'x'.repeat(17 * 1024) } })
    const row = db.prepare('select count(*) as n from webhook_deliveries').get() as { n: number }
    expect(row.n).toBe(0)
  })

  test('publish ignores disabled subscriptions', () => {
    const { db, service } = setup()
    const created = create(service)
    service.disable(created.subscription.id, 'manual')
    service.publish({ kind: 'project.created', data: {} })
    const row = db.prepare('select count(*) as n from webhook_deliveries').get() as { n: number }
    expect(row.n).toBe(0)
  })

  test('tick delivers due events with the expected signature headers', async () => {
    const { service, delivered } = setup()
    const created = create(service)
    service.publish({
      kind: 'project.created',
      projectId: 101,
      data: { projectId: 101 },
    })

    expect(await service.tick()).toBe(1)
    expect(delivered).toHaveLength(1)
    const call = delivered[0]!
    expect(call.url).toBe('https://hooks.example.com/dsh')
    expect(call.headers['content-type']).toBe('application/json')
    expect(call.headers['x-hundred-artisans-event']).toBe('project.created')
    expect(call.headers['x-hundred-artisans-delivery']).toMatch(/^\d+$/)
    const timestamp = Math.floor(START.getTime() / 1000)
    expect(call.headers['x-hundred-artisans-signature']).toBe(
      signWebhookPayload(created.secret, timestamp, call.body),
    )

    const summary = service.listDeliveries(created.subscription.id)[0]!
    expect(summary.status).toBe('success')
    expect(summary.attempts).toBe(1)
    expect(summary.responseStatus).toBe(200)
  })

  test('retries with backoff and moves to dead after maxAttempts', async () => {
    const { service, clock, replies } = setup({ maxAttempts: 2 })
    const created = create(service)
    replies.push(
      { ok: false, status: 500, error: 'http_500' },
      { ok: false, status: 502, error: 'http_502' },
    )
    service.publish({ kind: 'project.created', data: {} })

    expect(await service.tick()).toBe(1)
    let summary = service.listDeliveries(created.subscription.id)[0]!
    expect(summary.status).toBe('pending')
    expect(summary.attempts).toBe(1)
    expect(summary.lastError).toBe('http_500')
    expect(summary.nextAttemptAt).toBe(new Date(START.getTime() + 30_000).toISOString())

    clock.value = new Date(START.getTime() + 30_000)
    expect(await service.tick()).toBe(1)
    summary = service.listDeliveries(created.subscription.id)[0]!
    expect(summary.status).toBe('dead')
    expect(summary.attempts).toBe(2)
  })

  test('does not claim events before their backoff deadline', async () => {
    const { service, clock, replies } = setup()
    create(service)
    replies.push({ ok: false, status: 500, error: 'http_500' })
    service.publish({ kind: 'project.created', data: {} })
    await service.tick()
    clock.value = new Date(START.getTime() + 29_000)
    expect(await service.tick()).toBe(0)
    clock.value = new Date(START.getTime() + 30_000)
    expect(await service.tick()).toBe(1)
  })

  test('sendTest delivers immediately and records the probe', async () => {
    const { service, delivered } = setup()
    const created = create(service)
    const result = await service.sendTest(created.subscription.id)
    expect(result?.ok).toBe(true)
    expect(result?.deliveryId).toBeGreaterThan(0)
    expect(delivered[0]!.headers['x-hundred-artisans-event']).toBe('webhook.test')
    const summary = service.listDeliveries(created.subscription.id)[0]!
    expect(summary.eventKind).toBe('webhook.test')
    expect(summary.status).toBe('success')
  })

  test('recovers deliveries whose lock went stale', async () => {
    const { db, service, clock } = setup()
    const created = create(service)
    service.publish({ kind: 'project.created', data: {} })
    db.prepare(
      "update webhook_deliveries set status = 'delivering', locked_at = ? where subscription_id = ?",
    ).run(new Date(START.getTime() - 60_000).toISOString(), created.subscription.id)

    expect(await service.tick()).toBe(1)
    const summary = service.listDeliveries(created.subscription.id)[0]!
    expect(summary.status).toBe('success')
    void clock
  })

  test('without a secrets key create/rotate fail closed and delivery stays pending', async () => {
    const { db, service } = setup()
    const created = create(service)

    // 同一份库上换一个没有主密钥的实例：既有订阅仍在，投递只能记固定错误码。
    const noKey = new WebhookService({
      db,
      now: () => START,
      secretsKey: null,
      policy: POLICY,
      deliver: async () => ({ ok: true, status: 200 }),
    })
    expect(() => create(noKey)).toThrow(SecretsKeyMissingError)
    expect(() => noKey.rotateSecret(created.subscription.id)).toThrow(SecretsKeyMissingError)

    noKey.publish({ kind: 'project.created', data: {} })
    expect(await noKey.tick()).toBe(1)
    const summary = noKey.listDeliveries(created.subscription.id)[0]!
    expect(summary.status).toBe('pending')
    expect(summary.attempts).toBe(1)
    expect(summary.lastError).toBe('secrets_key_missing')
  })
})
