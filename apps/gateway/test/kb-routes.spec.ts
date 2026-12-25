import { expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'

type Db = ReturnType<typeof openDb>
type App = ReturnType<typeof buildApp>

const T0 = '2026-12-10T08:00:00.000Z'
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
    .run(parentId, name, kind, depth, T0, T0)
  const id = Number(result.lastInsertRowid)
  db.prepare('update org_units set path = ? where id = ?').run(`${parentPath}${id}/`, id)
  return id
}

function setup(): {
  db: Db
  app: App
  sessions: SessionStore
  alphaId: number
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
  insertUser.run(1, 'root', 'Root', 1, T0)
  insertUser.run(2, 'alice', 'Alice', 2, T0)
  insertUser.run(3, 'bob', 'Bob', 2, T0)
  insertUser.run(4, 'carol', 'Carol', 2, T0)
  const alpha = db
    .prepare(
      "insert into projects(name,description,is_system,created_by,created_at,updated_at) values ('Alpha','',0,1,?,?)",
    )
    .run(T0, T0)
  const alphaId = Number(alpha.lastInsertRowid)
  db.prepare(
    "insert into project_members(project_id,user_id,role,created_at) values (?,2,'owner',?),(?,4,'member',?)",
  ).run(alphaId, T0, alphaId, T0)

  // 研发部 > 前端组；alice 是研发部 manager，carol 是前端组成员，bob 无任职。
  const companyId = addUnit(db, null, '公司', 'company')
  const deptId = addUnit(db, companyId, '研发部')
  const groupId = addUnit(db, deptId, '前端组', 'group')
  db.prepare(
    `insert into user_org_memberships
       (user_id, org_unit_id, title, role, is_primary, effective_from, effective_to, created_at, updated_at)
     values (2, ?, '', 'manager', 0, ?, null, ?, ?), (4, ?, '', 'member', 0, ?, null, ?, ?)`,
  ).run(deptId, EFFECTIVE_FROM, T0, T0, groupId, EFFECTIVE_FROM, T0, T0)

  const sessions = new SessionStore(db)
  const app = buildApp({ db, sessions })
  return { db, app, sessions, alphaId, deptId, groupId }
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

async function createArticle(
  app: App,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
): Promise<{ id: number }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/kb/articles',
    headers,
    payload,
  })
  expect(response.statusCode).toBe(201)
  return (response.json() as { article: { id: number } }).article
}

async function publish(app: App, headers: Record<string, string>, id: number): Promise<void> {
  const response = await app.inject({
    method: 'POST',
    url: `/api/kb/articles/${id}/publish`,
    headers,
  })
  expect(response.statusCode).toBe(200)
}

