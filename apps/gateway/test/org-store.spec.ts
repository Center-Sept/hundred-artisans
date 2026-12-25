import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { openDb } from '../src/db'
import { migrate } from '../src/migrate'
import { OrgStore, OrgStoreError } from '../src/org/store'
import { ProjectStore } from '../src/projects/store'

const NOW = '2026-06-01T00:00:00.000Z'
const PAST = '2026-01-01T00:00:00.000Z'

type Db = ReturnType<typeof openDb>

function freshDb(): Db {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id, parent_id, name, kind) values (1, null, '管理员', 'admin'), (2, null, '开发', 'category')",
  ).run()
  const insertUser = db.prepare(
    `insert into users (id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (?, ?, ?, ?, 'x', ?, '2026-01-01T00:00:00.000Z', 0)`,
  )
  insertUser.run(1, 'root', 'Root', 1, 'active')
  insertUser.run(2, 'alice', 'Alice', 2, 'active')
  insertUser.run(3, 'bob', 'Bob', 2, 'active')
  insertUser.run(4, 'carol', 'Carol', 2, 'disabled')
  return db
}

function expectError(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code)
    return
  }
  throw new Error(`expected error ${code}`)
}

test('009 migrates an old database additively: org tables, project column, idempotent', () => {
  const db = openDb(':memory:')
  const old = ['001-init.sql', '002-tenant.sql', '003-user-secrets.sql', '004-projects.sql']
  for (const file of old) {
    db.exec(readFileSync(new URL(`../src/migrations/${file}`, import.meta.url), 'utf8'))
    db.prepare('insert into schema_migrations (version, applied_at) values (?, ?)').run(
      file,
      new Date().toISOString(),
    )
  }
  db.prepare(
    "insert into roles(id, parent_id, name, kind) values (1, null, '管理员', 'admin')",
  ).run()
  db.prepare(
    `insert into users (id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (1, 'root', 'Root', 1, 'x', 'active', '2026-01-01T00:00:00.000Z', 0)`,
  ).run()
  migrate(db)

  expect(db.prepare("select name from sqlite_master where type = 'table' and name = 'org_units'").get()).toBeTruthy()
  const columns = db.pragma('table_info(projects)') as Array<{ name: string }>
  expect(columns.map((column) => column.name)).toContain('org_unit_id')
  const version = db
    .prepare("select version from schema_migrations where version = '009-org.sql'")
    .get() as { version: string }
  expect(version.version).toBe('009-org.sql')

  // 再跑一次不会重复应用（migrate 自身保证），数据与结构保持可用。
  migrate(db)
  expect(db.prepare('select count(*) as count from org_units').get()).toEqual({ count: 0 })
})

test('unit tree: create, sibling names, paths, depths, and tree shape', () => {
  const db = freshDb()
  const store = new OrgStore(db)
  const group = store.createUnit({ parentId: null, name: '企业', kind: 'group' })
  const rd = store.createUnit({ parentId: group.id, name: '研发中心', kind: 'company' })
  const platform = store.createUnit({ parentId: rd.id, name: '平台组', kind: 'department' })
  const ops = store.createUnit({ parentId: rd.id, name: '运维组', kind: 'department' })

  expect(store.getUnit(group.id)?.path).toBe(`/${group.id}/`)
  expect(store.getUnit(rd.id)?.path).toBe(`/${group.id}/${rd.id}/`)
  expect(store.getUnit(platform.id)?.path).toBe(`/${group.id}/${rd.id}/${platform.id}/`)
  expect(store.getUnit(platform.id)?.depth).toBe(2)

  const tree = store.tree(NOW)
  expect(tree).toHaveLength(1)
  expect(tree[0].name).toBe('企业')
  expect(tree[0].children.map((unit) => unit.name)).toEqual(['研发中心'])
  expect(tree[0].children[0].children.map((unit) => unit.name)).toEqual(['平台组', '运维组'])

  expectError(
    () => store.createUnit({ parentId: rd.id, name: '平台组', kind: 'department' }),
    'name_taken',
  )
  expectError(
    () => store.createUnit({ parentId: 999, name: '不存在', kind: 'department' }),
    'parent_not_found',
  )
  expect(store.getUnit(ops.id)?.depth).toBe(2)
})

