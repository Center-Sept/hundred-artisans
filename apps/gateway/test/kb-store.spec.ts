import { expect, test } from 'vitest'
import { openDb, migrate } from '../src/db'
import { KbStore } from '../src/kb/store'

type Db = ReturnType<typeof openDb>

const T0 = new Date('2026-12-10T08:00:00.000Z')
const T1 = new Date('2026-12-10T09:00:00.000Z')
/** 任职生效时间取过去：可见性用真实当前时间比较，不能晚于“现在”。 */
const EFFECTIVE_FROM = '2020-01-01T00:00:00.000Z'

/** 在 org_units 里插一个单元并物化 path（与 OrgStore.createUnit 同口径）。 */
function addUnit(db: Db, parentId: number | null, name: string, kind = 'department'): number {
  let parentPath = '/'
  let depth = 0
  if (parentId !== null) {
    const parent = db.prepare('select path, depth from org_units where id = ?').get(parentId) as {
      path: string
      depth: number
    }
    parentPath = parent.path
    depth = parent.depth + 1
  }
  const result = db
    .prepare(
      `insert into org_units(parent_id,name,kind,path,depth,sort,status,created_at,updated_at)
       values (?, ?, ?, '', ?, 0, 'active', ?, ?)`,
    )
    .run(parentId, name, kind, depth, T0.toISOString(), T0.toISOString())
  const id = Number(result.lastInsertRowid)
  db.prepare('update org_units set path = ? where id = ?').run(`${parentPath}${id}/`, id)
  return id
}

function addMembership(db: Db, userId: number, unitId: number, role: 'member' | 'manager'): void {
  db.prepare(
    `insert into user_org_memberships
       (user_id, org_unit_id, title, role, is_primary, effective_from, effective_to, created_at, updated_at)
     values (?, ?, '', ?, 0, ?, null, ?, ?)`,
  ).run(userId, unitId, role, EFFECTIVE_FROM, T0.toISOString(), T0.toISOString())
}

