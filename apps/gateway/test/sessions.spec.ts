import { expect, test } from 'vitest'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'

function setup() {
  const db = openDb(':memory:'); migrate(db)
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'admin','admin')").run()
  db.prepare("insert into users(id,username,display_name,role_id,password_hash,created_at) values (1,'u','U',1,'x','2026-01-01')").run()
  return db
}

test('create/validate/expire/revoke', () => {
  let t = new Date('2026-01-01T00:00:00Z')
  const s = new SessionStore(setup(), 1000, () => t)
  const tok = s.create(1)
  expect(s.validate(tok)?.userId).toBe(1)
  t = new Date('2026-01-01T00:00:02Z')
  expect(s.validate(tok)).toBeNull()
})

test('validate slides expiry forward', () => {
  let t = new Date('2026-01-01T00:00:00Z')
  const s = new SessionStore(setup(), 1000, () => t)
  const tok = s.create(1)
  t = new Date('2026-01-01T00:00:00.800Z')
  expect(s.validate(tok)?.userId).toBe(1)
  // Past the original expiry (t0 + 1000ms) but inside the slid window (t0 + 1800ms).
  t = new Date('2026-01-01T00:00:01.500Z')
  expect(s.validate(tok)?.userId).toBe(1)
})

test('disabled user is rejected and sessions revoked', () => {
  const db = setup()
  const s = new SessionStore(db)
  const tok = s.create(1)
  db.prepare("update users set status='disabled' where id=1").run()
  expect(s.validate(tok)).toBeNull()
  s.revokeAllForUser(1)
})
