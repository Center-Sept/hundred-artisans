import { randomBytes } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import { openDb, migrate } from '../src/db'
import { WebhookStore } from '../src/webhooks/store'
import {
  decryptWebhookSecret,
  encryptWebhookSecret,
  generateWebhookSecret,
} from '../src/webhooks/security'

const NOW = '2026-12-10T08:00:00.000Z'
const KEY = randomBytes(32)

type Db = ReturnType<typeof openDb>

function setup(): { db: Db; store: WebhookStore } {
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
     values (101,'Alpha','','0',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z'),
            (102,'Beta','','0',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`,
  ).run()
  return { db, store: new WebhookStore(db) }
}

function createSubscription(
  store: WebhookStore,
  overrides: Partial<{
    name: string
    events: Parameters<WebhookStore['create']>[0]['events']
    projectId: number | null
    secret: string
  }> = {},
): { id: number; secret: string } {
  const secret = overrides.secret ?? generateWebhookSecret()
  const subscription = store.create(
    {
      name: overrides.name ?? 'Hooks',
      url: 'https://hooks.example.com/dsh',
      events: overrides.events ?? ['project.created', 'project.updated'],
      projectId: overrides.projectId === undefined ? null : overrides.projectId,
      createdBy: 2,
      nowIso: NOW,
    },
    (id) => encryptWebhookSecret(KEY, id, secret),
  )
  return { id: subscription.id, secret }
}

describe('WebhookStore', () => {
  test('creates a subscription, seals the secret and never exposes it in reads', () => {
    const { db, store } = setup()
    const { id, secret } = createSubscription(store)

    const subscription = store.get(id)!
    expect(subscription.name).toBe('Hooks')
    expect(subscription.events).toEqual(['project.created', 'project.updated'])
    expect(subscription.createdByUsername).toBe('alice')
    expect(subscription.enabled).toBe(true)
    expect(JSON.stringify(subscription)).not.toContain(secret)

    const record = store.getSecret(id)!
    expect(decryptWebhookSecret(KEY, id, record)).toBe(secret)
    const row = db
      .prepare('select secret_ciphertext from webhook_subscriptions where id = ?')
      .get(id) as { secret_ciphertext: Buffer }
    expect(row.secret_ciphertext.toString('utf8')).not.toContain(secret)
  })

  test('rotates the secret in place', () => {
    const { store } = setup()
    const { id } = createSubscription(store)
    const fresh = generateWebhookSecret()
    const updated = store.rotateSecret(
      id,
      (subscriptionId) => encryptWebhookSecret(KEY, subscriptionId, fresh),
      NOW,
    )
    expect(updated?.id).toBe(id)
    expect(decryptWebhookSecret(KEY, id, store.getSecret(id)!)).toBe(fresh)
  })

  test('matches subscriptions by event kind and project scope', () => {
    const { store } = setup()
    const global = createSubscription(store, {
      events: ['project.created', 'api_key.created'],
    })
    const alpha = createSubscription(store, {
      events: ['project.created'],
      projectId: 101,
    })
    const disabled = createSubscription(store, {
      events: ['project.created'],
    })
    store.disable(disabled.id, 'manual', NOW)

    expect(store.matchingIds('project.created', 101).sort()).toEqual([global.id, alpha.id].sort())
    expect(store.matchingIds('project.created', 102)).toEqual([global.id])
    expect(store.matchingIds('project.created', undefined)).toEqual([global.id])
    expect(store.matchingIds('api_key.created', 102)).toEqual([global.id])
    expect(store.matchingIds('webhook.test', 101)).toEqual([])
  })

  test('enqueue is idempotent per subscription and event id', () => {
    const { db, store } = setup()
    const { id } = createSubscription(store)
    const first = store.enqueue(id, 'evt-1', 'project.created', '{}', NOW)
    const second = store.enqueue(id, 'evt-1', 'project.created', '{}', NOW)
    expect(second).toBe(first)
    const count = db
      .prepare('select count(*) as n from webhook_deliveries where subscription_id = ?')
      .get(id) as { n: number }
    expect(count.n).toBe(1)
  })

  test('claims due deliveries, locks them and resets stale locks', () => {
    const { store } = setup()
    const { id } = createSubscription(store)
    const deliveryId = store.enqueue(id, 'evt-1', 'project.created', '{}', NOW)

    expect(store.claimDue(NOW, 10)).toHaveLength(1)
    expect(store.claimDue(NOW, 10)).toHaveLength(0)
    expect(store.listDeliveries(id, 10)[0]!.status).toBe('delivering')

    // 未过期不回收；超过两倍超时 + 30s 才回收。
    expect(store.resetStale('2026-12-10T07:00:00.000Z', NOW)).toBe(0)
    expect(store.resetStale('2026-12-10T08:10:00.000Z', NOW)).toBe(1)
    expect(store.listDeliveries(id, 10)[0]!.status).toBe('pending')
  })

  test('claimById only claims pending rows', () => {
    const { store } = setup()
    const { id } = createSubscription(store)
    const deliveryId = store.enqueue(id, 'evt-1', 'project.created', '{}', NOW)
    expect(store.claimById(deliveryId + 1, NOW)).toBeUndefined()
    const claimed = store.claimById(deliveryId, NOW)
    expect(claimed?.id).toBe(deliveryId)
    expect(store.claimById(deliveryId, NOW)).toBeUndefined()
  })

  test('finish records success/dead and counts attempts', () => {
    const { store } = setup()
    const { id } = createSubscription(store)
    const deliveryId = store.enqueue(id, 'evt-1', 'project.created', '{}', NOW)
    store.claimById(deliveryId, NOW)
    store.finish(deliveryId, {
      status: 'pending',
      responseStatus: 500,
      lastError: 'http_500',
      nextAttemptAt: '2026-12-10T08:00:30.000Z',
      deliveredAt: null,
      nowIso: NOW,
    })
    let summary = store.listDeliveries(id, 10)[0]!
    expect(summary.status).toBe('pending')
    expect(summary.attempts).toBe(1)
    expect(summary.lastError).toBe('http_500')

    store.claimDue('2026-12-10T08:00:31.000Z', 10)
    store.finish(deliveryId, {
      status: 'success',
      responseStatus: 200,
      lastError: null,
      nextAttemptAt: '2026-12-10T08:00:31.000Z',
      deliveredAt: '2026-12-10T08:00:31.000Z',
      nowIso: '2026-12-10T08:00:31.000Z',
    })
    summary = store.listDeliveries(id, 10)[0]!
    expect(summary.status).toBe('success')
    expect(summary.attempts).toBe(2)
    expect(summary.deliveredAt).toBe('2026-12-10T08:00:31.000Z')
    expect(store.get(id)!.lastSuccessAt).toBe('2026-12-10T08:00:31.000Z')
  })

  test('re-enabling clears the disabled reason', () => {
    const { store } = setup()
    const { id } = createSubscription(store)
    expect(store.disable(id, 'receiver down', NOW)!.disabledReason).toBe('receiver down')
    const enabled = store.update(id, { enabled: true }, NOW)!
    expect(enabled.enabled).toBe(true)
    expect(enabled.disabledReason).toBeNull()
  })

  test('deleting a project cascades its subscriptions and deliveries', () => {
    const { db, store } = setup()
    const { id } = createSubscription(store, { projectId: 101 })
    store.enqueue(id, 'evt-1', 'project.created', '{}', NOW)
    db.prepare('delete from projects where id = 101').run()
    expect(store.get(id)).toBeUndefined()
    const rows = db
      .prepare('select count(*) as n from webhook_deliveries where subscription_id = ?')
      .get(id) as { n: number }
    expect(rows.n).toBe(0)
  })
})