test('move updates the whole subtree path and rejects cycles', () => {
  const db = freshDb()
  const store = new OrgStore(db)
  const group = store.createUnit({ parentId: null, name: '企业', kind: 'group' })
  const rd = store.createUnit({ parentId: group.id, name: '研发中心', kind: 'company' })
  const platform = store.createUnit({ parentId: rd.id, name: '平台组', kind: 'department' })
  const lab = store.createUnit({ parentId: platform.id, name: '实验室', kind: 'virtual' })
  const ops = store.createUnit({ parentId: group.id, name: '运维中心', kind: 'company' })

  store.moveUnit(rd.id, null)
  expect(store.getUnit(rd.id)?.depth).toBe(0)
  expect(store.getUnit(platform.id)?.path).toBe(`/${rd.id}/${platform.id}/`)
  expect(store.getUnit(lab.id)?.path).toBe(`/${rd.id}/${platform.id}/${lab.id}/`)

  store.moveUnit(rd.id, ops.id)
  expect(store.getUnit(lab.id)?.path).toBe(
    `/${group.id}/${ops.id}/${rd.id}/${platform.id}/${lab.id}/`,
  )
  expect(store.getUnit(lab.id)?.depth).toBe(4)

  expectError(() => store.moveUnit(rd.id, platform.id), 'parent_cycle')
  expectError(() => store.moveUnit(rd.id, rd.id), 'parent_cycle')
})

test('archive guards: children, memberships (including future), projects; history stays', () => {
  const db = freshDb()
  const store = new OrgStore(db)
  const group = store.createUnit({ parentId: null, name: '企业', kind: 'group' })
  const dept = store.createUnit({ parentId: group.id, name: '平台组', kind: 'department' })
  const sub = store.createUnit({ parentId: dept.id, name: '小组', kind: 'virtual' })

  expectError(() => store.archiveUnit(dept.id, NOW), 'unit_has_children')
  store.archiveUnit(sub.id, NOW)
  expect(store.getUnit(sub.id)?.status).toBe('archived')

  // 未来生效的任职也算“未结束”，必须阻止归档。
  const membership = store.assignMembership({
    userId: 2,
    unitId: dept.id,
    effectiveFrom: '2026-07-01T00:00:00.000Z',
    effectiveTo: null,
  })
  expectError(() => store.archiveUnit(dept.id, NOW), 'unit_has_members')
  store.endMembership(membership.id, '2026-06-01T00:00:00.000Z')
  expect(store.getMembership(membership.id, NOW)?.active).toBe(false)

  const projectStore = new ProjectStore(db)
  const projectId = projectStore.create({
    name: '绑定项目',
    description: '',
    createdBy: 1,
    orgUnitId: dept.id,
  })
  expectError(() => store.archiveUnit(dept.id, NOW), 'unit_has_projects')
  projectStore.update(projectId, { orgUnitId: null })
  store.archiveUnit(dept.id, NOW)
  expect(store.getUnit(dept.id)?.status).toBe('archived')
  // 归档只改状态，不删任职历史。
  expect(store.listMembers(dept.id, NOW)).toHaveLength(1)
})

