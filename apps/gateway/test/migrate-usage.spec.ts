import { describe, expect, test } from 'vitest'
import { migrate, openDb } from '../src/db'

const NOW = '2026-12-14T08:00:00.000Z'

function setup(): ReturnType<typeof openDb> {
  const db = openDb(':memory:')
  migrate(db)
  return db
}

describe('migration 016 usage ledger', () => {
  test('creates the two usage tables and the reconciler index', () => {
    const db = setup()
    const tables = db
      .prepare(
        "select name from sqlite_master where type = 'table' and (name like '%usage%' or name = 'tenant_sessions')",
      )
      .all() as { name: string }[]
    const names = tables.map((row) => row.name).sort()
    expect(names).toEqual(['tenant_sessions', 'usage_http_minute'])

    const indexes = db
      .prepare(
        "select name from sqlite_master where type = 'index' and name in ('tenant_sessions_user_open_uq','usage_http_minute_user_idx','audit_events_tenant_kind_idx')",
      )
      .all() as { name: string }[]
    expect(indexes).toHaveLength(3)

    const head = db.prepare('select max(version) as version from schema_migrations').get() as {
      version: string
    }
    expect(head.version).toBe('016-usage-ledger.sql')
    db.close()
  })

  test('is idempotent on restart', () => {
    const db = setup()
    expect(migrate(db).applied).toEqual([])
    db.close()
  })

  test('partial unique index allows only one open session per user', () => {
    const db = setup()
    db.prepare(
      `insert into tenant_sessions (user_id, username, started_at, ended_at, end_reason, started_by, created_at, updated_at)
       values (1, 'root', ?, null, null, null, ?, ?)`,
    ).run(NOW, NOW, NOW)
    expect(() =>
      db
        .prepare(
          `insert into tenant_sessions (user_id, username, started_at, ended_at, end_reason, started_by, created_at, updated_at)
           values (1, 'root', ?, null, null, null, ?, ?)`,
        )
        .run(NOW, NOW, NOW),
    ).toThrow(/UNIQUE/)

    // 关闭后可以再开新区间。
    db.prepare("update tenant_sessions set ended_at = ?, end_reason = 'stop' where user_id = 1").run(
      NOW,
    )
    expect(() =>
      db
        .prepare(
          `insert into tenant_sessions (user_id, username, started_at, ended_at, end_reason, started_by, created_at, updated_at)
           values (1, 'root', ?, null, null, null, ?, ?)`,
        )
        .run(NOW, NOW, NOW),
    ).not.toThrow()
    db.close()
  })

  test('end_reason check rejects unknown reasons', () => {
    const db = setup()
    expect(() =>
      db
        .prepare(
          `insert into tenant_sessions (user_id, username, started_at, ended_at, end_reason, started_by, created_at, updated_at)
           values (2, 'alice', ?, ?, 'crash', null, ?, ?)`,
        )
        .run(NOW, NOW, NOW, NOW),
    ).toThrow(/CHECK/)
    db.close()
  })
})