function setup(options: { fts?: boolean } = {}): {
  db: Db
  store: KbStore
  alphaId: number
  companyId: number
  deptId: number
  groupId: number
} {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  const insertUser = db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (?, ?, ?, ?, 'x', 'active', ?, 0)`,
  )
  insertUser.run(1, 'root', 'Root', 1, T0.toISOString())
  insertUser.run(2, 'alice', 'Alice', 2, T0.toISOString())
  insertUser.run(3, 'bob', 'Bob', 2, T0.toISOString())
  insertUser.run(4, 'carol', 'Carol', 2, T0.toISOString())
  const alpha = db
    .prepare(
      "insert into projects(name,description,is_system,created_by,created_at,updated_at) values ('Alpha','',0,1,?,?)",
    )
    .run(T0.toISOString(), T0.toISOString())
  const alphaId = Number(alpha.lastInsertRowid)
  db.prepare(
    "insert into project_members(project_id,user_id,role,created_at) values (?,2,'owner',?),(?,4,'member',?)",
  ).run(alphaId, T0.toISOString(), alphaId, T0.toISOString())

  // 公司 > 研发部 > 前端组；alice 是研发部 manager，carol 是前端组成员。
  const companyId = addUnit(db, null, '公司', 'company')
  const deptId = addUnit(db, companyId, '研发部')
  const groupId = addUnit(db, deptId, '前端组', 'group')
  addMembership(db, 2, deptId, 'manager')
  addMembership(db, 4, groupId, 'member')

  const store = new KbStore(db, options)
  return { db, store, alphaId, companyId, deptId, groupId }
}

const admin = { userId: 1, isAdmin: true }
const alice = { userId: 2, isAdmin: false }
const bob = { userId: 3, isAdmin: false }
const carol = { userId: 4, isAdmin: false }

interface CreateOptions {
  title: string
  body: string
  scope?: 'tenant' | 'project' | 'group' | 'user'
  projectId?: number
  orgUnitId?: number
  ownerUserId?: number
  summary?: string
  tags?: string[]
}

function createPublished(store: KbStore, viewer: typeof admin, input: CreateOptions): number {
  const created = store.create({
    title: input.title,
    summary: input.summary ?? '',
    body: input.body,
    tags: input.tags ?? [],
    scope: input.scope ?? 'tenant',
    projectId: input.projectId ?? null,
    orgUnitId: input.orgUnitId ?? null,
    ownerUserId: input.ownerUserId ?? null,
    createdBy: viewer.userId,
    now: T0,
  })
  store.publish(created.id, viewer.userId, T0)
  return created.id
}

test('four scopes: tenant everyone, project members, group broadcast downward, user only owner', () => {
  const { store, alphaId, companyId, deptId, groupId } = setup()
  const tenantId = createPublished(store, admin, { title: '团队入职指南', body: '欢迎加入团队。' })
  const projectArticleId = createPublished(store, admin, {
    title: 'Alpha 环境说明',
    body: 'Alpha 测试环境入口。',
    scope: 'project',
    projectId: alphaId,
  })
  const deptArticleId = createPublished(store, admin, {
    title: '研发部规范',
    body: '研发部内部规范。',
    scope: 'group',
    orgUnitId: deptId,
  })
  const groupArticleId = createPublished(store, admin, {
    title: '前端组值班表',
    body: '本周值班安排。',
    scope: 'group',
    orgUnitId: groupId,
  })
  const companyArticleId = createPublished(store, admin, {
    title: '公司公告',
    body: '全员公告。',
    scope: 'group',
    orgUnitId: companyId,
  })
  const carolNoteId = createPublished(store, admin, {
    title: 'Carol 的笔记',
    body: '只属于 Carol。',
    scope: 'user',
    ownerUserId: 4,
  })

  const ids = (viewer: typeof alice) => store.list(viewer).articles.map((a) => a.id)

  // bob：无项目、无组织任职、无个人文章，只看得到租户级。
  expect(ids(bob)).toEqual([tenantId])

  // alice：项目 owner；研发部 manager（对下级单元的文章有管理性可见）。
  expect(ids(alice)).toEqual(
    expect.arrayContaining([tenantId, projectArticleId, deptArticleId, groupArticleId, companyArticleId]),
  )
  expect(ids(alice)).not.toContain(carolNoteId)

  // carol：项目成员；前端组成员。上级（研发部/公司）发布的群组文章向下广播可见。
  expect(ids(carol)).toEqual(
    expect.arrayContaining([tenantId, projectArticleId, deptArticleId, groupArticleId, companyArticleId]),
  )
  expect(ids(carol)).toContain(carolNoteId)
  expect(ids(carol)).not.toContain(
    createPublished(store, admin, { title: '别人的笔记', body: 'x', scope: 'user', ownerUserId: 2 }),
  )

  // 管理员在阅读视图也只看到已发布文章（草稿只出现在管理视图）。
  const draft = store.create({
    title: '还没发布的草稿',
    body: '',
    scope: 'tenant',
    createdBy: 1,
    now: T0,
  })
  expect(store.list(admin).articles.map((a) => a.id)).not.toContain(draft.id)
  expect(store.list(admin, { includeAllStatuses: true }).articles.map((a) => a.id)).toContain(
    draft.id,
  )

  // scope 过滤与 visibleTo 同口径。
  expect(store.list(carol, { scope: 'group' }).articles.map((a) => a.id)).toEqual(
    expect.arrayContaining([deptArticleId, groupArticleId, companyArticleId]),
  )
  expect(store.visibleTo(carol, store.getArticle(deptArticleId)!)).toBe(true)
  expect(store.visibleTo(bob, store.getArticle(deptArticleId)!)).toBe(false)
  expect(store.visibleTo(alice, store.getArticle(groupArticleId)!)).toBe(true)
  expect(store.visibleTo(alice, store.getArticle(carolNoteId)!)).toBe(false)
  expect(store.visibleTo(admin, store.getArticle(carolNoteId)!)).toBe(true)
})

test('search uses FTS for 3+ chars and LIKE for 1-2 chars, and special characters never throw', () => {
  const { store } = setup()
  createPublished(store, admin, {
    title: '企业知识库使用说明',
    summary: '介绍知识库的搜索能力',
    body: '在搜索框中输入“发信限频”可以找到相关文章。- "quoted" *star*',
  })
  createPublished(store, admin, { title: '无关文章', body: '另一个主题' })

  expect(store.searchIndex.available).toBe(true)
  const long = store.list(admin, { q: '知识库' })
  expect(long.total).toBe(1)
  expect(long.articles[0]?.snippet).toBeTruthy()

  const short = store.list(admin, { q: '知识' })
  expect(short.total).toBe(1)

  // FTS 语法字符与 LIKE 通配符都按字面处理，不能抛错也不能放大匹配。
  expect(store.list(admin, { q: '发信限频' }).total).toBe(1)
  expect(store.list(admin, { q: '100%' }).total).toBe(0)
  expect(store.list(admin, { q: '%' }).total).toBe(0)
  expect(store.list(admin, { q: 'a"b*' }).total).toBe(0)
  expect(() => store.list(admin, { q: 'x'.repeat(51) })).toThrowError('invalid_query')
})

test('LIKE fallback works when FTS is unavailable', () => {
  const { store } = setup({ fts: false })
  createPublished(store, admin, {
    title: '中文知识库文章',
    body: '中文子串检索测试内容',
  })
  expect(store.searchIndex.available).toBe(false)
  expect(store.list(admin, { q: '知识库' }).total).toBe(1)
  expect(store.list(admin, { q: '检索' }).total).toBe(1)
  expect(store.list(admin, { q: '不存在的词' }).total).toBe(0)
})

test('updates create versions, revert restores content as a new version, archived articles freeze', () => {
  const { store } = setup()
  const created = store.create({
    title: '第一版',
    summary: '',
    body: '正文一',
    tags: ['标签A'],
    scope: 'tenant',
    createdBy: 1,
    now: T0,
  })
  expect(created.version).toBe(1)

  const updated = store.update(created.id, { title: '第二版', body: '正文二' }, 2, T1)
  expect(updated.version).toBe(2)
  expect(updated.title).toBe('第二版')

  const revisions = store.revisions(created.id)
  expect(revisions).toHaveLength(1)
  expect(revisions[0]?.version).toBe(1)
  expect(revisions[0]?.title).toBe('第一版')
  // 版本列表不带正文。
  expect(JSON.stringify(revisions)).not.toContain('正文一')

  const reverted = store.revert(created.id, 1, 2, T1)
  expect(reverted.version).toBe(3)
  expect(reverted.title).toBe('第一版')
  expect(reverted.body).toBe('正文一')
  expect(store.revisions(created.id).map((r) => r.version)).toEqual([2, 1])

  // 无变化的 PATCH 不产生新版本。
  const same = store.update(created.id, { title: '第一版' }, 2, T1)
  expect(same.version).toBe(3)

  store.archive(created.id, 1, T1)
  expect(store.list(admin).total).toBe(0)
  expect(() => store.update(created.id, { body: 'x' }, 1, T1)).toThrowError('article_archived')
  const restored = store.restore(created.id, 1, T1)
  expect(restored.status).toBe('draft')
  expect(store.list(admin).total).toBe(0)
  store.publish(created.id, 1, T1)
  expect(store.list(admin).total).toBe(1)
})

test('imports are idempotent: same hash skips, changed hash updates with a new version', () => {
  const { store } = setup()
  const base = {
    source: 'gitlab:enterprise/public_document',
    path: 'docs/guide.md',
    title: '导入指南',
    summary: '摘要',
    body: '# 导入指南\n正文',
    tags: ['guide'],
    categoryId: null,
    scope: 'tenant' as const,
    projectId: null,
    orgUnitId: null,
    ownerUserId: null,
    contentHash: 'hash-1',
    publish: false,
    actorId: 1,
    now: T0,
  }
  const created = store.upsertImported({ ...base, publish: true })
  expect(created.action).toBe('created')
  expect(store.list(admin).articles.map((a) => a.id)).toContain(created.articleId)

  expect(store.upsertImported(base).action).toBe('skipped')
  const updated = store.upsertImported({ ...base, body: '# 导入指南\n新正文', contentHash: 'hash-2' })
  expect(updated.action).toBe('updated')
  const article = store.getArticle(updated.articleId)
  expect(article?.version).toBe(2)
  expect(article?.body).toContain('新正文')

  // 归档后重导入不会复活文章。
  store.archive(updated.articleId, 1, T1)
  expect(store.upsertImported({ ...base, contentHash: 'hash-3' }).action).toBe('skipped')
})

test('category counts follow visibility and scope validation rejects mismatched keys', () => {
  const { store, alphaId, deptId } = setup()
  const categories = store.listCategories(admin)
  expect(categories.length).toBeGreaterThanOrEqual(3)
  const general = categories.find((c) => c.slug === 'general')
  expect(general).toBeDefined()

  createPublished(store, admin, {
    title: '公共文章',
    body: '公共',
  })
  const projectArticle = store.create({
    title: '项目文章',
    body: '项目',
    scope: 'project',
    projectId: alphaId,
    categoryId: general!.id,
    createdBy: 1,
    now: T0,
  })
  store.publish(projectArticle.id, 1, T0)
  const groupArticle = store.create({
    title: '群组文章',
    body: '群组',
    scope: 'group',
    orgUnitId: deptId,
    categoryId: general!.id,
    createdBy: 1,
    now: T0,
  })
  store.publish(groupArticle.id, 1, T0)

  expect(store.listCategories(bob).find((c) => c.id === general!.id)?.articleCount).toBe(0)
  // alice 是研发部 manager，可见项目文章与群组文章。
  expect(store.listCategories(alice).find((c) => c.id === general!.id)?.articleCount).toBe(2)

  expect(() =>
    store.create({
      title: '坏分类',
      body: '',
      scope: 'tenant',
      categoryId: 9999,
      createdBy: 1,
      now: T0,
    }),
  ).toThrowError('invalid_category')

  // 范围与归属键必须一一对应。
  expect(() =>
    store.create({
      title: '租户带项目',
      body: '',
      scope: 'tenant',
      projectId: alphaId,
      createdBy: 1,
      now: T0,
    }),
  ).toThrowError('invalid_scope')
  expect(() =>
    store.create({
      title: '群组缺单元',
      body: '',
      scope: 'group',
      createdBy: 1,
      now: T0,
    }),
  ).toThrowError('invalid_scope')
  expect(() =>
    store.create({
      title: '个人缺归属',
      body: '',
      scope: 'user',
      createdBy: 1,
      now: T0,
    }),
  ).toThrowError('invalid_scope')
  expect(() =>
    store.create({
      title: '个人带项目',
      body: '',
      scope: 'user',
      ownerUserId: 2,
      projectId: alphaId,
      createdBy: 1,
      now: T0,
    }),
  ).toThrowError('invalid_scope')

  const category = store.createCategory({ slug: 'new-cat', name: '新分类' }, T0)
  expect(category.articleCount).toBe(0)
  expect(() => store.createCategory({ slug: 'new-cat', name: '重复' }, T0)).toThrowError(
    'category_exists',
  )
  const renamed = store.updateCategory(category.id, { name: '改名分类', sortOrder: 5 }, T1)
  expect(renamed.name).toBe('改名分类')
  expect(renamed.sortOrder).toBe(5)
})