test('tenant article: admin writes, everyone reads, drafts stay hidden, audit never stores the body', async () => {
  const { app, sessions } = setup()
  const root = headersFor(sessions, 1)
  const alice = headersFor(sessions, 2)

  const created = await createArticle(app, root, {
    scope: 'tenant',
    title: '企业知识库使用说明',
    summary: '搜索与阅读',
    body: '# 用法\n\n在搜索框输入关键词。机密正文标记XYZ',
    tags: ['指南', '知识库'],
  })

  // 草稿：读者 404，管理员可见。
  expect(
    (await app.inject({ method: 'GET', url: `/api/kb/articles/${created.id}`, headers: alice }))
      .statusCode,
  ).toBe(404)
  const adminDraft = await app.inject({
    method: 'GET',
    url: `/api/kb/articles/${created.id}`,
    headers: root,
  })
  expect(adminDraft.statusCode).toBe(200)
  expect(adminDraft.json().article.canManage).toBe(true)

  await publish(app, root, created.id)

  const list = await app.inject({
    method: 'GET',
    url: '/api/kb/articles?q=知识库',
    headers: alice,
  })
  expect(list.statusCode).toBe(200)
  expect(list.json().total).toBe(1)
  expect(list.body).not.toContain('机密正文标记XYZ')

  const detail = await app.inject({
    method: 'GET',
    url: `/api/kb/articles/${created.id}`,
    headers: alice,
  })
  expect(detail.statusCode).toBe(200)
  const article = detail.json().article as {
    body: string
    bodyHtml: string
    canManage: boolean
    tags: string[]
  }
  expect(article.body).toContain('机密正文标记XYZ')
  expect(article.bodyHtml).toContain('<h1>用法</h1>')
  expect(article.canManage).toBe(false)
  expect(article.tags).toEqual(['指南', '知识库'])

  // 非管理员不能写租户级文章；写请求缺 CSRF 一律 403。
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/kb/articles',
        headers: alice,
        payload: { scope: 'tenant', title: '越权', body: '' },
      })
    ).statusCode,
  ).toBe(403)
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/kb/articles',
        headers: headersFor(sessions, 1, { csrf: false }),
        payload: { scope: 'tenant', title: '无CSRF', body: '' },
      })
    ).statusCode,
  ).toBe(403)

  // 更新产生版本，审计只记元数据。
  const patched = await app.inject({
    method: 'PATCH',
    url: `/api/kb/articles/${created.id}`,
    headers: root,
    payload: { title: '企业知识库使用说明（修订）' },
  })
  expect(patched.statusCode).toBe(200)
  expect(patched.json().article.version).toBe(2)

  const revisions = await app.inject({
    method: 'GET',
    url: `/api/kb/articles/${created.id}/revisions`,
    headers: root,
  })
  expect(revisions.statusCode).toBe(200)
  expect(revisions.json().revisions).toHaveLength(1)
  expect(revisions.body).not.toContain('机密正文标记XYZ')

  const audit = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?kind=kb.article.create',
    headers: root,
  })
  expect(audit.statusCode).toBe(200)
  expect(audit.json().events.length).toBeGreaterThanOrEqual(1)
  expect(audit.body).not.toContain('机密正文标记XYZ')
})

test('project article: members read, non-members get 404, only owner/admin can write', async () => {
  const { app, sessions, alphaId } = setup()
  const alice = headersFor(sessions, 2) // Alpha owner
  const bob = headersFor(sessions, 3) // 非成员
  const carol = headersFor(sessions, 4) // Alpha member

  const created = await createArticle(app, alice, {
    scope: 'project',
    projectId: alphaId,
    title: 'Alpha 环境说明',
    body: '环境入口与账号申请流程',
  })

  // 草稿：成员也看不到（只有 owner/admin 能看草稿）。
  expect(
    (await app.inject({ method: 'GET', url: `/api/kb/articles/${created.id}`, headers: carol }))
      .statusCode,
  ).toBe(404)
  await publish(app, alice, created.id)

  const memberDetail = await app.inject({
    method: 'GET',
    url: `/api/kb/articles/${created.id}`,
    headers: carol,
  })
  expect(memberDetail.statusCode).toBe(200)
  expect(memberDetail.json().article.canManage).toBe(false)

  // 非成员：详情与按项目列表都按不存在处理。
  expect(
    (await app.inject({ method: 'GET', url: `/api/kb/articles/${created.id}`, headers: bob }))
      .statusCode,
  ).toBe(404)
  expect(
    (
      await app.inject({
        method: 'GET',
        url: `/api/kb/articles?projectId=${alphaId}`,
        headers: bob,
      })
    ).statusCode,
  ).toBe(404)
  expect(
    (
      await app.inject({
        method: 'GET',
        url: `/api/kb/articles?projectId=${alphaId}`,
        headers: carol,
      })
    ).json().total,
  ).toBe(1)

  // 成员不能写；owner 可以。
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/kb/articles',
        headers: carol,
        payload: { scope: 'project', projectId: alphaId, title: '成员写的', body: '' },
      })
    ).statusCode,
  ).toBe(403)

  // owner 可以在项目过滤下看草稿；成员不行。
  await createArticle(app, alice, {
    scope: 'project',
    projectId: alphaId,
    title: '项目草稿',
    body: '',
  })
  const ownerDraftList = await app.inject({
    method: 'GET',
    url: `/api/kb/articles?projectId=${alphaId}&includeAllStatuses=1`,
    headers: alice,
  })
  expect(ownerDraftList.statusCode).toBe(200)
  expect(ownerDraftList.json().total).toBe(2)
  expect(
    (
      await app.inject({
        method: 'GET',
        url: `/api/kb/articles?projectId=${alphaId}&includeAllStatuses=1`,
        headers: carol,
      })
    ).statusCode,
  ).toBe(403)
  expect(
    (
      await app.inject({
        method: 'GET',
        url: '/api/kb/articles?includeAllStatuses=1',
        headers: alice,
      })
    ).statusCode,
  ).toBe(400)
  expect(
    (
      await app.inject({
        method: 'PATCH',
        url: `/api/kb/articles/${created.id}`,
        headers: carol,
        payload: { title: '成员改的' },
      })
    ).statusCode,
  ).toBe(403)
  expect(
    (
      await app.inject({
        method: 'GET',
        url: `/api/kb/articles/${created.id}/revisions`,
        headers: carol,
      })
    ).statusCode,
  ).toBe(403)

  const outsiderPatch = await app.inject({
    method: 'PATCH',
    url: `/api/kb/articles/${created.id}`,
    headers: bob,
    payload: { title: '外人改的' },
  })
  expect(outsiderPatch.statusCode).toBe(404)

  const ownerPatch = await app.inject({
    method: 'PATCH',
    url: `/api/kb/articles/${created.id}`,
    headers: alice,
    payload: { body: '更新后的流程' },
  })
  expect(ownerPatch.statusCode).toBe(200)
  expect(ownerPatch.json().article.version).toBe(2)
})

