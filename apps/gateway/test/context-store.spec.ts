import { expect, test } from 'vitest'
import { contextNoteId } from '@hundred-artisans/shared'
import { ContextStore, ContextStoreError } from '../src/context/store.js'
import { migrate, openDb } from '../src/db.js'

type Db = ReturnType<typeof openDb>

/** 迁移后的内存库 + 两名用户 / 两级角色 / 一个项目。 */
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
  // 004 迁移自带一个默认项目（id 1）；这里只补成员关系，不重复建项目。
  db.prepare(
    "insert into project_members(project_id, user_id, role, created_at) values (1, 1, 'owner', '2026-01-01T00:00:00.000Z')",
  ).run()
  return { db, store: new ContextStore(db) }
}

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    if (error instanceof ContextStoreError) return error.code
    throw error
  }
  throw new Error('expected ContextStoreError')
}

test('migration seeds three human-baseline system notes', () => {
  const { store } = setup()
  const notes = store.list('system', 0)
  expect(notes.map((note) => note.slug)).toEqual(['safety', 'tool-contracts', 'workspace'])
  for (const note of notes) {
    expect(note.source).toBe('seed')
    expect(note.status).toBe('active')
    expect(note.version).toBe(1)
    expect(note.body.length).toBeLessThanOrEqual(1200)
  }
  expect(notes.find((note) => note.slug === 'workspace')?.body).toContain('~/workspace/enterprise')
})

test('create validates scope, scopeId, slug, title and body', () => {
  const { store } = setup()
  expect(codeOf(() => store.create({ scope: 'global' as never, scopeId: 0, slug: 'a', title: 'A', body: '' }))).toBe(
    'invalid_scope',
  )
  expect(codeOf(() => store.create({ scope: 'system', scopeId: 1, slug: 'a', title: 'A', body: '' }))).toBe(
    'invalid_scope_id',
  )
  expect(codeOf(() => store.create({ scope: 'user', scopeId: 0, slug: 'a', title: 'A', body: '' }))).toBe(
    'invalid_scope_id',
  )
  expect(codeOf(() => store.create({ scope: 'user', scopeId: 1, slug: 'Bad Slug', title: 'A', body: '' }))).toBe(
    'invalid_slug',
  )
  expect(codeOf(() => store.create({ scope: 'user', scopeId: 1, slug: 'a', title: '  ', body: '' }))).toBe(
    'invalid_title',
  )
  expect(codeOf(() => store.create({ scope: 'user', scopeId: 1, slug: 'a', title: 'A', body: 'x'.repeat(4001) }))).toBe(
    'invalid_body',
  )
})

test('non-system scopes cannot reuse the reserved safety slug', () => {
  const { store } = setup()
  expect(
    codeOf(() => store.create({ scope: 'user', scopeId: 1, slug: 'safety', title: 'S', body: '' })),
  ).toBe('invalid_slug')
  expect(
    codeOf(() => store.create({ scope: 'project', scopeId: 1, slug: 'safety', title: 'S', body: '' })),
  ).toBe('invalid_slug')
  expect(
    codeOf(() => store.createProposal({ scope: 'user', scopeId: 1, slug: 'safety', title: 'S', body: '' })),
  ).toBe('invalid_slug')
})

test('create rejects a duplicate (scope, scopeId, slug) but allows the same slug in another scope', () => {
  const { store } = setup()
  store.create({ scope: 'user', scopeId: 1, slug: 'prefs', title: '偏好', body: '中文' })
  expect(codeOf(() => store.create({ scope: 'user', scopeId: 1, slug: 'prefs', title: '偏好', body: '' }))).toBe(
    'note_exists',
  )
  const other = store.create({ scope: 'user', scopeId: 2, slug: 'prefs', title: '偏好', body: '' })
  expect(other.scopeId).toBe(2)
})

test('update stores the previous version and bumps version; no-op updates do not bump', () => {
  const { store } = setup()
  const note = store.create({ scope: 'system', scopeId: 0, slug: 'demo', title: '演示', body: 'v1' })
  const updated = store.update(note.id, { body: 'v2' })
  expect(updated.version).toBe(2)
  expect(updated.body).toBe('v2')
  const revisions = store.revisions(note.id)
  expect(revisions).toHaveLength(1)
  expect(revisions[0]).toMatchObject({ version: 1, body: 'v1', title: '演示' })
  const noop = store.update(note.id, { body: 'v2' })
  expect(noop.version).toBe(2)
  expect(store.revisions(note.id)).toHaveLength(1)
})

test('revert writes the old content as a new version without losing history', () => {
  const { store } = setup()
  const note = store.create({ scope: 'system', scopeId: 0, slug: 'demo', title: '演示', body: 'v1' })
  store.update(note.id, { body: 'v2' })
  const reverted = store.revert(note.id, 1)
  expect(reverted.body).toBe('v1')
  expect(reverted.version).toBe(3)
  expect(store.revisions(note.id).map((row) => row.version)).toEqual([2, 1])
  expect(codeOf(() => store.revert(note.id, 99))).toBe('revision_not_found')
})

