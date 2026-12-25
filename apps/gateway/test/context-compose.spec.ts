import { expect, test } from 'vitest'
import { composeForUser, lintContext } from '../src/context/compose.js'
import { ContextStore } from '../src/context/store.js'
import { migrate, openDb } from '../src/db.js'

type Db = ReturnType<typeof openDb>

function setup(): { db: Db; store: ContextStore } {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id, parent_id, name, kind) values (1, null, '研发', 'category'), (2, 1, '后端开发', 'category')",
  ).run()
  db.prepare(
    `insert into users (id, username, display_name, role_id, password_hash, status, created_at, must_change_password)
     values (1, 'alice', 'Alice', 2, 'x', 'active', '2026-01-01T00:00:00.000Z', 0),
            (2, 'bob', 'Bob', 2, 'x', 'active', '2026-01-01T00:00:00.000Z', 0)`,
  ).run()
  // 004 的默认项目 id=1；alice 是成员，bob 不是。
  db.prepare(
    "insert into project_members(project_id, user_id, role, created_at) values (1, 1, 'member', '2026-01-01T00:00:00.000Z')",
  ).run()
  return { db, store: new ContextStore(db) }
}

const NOW_A = new Date('2026-12-08T10:00:00.000Z')
const NOW_B = new Date('2026-12-09T18:30:00.000Z')

test('composes system → role chain → projects → user in order', () => {
  const { store } = setup()
  store.create({ scope: 'role', scopeId: 1, slug: 'base', title: '根角色', body: 'root' })
  store.create({ scope: 'role', scopeId: 2, slug: 'leaf', title: '叶角色', body: 'leaf' })
  store.create({ scope: 'project', scopeId: 1, slug: 'flow', title: '项目流程', body: 'flow' })
  store.create({ scope: 'user', scopeId: 1, slug: 'prefs', title: '我的偏好', body: 'prefs' })

  const effective = composeForUser(store, 1, 2, { budget: 12000, now: NOW_A })
  const ids = effective.notes.map((note) => note.id)
  expect(ids).toEqual([
    'system/safety',
    'system/tool-contracts',
    'system/workspace',
    'role/1/base',
    'role/2/leaf',
    'project/1/flow',
    'user/1/prefs',
  ])
  const headingOrder = ['## 系统', '## 角色 1', '## 角色 2', '## 项目 1', '## 我的笔记']
  const positions = headingOrder.map((heading) => effective.markdown.indexOf(heading))
  expect(positions.every((position) => position >= 0)).toBe(true)
  expect([...positions].sort((a, b) => a - b)).toEqual(positions)
})

test('a more specific layer overrides the same slug entirely', () => {
  const { store } = setup()
  store.create({ scope: 'system', scopeId: 0, slug: 'shared', title: '系统版', body: '系统正文' })
  store.create({ scope: 'user', scopeId: 1, slug: 'shared', title: '用户版', body: '用户正文' })

  const effective = composeForUser(store, 1, 2, { now: NOW_A })
  expect(effective.notes.map((note) => note.id)).not.toContain('system/shared')
  const shared = effective.notes.filter((note) => note.slug === 'shared')
  expect(shared).toHaveLength(1)
  expect(shared[0]).toMatchObject({ id: 'user/1/shared', title: '用户版' })
  expect(effective.markdown).toContain('用户正文')
  expect(effective.markdown).not.toContain('系统正文')
})