test('group article: broadcast down to unit members, ancestor managers write, others 404', async () => {
  const { app, sessions, deptId, groupId } = setup()
  const alice = headersFor(sessions, 2) // 研发部 manager
  const bob = headersFor(sessions, 3) // 无任职
  const carol = headersFor(sessions, 4) // 前端组成员

  const created = await createArticle(app, alice, {
    scope: 'group',
    orgUnitId: deptId,
    title: '研发部发布规范',
    body: '发布窗口与回滚要求',
  })

  // 下级成员能读已发布内容，但看不到草稿。
  expect(
    (await app.inject({ method: 'GET', url: `/api/kb/articles/${created.id}`, headers: carol }))
      .statusCode,
  ).toBe(404)
  await publish(app, alice, created.id)

  const memberDetail = await app.inject({
    method: 'GET',
    url: `/api/kb/articles/${created.id}`,
    headers: carol,
  })
  expect(memberDetail.statusCode).toBe(200)
  expect(memberDetail.json().article.canManage).toBe(false)

  // 无关用户：详情、单元过滤列表都按不存在/空处理。
  expect(
    (await app.inject({ method: 'GET', url: `/api/kb/articles/${created.id}`, headers: bob }))
      .statusCode,
  ).toBe(404)
  const bobList = await app.inject({
    method: 'GET',
    url: `/api/kb/articles?orgUnitId=${deptId}`,
    headers: bob,
  })
  expect(bobList.statusCode).toBe(200)
  expect(bobList.json().total).toBe(0)
  expect(
    (
      await app.inject({
        method: 'GET',
        url: `/api/kb/articles?orgUnitId=${deptId}`,
        headers: carol,
      })
    ).json().total,
  ).toBe(1)

  // 写权限：成员 403（读得到但管不了）；无关用户 404；manager 可写。
  const memberCreate = await app.inject({
    method: 'POST',
    url: '/api/kb/articles',
    headers: carol,
    payload: { scope: 'group', orgUnitId: groupId, title: '成员建的', body: '' },
  })
  expect(memberCreate.statusCode).toBe(403)
  // manager 可在单元过滤下看草稿；成员不行。
  await createArticle(app, alice, {
    scope: 'group',
    orgUnitId: deptId,
    title: '群组草稿',
    body: '',
  })
  const managerDraftList = await app.inject({
    method: 'GET',
    url: `/api/kb/articles?orgUnitId=${deptId}&includeAllStatuses=1`,
    headers: alice,
  })
  expect(managerDraftList.statusCode).toBe(200)
  expect(managerDraftList.json().total).toBe(2)
  expect(
    (
      await app.inject({
        method: 'GET',
        url: `/api/kb/articles?orgUnitId=${deptId}&includeAllStatuses=1`,
        headers: carol,
      })
    ).statusCode,
  ).toBe(403)
  const memberCreateParent = await app.inject({
    method: 'POST',
    url: '/api/kb/articles',
    headers: carol,
    payload: { scope: 'group', orgUnitId: deptId, title: '成员给上级建', body: '' },
  })
  expect(memberCreateParent.statusCode).toBe(403)
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/kb/articles',
        headers: bob,
        payload: { scope: 'group', orgUnitId: groupId, title: '外人建的', body: '' },
      })
    ).statusCode,
  ).toBe(404)
  expect(
    (
      await app.inject({
        method: 'PATCH',
        url: `/api/kb/articles/${created.id}`,
        headers: carol,
        payload: { title: '成员改的' },
      })
    ).statusCode,
  ).toBe(403)
  expect(
    (
      await app.inject({
        method: 'PATCH',
        url: `/api/kb/articles/${created.id}`,
        headers: bob,
        payload: { title: '外人改的' },
      })
    ).statusCode,
  ).toBe(404)

  // 祖先 manager 可以向下管理下级单元的文章。
  const childArticle = await createArticle(app, alice, {
    scope: 'group',
    orgUnitId: groupId,
    title: '前端组值班表',
    body: '本周值班',
  })
  const alicePatch = await app.inject({
    method: 'PATCH',
    url: `/api/kb/articles/${childArticle.id}`,
    headers: alice,
    payload: { body: '下周值班' },
  })
  expect(alicePatch.statusCode).toBe(200)

  // 非法 scope 过滤参数。
  expect(
    (
      await app.inject({
        method: 'GET',
        url: '/api/kb/articles?scope=public',
        headers: carol,
      })
    ).statusCode,
  ).toBe(400)
})

