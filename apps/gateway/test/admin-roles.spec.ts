import { expect, test } from 'vitest'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'
import { hashPassword } from '../src/auth/password'

// Deterministic fixture that satisfies the password policy; not a secret.
const PASSWORD = ['Admin', 'Root', '1'].join('')

type App = ReturnType<typeof buildApp>
type Headers = { cookie: string; 'x-csrf-token': string }

async function setupApp() {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin')").run()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values (1,'root','Root',1,?,'2026-01-01',0)",
  ).run(await hashPassword(PASSWORD))
  const app = buildApp({ db, sessions: new SessionStore(db) })
  return { db, app }
}

function rawCookies(setCookie: string | string[] | undefined): string[] {
  expect(setCookie).toBeDefined()
  return Array.isArray(setCookie) ? setCookie.map(String) : [String(setCookie)]
}

function cookieValue(cookies: string[], name: string): string | undefined {
  for (const raw of cookies) {
    const pair = raw.split(';')[0]
    const separator = pair.indexOf('=')
    if (separator === -1) continue
    if (pair.slice(0, separator) !== name) continue
    return pair.slice(separator + 1)
  }
  return undefined
}

function cookieHeader(cookies: string[]): string {
  return cookies.map((raw) => raw.split(';')[0]).join('; ')
}

async function login(app: App, username = 'root'): Promise<string[]> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username, password: PASSWORD },
  })
  expect(res.statusCode).toBe(200)
  return rawCookies(res.headers['set-cookie'])
}

async function adminHeaders(app: App): Promise<Headers> {
  const cookies = await login(app)
  return {
    cookie: cookieHeader(cookies),
    'x-csrf-token': cookieValue(cookies, 'ha_csrf')!,
  }
}

async function createRole(
  app: App,
  headers: Headers,
  payload: { parentId: number | null; name: string; kind: string },
): Promise<number> {
  const res = await app.inject({ method: 'POST', url: '/api/admin/roles', headers, payload })
  expect(res.statusCode).toBe(201)
  return (res.json().role as { id: number }).id
}

test('creates a category and a subrole and lists each with its own stored capabilities', async () => {
  const { app } = await setupApp()
  const headers = await adminHeaders(app)

  const categoryId = await createRole(app, headers, { parentId: null, name: '开发', kind: 'category' })
  const subroleId = await createRole(app, headers, {
    parentId: categoryId,
    name: '后端',
    kind: 'subrole',
  })

  const res = await app.inject({ method: 'GET', url: '/api/admin/roles', headers })
  expect(res.statusCode).toBe(200)
  const roles = res.json().roles as Array<Record<string, unknown>>
  expect(roles).toHaveLength(3)

  const category = roles.find((role) => role.id === categoryId)
  expect(category).toMatchObject({ parentId: null, name: '开发', kind: 'category', capabilities: {} })
  const subrole = roles.find((role) => role.id === subroleId)
  expect(subrole).toMatchObject({
    parentId: categoryId,
    name: '后端',
    kind: 'subrole',
    capabilities: {},
  })
})

test('effective capabilities inherit after writes and override field by field', async () => {
  const { app } = await setupApp()
  const headers = await adminHeaders(app)
  const categoryId = await createRole(app, headers, { parentId: null, name: '开发', kind: 'category' })
  const subroleId = await createRole(app, headers, {
    parentId: categoryId,
    name: '后端',
    kind: 'subrole',
  })

  const parentCaps = await app.inject({
    method: 'PUT',
    url: `/api/admin/roles/${categoryId}/capabilities`,
    headers,
    payload: {
      capabilities: { sandboxMode: 'workspace-write', tools: ['bash', 'git'], webAccess: true },
    },
  })
  expect(parentCaps.statusCode).toBe(204)

  const childCaps = await app.inject({
    method: 'PUT',
    url: `/api/admin/roles/${subroleId}/capabilities`,
    headers,
    payload: { capabilities: { tools: ['java'], approvalPolicy: 'never' } },
  })
  expect(childCaps.statusCode).toBe(204)

  const effective = await app.inject({
    method: 'GET',
    url: `/api/admin/roles/${subroleId}/effective-capabilities`,
    headers,
  })
  expect(effective.statusCode).toBe(200)
  expect(effective.json().capabilities).toEqual({
    sandboxMode: 'workspace-write',
    tools: ['java'],
    webAccess: true,
    approvalPolicy: 'never',
  })

  // list() returns only each role's own stored capabilities, never inherited ones.
  const list = await app.inject({ method: 'GET', url: '/api/admin/roles', headers })
  const roles = list.json().roles as Array<Record<string, unknown>>
  expect(roles.find((role) => role.id === subroleId)?.capabilities).toEqual({
    tools: ['java'],
    approvalPolicy: 'never',
  })
  expect(roles.find((role) => role.id === categoryId)?.capabilities).toEqual({
    sandboxMode: 'workspace-write',
    tools: ['bash', 'git'],
    webAccess: true,
  })
})