test('memberships: multi-post, primary, effective windows, overlap, end and promotion', () => {
  const db = freshDb()
  const store = new OrgStore(db)
  const group = store.createUnit({ parentId: null, name: '企业', kind: 'group' })
  const dept = store.createUnit({ parentId: group.id, name: '平台组', kind: 'department' })

  const first = store.assignMembership({
    userId: 2,
    unitId: group.id,
    title: '研发负责人',
    role: 'manager',
    effectiveFrom: PAST,
    effectiveTo: null,
  })
  expect(first.isPrimary).toBe(true)
  const second = store.assignMembership({
    userId: 2,
    unitId: dept.id,
    title: '平台组长',
    role: 'member',
    effectiveFrom: PAST,
    effectiveTo: null,
  })
  expect(second.isPrimary).toBe(false)

  const mine = store.listMyMemberships(2, NOW)
  expect(mine).toHaveLength(2)
  expect(mine[0].orgUnitName).toBe('企业')
  expect(mine[0].unitPath).toEqual(['企业'])
  expect(mine[1].unitPath).toEqual(['企业', '平台组'])
  expect(mine[0].isPrimary).toBe(true)

  // 祖先 manager 覆盖后代：alice 在平台组只是 member，但对平台组有管理权。
  expect(store.orgRole(2, dept.id, NOW)).toBe('manager')

  // 只在子单元任职的 bob：子单元有成员权限，但不能反推到祖先。
  store.assignMembership({
    userId: 3,
    unitId: dept.id,
    effectiveFrom: PAST,
    effectiveTo: null,
  })
  expect(store.orgRole(3, dept.id, NOW)).toBe('member')
  expect(store.orgRole(3, group.id, NOW)).toBeNull()
  expect(store.orgRole(2, group.id, NOW)).toBe('manager')

  // 重叠任职拒绝；非重叠历史允许。
  expectError(
    () =>
      store.assignMembership({
        userId: 2,
        unitId: dept.id,
        effectiveFrom: '2026-02-01T00:00:00.000Z',
        effectiveTo: null,
      }),
    'membership_overlap',
  )
  const historical = store.assignMembership({
    userId: 2,
    unitId: dept.id,
    effectiveFrom: '2025-01-01T00:00:00.000Z',
    effectiveTo: '2025-12-31T23:59:59.999Z',
  })
  expect(store.getMembership(historical.id, NOW)?.active).toBe(false)
  expectError(
    () =>
      store.assignMembership({
        userId: 2,
        unitId: dept.id,
        effectiveFrom: '2026-06-01T00:00:00.000Z',
        effectiveTo: '2026-05-01T00:00:00.000Z',
      }),
    'invalid_effective_range',
  )

  // 结束主岗后自动把另一段生效中的任职升为主岗。
  store.endMembership(first.id, NOW)
  const afterEnd = store.listMyMemberships(2, NOW)
  expect(afterEnd).toHaveLength(1)
  expect(afterEnd[0].orgUnitName).toBe('平台组')
  expect(afterEnd[0].isPrimary).toBe(true)
  expectError(() => store.endMembership(first.id, NOW), 'membership_ended')

  // 显式设主岗会清掉其他主岗。
  const third = store.assignMembership({
    userId: 2,
    unitId: store.createUnit({ parentId: null, name: '虚拟组', kind: 'virtual' }).id,
    effectiveFrom: PAST,
    effectiveTo: null,
    isPrimary: true,
  })
  expect(third.isPrimary).toBe(true)
  const active = store.listMyMemberships(2, NOW)
  expect(active.filter((entry) => entry.isPrimary)).toHaveLength(1)
  expect(active.find((entry) => entry.isPrimary)?.orgUnitName).toBe('虚拟组')

  // 停用用户不能任职；结束时间早于生效时间被拒绝。
  expectError(
    () =>
      store.assignMembership({
        userId: 4,
        unitId: dept.id,
        effectiveFrom: PAST,
        effectiveTo: null,
      }),
    'user_disabled',
  )
})

test('project binding only accepts an active org unit', () => {
  const db = freshDb()
  const store = new OrgStore(db)
  const unit = store.createUnit({ parentId: null, name: '企业', kind: 'group' })
  const projectStore = new ProjectStore(db)

  expectError(
    () => projectStore.create({ name: '坏绑定', description: '', createdBy: 1, orgUnitId: 999 }),
    'org_unit_invalid',
  )
  const projectId = projectStore.create({
    name: '好绑定',
    description: '',
    createdBy: 1,
    orgUnitId: unit.id,
  })
  expect(projectStore.detailFor(1, projectId)?.orgUnitName).toBe('企业')

  // 有绑定项目时不能归档；解绑后归档成功，归档单元不再接受新绑定。
  expectError(() => store.archiveUnit(unit.id), 'unit_has_projects')
  projectStore.update(projectId, { orgUnitId: null })
  store.archiveUnit(unit.id)
  expectError(() => projectStore.update(projectId, { orgUnitId: unit.id }), 'org_unit_invalid')
  expect(projectStore.detailFor(1, projectId)?.orgUnitName).toBeNull()
})