test('user article: only the owner (and admin) can read or write; mine includes drafts', async () => {
  const { app, sessions } = setup()
  const root = headersFor(sessions, 1)
  const alice = headersFor(sessions, 2)
  const bob = headersFor(sessions, 3)

  const created = await createArticle(app, alice, {
    scope: 'user',
    title: '我的排障笔记',
    body: '只给自己看的草稿',
  })

  const mine = await app.inject({ method: 'GET', url: '/api/kb/mine', headers: alice })
  expect(mine.statusCode).toBe(200)
  expect(mine.json().articles.map((a: { id: number }) => a.id)).toContain(created.id)
  expect(
    (await app.inject({ method: 'GET', url: '/api/kb/mine', headers: bob })).json().total,
  ).toBe(0)

  // 他人一律 404（哪怕文章已发布）。
  await publish(app, alice, created.id)
  expect(
    (await app.inject({ method: 'GET', url: `/api/kb/articles/${created.id}`, headers: bob }))
      .statusCode,
  ).toBe(404)
  expect(
    (
      await app.inject({
        method: 'GET',
        url: `/api/kb/articles?scope=user`,
        headers: bob,
      })
    ).json().total,
  ).toBe(0)
  expect(
    (
      await app.inject({
        method: 'PATCH',
        url: `/api/kb/articles/${created.id}`,
        headers: bob,
        payload: { title: '外人改的' },
      })
    ).statusCode,
  ).toBe(404)

  // 管理员可读可管。
  const adminDetail = await app.inject({
    method: 'GET',
    url: `/api/kb/articles/${created.id}`,
    headers: root,
  })
  expect(adminDetail.statusCode).toBe(200)
  expect(adminDetail.json().article.canManage).toBe(true)

  // 普通人不能替别人建个人文章；管理员可以代建。
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/kb/articles',
        headers: alice,
        payload: { scope: 'user', ownerUserId: 3, title: '替别人建', body: '' },
      })
    ).statusCode,
  ).toBe(403)
  const forCarol = await createArticle(app, root, {
    scope: 'user',
    ownerUserId: 4,
    title: '管理员代建',
    body: '',
  })
  expect(
    (
      await app.inject({
        method: 'GET',
        url: `/api/kb/articles/${forCarol.id}`,
        headers: alice,
      })
    ).statusCode,
  ).toBe(404)
})