test('approver must be an ancestor, never self; null falls back to admin', async () => {
  const { app } = await setupApp()
  const headers = await adminHeaders(app)
  const categoryId = await createRole(app, headers, { parentId: null, name: '开发', kind: 'category' })
  const subroleId = await createRole(app, headers, {
    parentId: categoryId,
    name: '后端',
    kind: 'subrole',
  })
  const otherCategoryId = await createRole(app, headers, {
    parentId: null,
    name: '测试',
    kind: 'category',
  })

  const self = await app.inject({
    method: 'PATCH',
    url: `/api/admin/roles/${subroleId}`,
    headers,
    payload: { approverRoleId: subroleId },
  })
  expect(self.statusCode).toBe(400)
  expect(self.json()).toEqual({ error: 'invalid_approver' })

  const notAncestor = await app.inject({
    method: 'PATCH',
    url: `/api/admin/roles/${subroleId}`,
    headers,
    payload: { approverRoleId: otherCategoryId },
  })
  expect(notAncestor.statusCode).toBe(400)
  expect(notAncestor.json()).toEqual({ error: 'invalid_approver' })

  const ancestor = await app.inject({
    method: 'PATCH',
    url: `/api/admin/roles/${subroleId}`,
    headers,
    payload: { approverRoleId: categoryId },
  })
  expect(ancestor.statusCode).toBe(200)
  expect(ancestor.json().role).toMatchObject({ approverRoleId: categoryId })

  const cleared = await app.inject({
    method: 'PATCH',
    url: `/api/admin/roles/${subroleId}`,
    headers,
    payload: { approverRoleId: null },
  })
  expect(cleared.statusCode).toBe(200)
  expect(cleared.json().role).toMatchObject({ approverRoleId: null })

  const missing = await app.inject({
    method: 'PATCH',
    url: '/api/admin/roles/9999',
    headers,
    payload: { name: '不存在' },
  })
  expect(missing.statusCode).toBe(404)
  expect(missing.json()).toEqual({ error: 'not_found' })
})

test('create rejects admin kind, blank names and unknown parents', async () => {
  const { app } = await setupApp()
  const headers = await adminHeaders(app)

  for (const kind of ['admin', 'weird']) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/roles',
      headers,
      payload: { parentId: null, name: '非法', kind },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ error: 'invalid_role_kind' })
  }

  for (const name of ['', '   ']) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/roles',
      headers,
      payload: { parentId: null, name, kind: 'category' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ error: 'invalid_name' })
  }

  const orphan = await app.inject({
    method: 'POST',
    url: '/api/admin/roles',
    headers,
    payload: { parentId: 9999, name: '孤儿', kind: 'subrole' },
  })
  expect(orphan.statusCode).toBe(400)
  expect(orphan.json()).toEqual({ error: 'invalid_parent' })
})