test('archive hides a note from list but keeps it with includeArchived; upsert reactivates', () => {
  const { store } = setup()
  const note = store.create({ scope: 'user', scopeId: 1, slug: 'prefs', title: '偏好', body: 'v1' })
  store.archive(note.id)
  expect(store.list('user', 1)).toHaveLength(0)
  expect(store.list('user', 1, { includeArchived: true })).toHaveLength(1)
  const reactivated = store.upsertBySlug({
    scope: 'user',
    scopeId: 1,
    slug: 'prefs',
    title: '偏好',
    body: 'v2',
    source: 'manual',
  })
  expect(reactivated.status).toBe('active')
  expect(reactivated.body).toBe('v2')
  expect(reactivated.version).toBe(2)
})

test('roleChain walks root → leaf and ignores unknown roles and cycles', () => {
  const { store } = setup()
  expect(store.roleChain(2)).toEqual([1, 2])
  expect(store.roleChain(1)).toEqual([1])
  expect(store.roleChain(999)).toEqual([])
})

test('layersForUser orders system → role chain → projects by id → user and skips empty layers', () => {
  const { db, store } = setup()
  db.prepare(
    "insert into projects(id, name, description, created_by, created_at, updated_at) values (2, 'P2', '', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
  ).run()
  db.prepare(
    "insert into project_members(project_id, user_id, role, created_at) values (2, 1, 'member', '2026-01-01T00:00:00.000Z')",
  ).run()
  store.create({ scope: 'role', scopeId: 1, slug: 'base', title: '基础', body: '' })
  store.create({ scope: 'role', scopeId: 2, slug: 'be', title: '后端', body: '' })
  store.create({ scope: 'project', scopeId: 2, slug: 'p2', title: 'P2', body: '' })
  store.create({ scope: 'project', scopeId: 1, slug: 'p1', title: 'P1', body: '' })
  store.create({ scope: 'user', scopeId: 1, slug: 'me', title: '我', body: '' })

  const layers = store.layersForUser(1, 2)
  expect(layers.map((layer) => `${layer.scope}:${layer.scopeId}`)).toEqual([
    'system:0',
    'role:1',
    'role:2',
    'project:1',
    'project:2',
    'user:1',
  ])
})

test('proposals: only user/project, validated evidence, apply writes a manual note once', () => {
  const { store } = setup()
  expect(
    codeOf(() =>
      store.createProposal({ scope: 'system' as never, scopeId: 0, slug: 'x', title: 'X', body: '' }),
    ),
  ).toBe('invalid_scope')
  expect(
    codeOf(() =>
      store.createProposal({ scope: 'user', scopeId: 99, slug: 'x', title: 'X', body: '' }),
    ),
  ).toBe('scope_not_found')
  expect(
    codeOf(() =>
      store.createProposal({
        scope: 'user',
        scopeId: 1,
        slug: 'x',
        title: 'X',
        body: '',
        evidence: { blob: 'x'.repeat(9000) },
      }),
    ),
  ).toBe('invalid_evidence')

  const proposal = store.createProposal({
    scope: 'user',
    scopeId: 1,
    slug: 'prefs',
    title: '回复偏好',
    body: '默认用中文回答',
    rationale: '3 次跨 2 会话',
    evidence: { occurrences: 3, sessions: 2 },
  })
  expect(proposal.status).toBe('pending')
  expect(proposal.evidence).toEqual({ occurrences: 3, sessions: 2 })

  const result = store.applyProposal(proposal.id, 1)
  expect(result.proposal.status).toBe('applied')
  expect(result.proposal.reviewedBy).toBe(1)
  expect(result.note).toMatchObject({
    scope: 'user',
    scopeId: 1,
    slug: 'prefs',
    source: 'manual',
    body: '默认用中文回答',
  })
  expect(codeOf(() => store.applyProposal(proposal.id, 7))).toBe('proposal_decided')
})

test('rejectProposal marks rejected and keeps the record; unknown ids are proposal_not_found', () => {
  const { store } = setup()
  const proposal = store.createProposal({ scope: 'user', scopeId: 1, slug: 'x', title: 'X', body: '' })
  const rejected = store.rejectProposal(proposal.id, null)
  expect(rejected.status).toBe('rejected')
  expect(store.listProposals({ status: 'rejected' })).toHaveLength(1)
  expect(codeOf(() => store.rejectProposal(999, 1))).toBe('proposal_not_found')
})

test('applyProposal on a project scope creates the note under the project', () => {
  const { store } = setup()
  const proposal = store.createProposal({
    scope: 'project',
    scopeId: 1,
    slug: 'flow',
    title: '流程',
    body: '先跑 E2E',
  })
  const { note } = store.applyProposal(proposal.id, 1)
  expect(contextNoteId(note.scope, note.scopeId, note.slug)).toBe('project/1/flow')
})