test('archive removes from reader lists, restore brings it back as draft, XSS is stripped in bodyHtml', async () => {
  const { app, sessions } = setup()
  const root = headersFor(sessions, 1)
  const alice = headersFor(sessions, 2)

  const created = await createArticle(app, root, {
    scope: 'tenant',
    title: '安全测试文章',
    body: '<script>alert(1)</script>\n\n正常正文',
  })
  await publish(app, root, created.id)

  const detail = await app.inject({
    method: 'GET',
    url: `/api/kb/articles/${created.id}`,
    headers: alice,
  })
  expect(detail.json().article.bodyHtml).not.toContain('<script')
  expect(detail.json().article.bodyHtml).toContain('&lt;script&gt;')

  expect(
    (
      await app.inject({
        method: 'POST',
        url: `/api/kb/articles/${created.id}/archive`,
        headers: root,
      })
    ).statusCode,
  ).toBe(200)
  expect(
    (await app.inject({ method: 'GET', url: '/api/kb/articles', headers: alice })).json().total,
  ).toBe(0)
  expect(
    (await app.inject({ method: 'GET', url: `/api/kb/articles/${created.id}`, headers: alice }))
      .statusCode,
  ).toBe(404)

  const restored = await app.inject({
    method: 'POST',
    url: `/api/kb/articles/${created.id}/restore`,
    headers: root,
  })
  expect(restored.statusCode).toBe(200)
  expect(restored.json().article.status).toBe('draft')
})

test('admin management list includes drafts; category management is admin-only and audited', async () => {
  const { app, sessions } = setup()
  const root = headersFor(sessions, 1)
  const alice = headersFor(sessions, 2)

  await createArticle(app, root, { scope: 'tenant', title: '草稿文章', body: '' })

  const adminList = await app.inject({
    method: 'GET',
    url: '/api/admin/kb/articles',
    headers: root,
  })
  expect(adminList.statusCode).toBe(200)
  expect(adminList.json().total).toBe(1)

  expect(
    (await app.inject({ method: 'GET', url: '/api/admin/kb/articles', headers: alice })).statusCode,
  ).toBe(403)

  const createdCategory = await app.inject({
    method: 'POST',
    url: '/api/admin/kb/categories',
    headers: root,
    payload: { slug: 'release', name: '发版流程', description: '上线与回滚' },
  })
  expect(createdCategory.statusCode).toBe(201)
  const categoryId = createdCategory.json().category.id as number

  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/admin/kb/categories',
        headers: alice,
        payload: { slug: 'other', name: '越权分类' },
      })
    ).statusCode,
  ).toBe(403)

  const patched = await app.inject({
    method: 'PATCH',
    url: `/api/admin/kb/categories/${categoryId}`,
    headers: root,
    payload: { name: '发版与回滚' },
  })
  expect(patched.statusCode).toBe(200)
  expect(patched.json().category.name).toBe('发版与回滚')

  const categories = await app.inject({
    method: 'GET',
    url: '/api/kb/categories',
    headers: alice,
  })
  expect(
    (categories.json().categories as Array<{ slug: string; name: string }>).find(
      (category) => category.slug === 'release',
    )?.name,
  ).toBe('发版与回滚')

  const audit = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?kind=kb.category.create',
    headers: root,
  })
  expect(audit.json().events.length).toBeGreaterThanOrEqual(1)
})

test('revert restores a previous version through the API', async () => {
  const { app, sessions } = setup()
  const root = headersFor(sessions, 1)

  const created = await createArticle(app, root, {
    scope: 'tenant',
    title: '第一版标题',
    body: '第一版正文',
  })
  await publish(app, root, created.id)
  await app.inject({
    method: 'PATCH',
    url: `/api/kb/articles/${created.id}`,
    headers: root,
    payload: { title: '第二版标题', body: '第二版正文' },
  })

  const reverted = await app.inject({
    method: 'POST',
    url: `/api/kb/articles/${created.id}/revert`,
    headers: root,
    payload: { version: 1 },
  })
  expect(reverted.statusCode).toBe(200)
  expect(reverted.json().article.title).toBe('第一版标题')
  expect(reverted.json().article.version).toBe(3)

  const missing = await app.inject({
    method: 'POST',
    url: `/api/kb/articles/${created.id}/revert`,
    headers: root,
    payload: { version: 99 },
  })
  expect(missing.statusCode).toBe(404)
  expect(missing.json().error).toBe('revision_not_found')
})