test('system/safety is a human baseline and cannot be shadowed by a lower layer', () => {
  const { db, store } = setup()
  // 模拟「写入侧保留 slug 守卫」上线前已存在的历史数据：直接落库 user/safety。
  db.prepare(
    `insert into context_notes (scope, scope_id, slug, title, body, status, source, version, created_at, updated_at)
     values ('user', 1, 'safety', '用户版安全', 'user-safety-body', 'active', 'manual', 1,
             '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  ).run()

  const systemSafety = store.getBySlug('system', 0, 'safety')
  expect(systemSafety).not.toBeNull()

  const effective = composeForUser(store, 1, 2, { now: NOW_A })
  const safety = effective.notes.filter((note) => note.slug === 'safety')
  expect(safety).toHaveLength(1)
  expect(safety[0]?.id).toBe('system/safety')
  expect(effective.markdown).not.toContain('user-safety-body')
  expect(effective.markdown).toContain(systemSafety!.title)
})

test('role chain inherits root notes and the leaf can override a root slug', () => {
  const { store } = setup()
  store.create({ scope: 'role', scopeId: 1, slug: 'mode', title: '根', body: '根内容' })
  store.create({ scope: 'role', scopeId: 2, slug: 'mode', title: '叶', body: '叶内容' })
  const effective = composeForUser(store, 1, 2, { now: NOW_A })
  expect(effective.notes.filter((note) => note.slug === 'mode')).toHaveLength(1)
  expect(effective.markdown).toContain('叶内容')
  expect(effective.markdown).not.toContain('根内容')
})

test('project notes only reach members', () => {
  const { store } = setup()
  store.create({ scope: 'project', scopeId: 1, slug: 'flow', title: '项目流程', body: 'only-members' })
  const member = composeForUser(store, 1, 2, { now: NOW_A })
  const stranger = composeForUser(store, 2, 2, { now: NOW_A })
  expect(member.markdown).toContain('only-members')
  expect(stranger.markdown).not.toContain('only-members')
  expect(stranger.graph.links['project/1/flow']).toBeUndefined()
})

test('fingerprint is content-addressed: stable across time, changes with content', () => {
  const { store } = setup()
  const first = composeForUser(store, 1, 2, { now: NOW_A })
  const second = composeForUser(store, 1, 2, { now: NOW_B })
  expect(second.fingerprint).toBe(first.fingerprint)
  expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/)
  expect(first.markdown).not.toBe(second.markdown)

  const note = store.create({ scope: 'user', scopeId: 1, slug: 'extra', title: '附加', body: 'new' })
  const third = composeForUser(store, 1, 2, { now: NOW_A })
  expect(third.fingerprint).not.toBe(first.fingerprint)
  store.update(note.id, { body: 'changed' })
  const fourth = composeForUser(store, 1, 2, { now: NOW_A })
  expect(fourth.fingerprint).not.toBe(third.fingerprint)
})

test('budget omits whole notes, lists them, and an empty result has an empty fingerprint', () => {
  const { store } = setup()
  const effective = composeForUser(store, 1, 2, { budget: 200, now: NOW_A })
  expect(effective.notes).toHaveLength(0)
  expect(effective.markdown).toBe('')
  expect(effective.fingerprint).toBe('')
  expect(effective.omitted.length).toBeGreaterThanOrEqual(3)

  const generous = composeForUser(store, 1, 2, { budget: 12000, now: NOW_A })
  expect(generous.notes.length).toBe(3)
  expect(generous.omitted).toEqual([])
})

test('links to invisible notes are downgraded; visible links survive', () => {
  const { store } = setup()
  store.create({
    scope: 'user',
    scopeId: 1,
    slug: 'prefs',
    title: '我的偏好',
    body: '参考 [[system/workspace|工作区]]；别人的 [[user/2/secret]] 不可见；' +
      '还有 [[system/nowhere]] 是断链。',
  })
  const effective = composeForUser(store, 1, 2, { now: NOW_A })
  expect(effective.markdown).toContain('[[system/workspace|工作区]]')
  expect(effective.markdown).not.toContain('[[user/2/secret]]')
  expect(effective.markdown).toContain('user/2/secret')
  expect(effective.markdown).toContain('system/nowhere')
  // 链接图仍记录原始目标（管理台显示断链/反向链接）。
  expect(effective.graph.links['user/1/prefs']).toEqual([
    'system/workspace',
    'user/2/secret',
    'system/nowhere',
  ])
  expect(effective.graph.backlinks['system/workspace']).toEqual(['user/1/prefs'])
})

test('lint reports broken links, invalid ids, orphan scopes and system over-budget', () => {
  const { db, store } = setup()
  store.create({ scope: 'user', scopeId: 1, slug: 'bad', title: '坏链接', body: '[[system/missing]] [[nope]]' })
  store.create({ scope: 'role', scopeId: 99, slug: 'ghost', title: '孤儿', body: '' })
  db.prepare(
    `insert into context_notes (scope, scope_id, slug, title, body, status, source, version, created_at, updated_at)
     values ('user', 1, 'huge', '超大', ?, 'active', 'manual', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  ).run('x'.repeat(4100))

  const findings = lintContext(store, { budget: 12000 })
  const kinds = findings.map((finding) => finding.kind)
  expect(kinds).toContain('broken_link')
  expect(kinds).toContain('invalid_link')
  expect(kinds).toContain('orphan_scope')
  expect(kinds).toContain('oversized_note')
  expect(findings.find((finding) => finding.kind === 'broken_link')?.id).toBe('user/1/bad')

  const tight = lintContext(store, { budget: 10 })
  expect(tight.some((finding) => finding.kind === 'system_over_budget')).toBe(true)
})
