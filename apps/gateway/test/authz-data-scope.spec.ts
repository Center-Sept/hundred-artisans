import { expect, test } from 'vitest'
import { openDb, migrate } from '../src/db'
import { AuditLog } from '../src/audit'
import {
  auditScopePredicate,
  projectScopePredicate,
} from '../src/authz/data-scope'

function freshDb() {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id, parent_id, name, kind) values (1, null, '管理员', 'admin'), (2, null, '开发', 'category')",
  ).run()
  const insertUser = db.prepare(
    `insert into users (id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (?, ?, ?, ?, 'x', 'active', '2026-01-01T00:00:00.000Z', 0)`,
  )
  insertUser.run(1, 'alice', 'Alice', 2)
  insertUser.run(2, 'bob', 'Bob', 2)
  insertUser.run(3, 'carol', 'Carol', 2)
  insertUser.run(100, 'root', 'Root', 1)
  const insertProject = db.prepare(
    `insert into projects (id, name, description, is_system, created_by, created_at, updated_at)
     values (?, ?, '', 0, null, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  )
  insertProject.run(10, 'Alpha')
  insertProject.run(20, 'Beta')
  const insertMember = db.prepare(
    `insert into project_members (project_id, user_id, role, created_at)
     values (?, ?, ?, '2026-01-01T00:00:00.000Z')`,
  )
  insertMember.run(10, 1, 'member')
  insertMember.run(10, 2, 'owner')
  insertMember.run(20, 3, 'member')
  return db
}

const NOW = '2026-06-01T00:00:00.000Z'
const PAST = '2026-01-01T00:00:00.000Z'

function seedOrg(db: ReturnType<typeof freshDb>): {
  group: number
  dept: number
  sub: number
  other: number
} {
  const now = PAST
  const insertUnit = db.prepare(
    `insert into org_units (id, parent_id, name, kind, path, depth, sort, status, created_at, updated_at)
     values (?, ?, ?, 'department', '', 0, 0, 'active', ?, ?)`,
  )
  const insertMembership = db.prepare(
    `insert into user_org_memberships
       (user_id, org_unit_id, title, role, is_primary, effective_from, effective_to, created_at, updated_at)
     values (?, ?, '', ?, 0, ?, null, ?, ?)`,
  )
  const create = db.transaction(() => {
    insertUnit.run(100, null, '企业', now, now)
    insertUnit.run(101, 100, '研发中心', now, now)
    insertUnit.run(102, 101, '平台组', now, now)
    insertUnit.run(200, null, '其他公司', now, now)
    db.prepare(
      `update org_units set path = '/100/', depth = 0 where id = 100`,
    ).run()
    db.prepare(
      `update org_units set path = '/100/101/', depth = 1 where id = 101`,
    ).run()
    db.prepare(
      `update org_units set path = '/100/101/102/', depth = 2 where id = 102`,
    ).run()
    db.prepare(
      `update org_units set path = '/200/', depth = 0 where id = 200`,
    ).run()
    // alice 是研发中心负责人；bob 在平台组；dave 也在平台组但只是成员。
    insertMembership.run(1, 101, 'manager', PAST, now, now)
    insertMembership.run(2, 102, 'member', PAST, now, now)
    insertMembership.run(3, 200, 'member', PAST, now, now)
    return { group: 100, dept: 101, sub: 102, other: 200 }
  })
  return create()
}

test('auditScopePredicate maps scopes to bound SQL predicates', () => {
  expect(auditScopePredicate('all', 1)).toBeNull()
  expect(auditScopePredicate('self', 7)).toEqual({ sql: 'actor_id = ?', params: [7] })
  const org = auditScopePredicate('org', 7, NOW)
  expect(org?.sql).toContain('user_org_memberships')
  expect(org?.sql).toContain("m1.role = 'manager'")
  expect(org?.params).toEqual([7, 7, NOW, NOW, NOW, NOW])
  const project = auditScopePredicate('project', 7)
  expect(project?.sql).toContain('project_members')
  expect(project?.params).toEqual([7])
})

test('projectScopePredicate maps project and org scopes to SQL predicates', () => {
  expect(projectScopePredicate('all', 1)).toBeNull()
  const project = projectScopePredicate('project', 1)
  expect(project?.sql).toContain('project_members')
  expect(project?.params).toEqual([1])
  expect(projectScopePredicate('self', 1)).toEqual({ sql: '1 = 0', params: [] })
  const org = projectScopePredicate('org', 1, NOW)
  expect(org?.sql).toContain('org_units')
  expect(org?.params).toEqual([1, NOW, NOW])
})

test('audit list applies self scope', () => {
  const db = freshDb()
  const audit = new AuditLog(db)
  audit.record({ kind: 'user.update', actorId: 1, target: 'alice' })
  audit.record({ kind: 'role.update', actorId: 2, target: 'dev' })
  audit.record({ kind: 'user.create', actorId: 3, target: 'carol' })
  audit.record({ kind: 'system.tick', actorId: null })

  const events = audit.list(10, 0, { scope: { scope: 'self', subjectId: 1 } })
  expect(events.map((event) => event.actorId)).toEqual([1])
  expect(audit.count({ scope: { scope: 'self', subjectId: 1 } })).toBe(1)
})

test('audit list applies project scope through shared project members', () => {
  const db = freshDb()
  const audit = new AuditLog(db)
  audit.record({ kind: 'user.update', actorId: 1, target: 'alice' })
  audit.record({ kind: 'role.update', actorId: 2, target: 'dev' })
  audit.record({ kind: 'user.create', actorId: 3, target: 'carol' })
  audit.record({ kind: 'system.tick', actorId: null })

  // alice 与 bob 同在 Alpha；carol 只在 Beta。
  const events = audit.list(10, 0, { scope: { scope: 'project', subjectId: 1 } })
  expect(events.map((event) => event.actorId).sort()).toEqual([1, 2])
  expect(audit.count({ scope: { scope: 'project', subjectId: 1 } })).toBe(2)
})

test('audit org scope: managers see their subtree, members see only themselves', () => {
  const db = freshDb()
  seedOrg(db)
  const audit = new AuditLog(db)
  audit.record({ kind: 'user.update', actorId: 1, target: 'alice' })
  audit.record({ kind: 'role.update', actorId: 2, target: 'bob' })
  audit.record({ kind: 'user.create', actorId: 3, target: 'carol' })
  audit.record({ kind: 'system.tick', actorId: null })

  // alice 是研发中心负责人：本人 + 平台组 bob（dave 不是用户）。
  const managerEvents = audit.list(10, 0, { scope: { scope: 'org', subjectId: 1 } })
  expect(managerEvents.map((event) => event.actorId).sort()).toEqual([1, 2])

  // bob 只是平台组成员：org 范围退化为只看自己。
  const memberEvents = audit.list(10, 0, { scope: { scope: 'org', subjectId: 2 } })
  expect(memberEvents.map((event) => event.actorId)).toEqual([2])

  // carol 在其他公司，看不到 alice/bob。
  const outsiderEvents = audit.list(10, 0, { scope: { scope: 'org', subjectId: 3 } })
  expect(outsiderEvents.map((event) => event.actorId)).toEqual([3])
})

test('project org scope: bound units include ancestors and descendants', () => {
  const db = freshDb()
  const units = seedOrg(db)
  const insertProject = db.prepare(
    `insert into projects (id, name, description, is_system, created_by, org_unit_id, created_at, updated_at)
     values (?, ?, '', 0, null, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  )
  insertProject.run(30, '集团项目', units.group)
  insertProject.run(31, '研发项目', units.dept)
  insertProject.run(32, '平台项目', units.sub)
  insertProject.run(33, '其他公司项目', units.other)

  const predicate = projectScopePredicate('org', 2, NOW)!
  const rows = db
    .prepare(`select id from projects p where ${predicate.sql} order by id`)
    .all(...predicate.params) as Array<{ id: number }>
  // bob 在平台组：能看到本组、上级研发中心、顶层集团绑定的项目；看不到别的公司。
  expect(rows.map((row) => row.id)).toEqual([30, 31, 32])

  const otherPredicate = projectScopePredicate('org', 3, NOW)!
  const otherRows = db
    .prepare(`select id from projects p where ${otherPredicate.sql} order by id`)
    .all(...otherPredicate.params) as Array<{ id: number }>
  expect(otherRows.map((row) => row.id)).toEqual([33])
})

test('audit list all scope is unfiltered', () => {
  const db = freshDb()
  const audit = new AuditLog(db)
  audit.record({ kind: 'user.update', actorId: 1, target: 'alice' })
  audit.record({ kind: 'role.update', actorId: 2, target: 'dev' })
  expect(audit.list(10, 0, { scope: { scope: 'all', subjectId: 1 } })).toHaveLength(2)
})