test('delete is limited to unused leaf roles and cascades capabilities', async () => {
  const { db, app } = await setupApp()
  const headers = await adminHeaders(app)
  const categoryId = await createRole(app, headers, { parentId: null, name: '开发', kind: 'category' })
  const subroleId = await createRole(app, headers, {
    parentId: categoryId,
    name: '后端',
    kind: 'subrole',
  })

  // A role held by a user is in use.
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values (2,'dev','Dev',?,'x','2026-01-01',0)",
  ).run(subroleId)
  const withUser = await app.inject({
    method: 'DELETE',
    url: `/api/admin/roles/${subroleId}`,
    headers,
  })
  expect(withUser.statusCode).toBe(409)
  expect(withUser.json()).toEqual({ error: 'role_in_use' })

  // A role with children is in use.
  const withChild = await app.inject({
    method: 'DELETE',
    url: `/api/admin/roles/${categoryId}`,
    headers,
  })
  expect(withChild.statusCode).toBe(409)
  expect(withChild.json()).toEqual({ error: 'role_in_use' })

  // An unused leaf can be removed, taking its capability row with it.
  const leafId = await createRole(app, headers, {
    parentId: categoryId,
    name: '临时',
    kind: 'subrole',
  })
  const leafCaps = await app.inject({
    method: 'PUT',
    url: `/api/admin/roles/${leafId}/capabilities`,
    headers,
    payload: { capabilities: { shell: true } },
  })
  expect(leafCaps.statusCode).toBe(204)

  const removed = await app.inject({ method: 'DELETE', url: `/api/admin/roles/${leafId}`, headers })
  expect(removed.statusCode).toBe(204)

  const gone = await app.inject({
    method: 'GET',
    url: `/api/admin/roles/${leafId}/effective-capabilities`,
    headers,
  })
  expect(gone.statusCode).toBe(404)
  const capsRow = db
    .prepare('select count(*) as count from role_capabilities where role_id = ?')
    .get(leafId) as { count: number }
  expect(capsRow.count).toBe(0)

  const missing = await app.inject({ method: 'DELETE', url: '/api/admin/roles/9999', headers })
  expect(missing.statusCode).toBe(404)
  expect(missing.json()).toEqual({ error: 'not_found' })
})

test('capability template rejects unknown fields, bad enums and bad types', async () => {
  const { app } = await setupApp()
  const headers = await adminHeaders(app)
  const roleId = await createRole(app, headers, { parentId: null, name: '开发', kind: 'category' })

  const badBodies: unknown[] = [
    { sandboxMode: 'open-bar' },
    { approvalPolicy: 'sometimes' },
    { tools: 'bash' },
    { webAccess: 'yes' },
    { unknownField: true },
  ]
  for (const capabilities of badBodies) {
    const res = await app.inject({
      method: 'PUT',
      url: `/api/admin/roles/${roleId}/capabilities`,
      headers,
      payload: { capabilities },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ error: 'invalid_capability' })
  }

  const notAnObject = await app.inject({
    method: 'PUT',
    url: `/api/admin/roles/${roleId}/capabilities`,
    headers,
    payload: { capabilities: ['tools'] },
  })
  expect(notAnObject.statusCode).toBe(400)
  expect(notAnObject.json()).toEqual({ error: 'invalid_capability' })

  const unknownRole = await app.inject({
    method: 'PUT',
    url: '/api/admin/roles/9999/capabilities',
    headers,
    payload: { capabilities: { shell: true } },
  })
  expect(unknownRole.statusCode).toBe(404)
  expect(unknownRole.json()).toEqual({ error: 'not_found' })
})

test('every successful role write records an audit event', async () => {
  const { db, app } = await setupApp()
  const headers = await adminHeaders(app)
  const categoryId = await createRole(app, headers, { parentId: null, name: '开发', kind: 'category' })
  const subroleId = await createRole(app, headers, {
    parentId: categoryId,
    name: '后端',
    kind: 'subrole',
  })

  const rename = await app.inject({
    method: 'PATCH',
    url: `/api/admin/roles/${subroleId}`,
    headers,
    payload: { name: '服务端' },
  })
  expect(rename.statusCode).toBe(200)

  const caps = await app.inject({
    method: 'PUT',
    url: `/api/admin/roles/${subroleId}/capabilities`,
    headers,
    payload: { capabilities: { shell: true } },
  })
  expect(caps.statusCode).toBe(204)

  const remove = await app.inject({ method: 'DELETE', url: `/api/admin/roles/${subroleId}`, headers })
  expect(remove.statusCode).toBe(204)

  const kinds = (
    db.prepare("select kind from audit_events where kind like 'role.%' order by id").all() as {
      kind: string
    }[]
  ).map((row) => row.kind)
  expect(kinds).toEqual(['role.create', 'role.create', 'role.update', 'role.capabilities', 'role.remove'])
})
