import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { INTEGRATION_KEYS } from '@hundred-artisans/shared'
import { buildApp } from '../src/http/app'
import { openDb, migrate } from '../src/db'
import { SessionStore } from '../src/auth/sessions'

type Db = ReturnType<typeof openDb>
type App = ReturnType<typeof buildApp>

interface Fixture {
  db: Db
  app: App
  sessions: SessionStore
  projectId: number
}

const PROJECT_NAME = '团队项目'
const FIXED_TIME = '2026-01-01T00:00:00.000Z'

function setup(): Fixture {
  const db = openDb(':memory:')
  migrate(db)
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  const insertUser = db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (?, ?, ?, ?, 'x', ?, ?, 0)`,
  )
  insertUser.run(1, 'root-admin', 'Root Admin', 1, 'active', FIXED_TIME)
  insertUser.run(2, 'owner-user', 'Owner User', 2, 'active', FIXED_TIME)
  insertUser.run(3, 'member-user', 'Member User', 2, 'active', FIXED_TIME)
  insertUser.run(4, 'outsider-user', 'Outsider User', 2, 'active', FIXED_TIME)
  insertUser.run(5, 'disabled-user', 'Disabled User', 2, 'disabled', FIXED_TIME)
  insertUser.run(6, 'other-member', 'Other Member', 2, 'active', FIXED_TIME)

  const projectId = Number(
    db
      .prepare(
        `insert into projects(name,description,is_system,created_by,created_at,updated_at)
         values (?, '', 0, 1, ?, ?)`,
      )
      .run(PROJECT_NAME, FIXED_TIME, FIXED_TIME).lastInsertRowid,
  )
  const addMember = db.prepare(
    'insert into project_members(project_id,user_id,role,created_at) values (?, ?, ?, ?)',
  )
  addMember.run(projectId, 2, 'owner', FIXED_TIME)
  addMember.run(projectId, 3, 'member', FIXED_TIME)
  addMember.run(projectId, 5, 'member', FIXED_TIME)
  addMember.run(projectId, 6, 'member', FIXED_TIME)

  const sessions = new SessionStore(db)
  const app = buildApp({ db, sessions })
  return { db, app, sessions, projectId }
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

/** Metadata-only row: the value columns are opaque blobs, never plaintext. */
function addSecretMeta(db: Db, userId: number, kind: string): void {
  db.prepare(
    `insert or ignore into user_secrets(user_id,kind,nonce,ciphertext,tag,updated_at)
     values (?, ?, x'0102', x'deadbeef', x'0304', ?)`,
  ).run(userId, kind, FIXED_TIME)
}

const ENV_KEYS = [
  'HA_GITLAB_WEB_URL',
  'HA_JENKINS_WEB_URL',
  'HA_MAIL_WEB_URL',
  'HA_PROBE_GITLAB_URL',
]
let savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  savedEnv = {}
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  vi.unstubAllGlobals()
})

function integrationsUrl(projectId: number | string, key?: string, suffix = ''): string {
  const base = `/api/projects/${projectId}/integrations`
  return key === undefined ? base : `${base}/${key}${suffix}`
}

test('enabling without required config is 400 config_incomplete; drafts are allowed', async () => {
  const { app, sessions, projectId } = setup()
  const headers = headersFor(sessions, 2)
  const required: Array<[string, string]> = [
    ['gitlab', 'groupPath'],
    ['oag', 'projectKey'],
    ['jenkins', 'jobPrefix'],
    ['mail', 'domain'],
  ]

  for (const [key, field] of required) {
    const enable = await app.inject({
      method: 'PUT',
      url: integrationsUrl(projectId, key),
      headers,
      payload: { enabled: true, config: {} },
    })
    expect(enable.statusCode, key).toBe(400)
    expect(enable.json(), key).toEqual({ error: 'config_incomplete' })

    const draft = await app.inject({
      method: 'PUT',
      url: integrationsUrl(projectId, key),
      headers,
      payload: { enabled: false, config: {} },
    })
    expect(draft.statusCode, key).toBe(200)
    expect(draft.json().integration).toMatchObject({
      key,
      enabled: false,
      missingConfig: [field],
    })
  }

  // Systems without config fields can be enabled with an empty config.
  for (const key of ['tencent-meeting', 'tencent-docs', 'enterprise-ops']) {
    const res = await app.inject({
      method: 'PUT',
      url: integrationsUrl(projectId, key),
      headers,
      payload: { enabled: true, config: {} },
    })
    expect(res.statusCode, key).toBe(200)
    expect(res.json().integration).toMatchObject({ key, enabled: true, missingConfig: [] })
  }
})

test('omitting config keeps the stored draft instead of erasing it', async () => {
  const { app, sessions, projectId } = setup()
  const headers = headersFor(sessions, 2)
  const url = integrationsUrl(projectId, 'gitlab')

  const draft = await app.inject({
    method: 'PUT',
    url,
    headers,
    payload: { enabled: false, config: { groupPath: 'enterprise/keep-me' } },
  })
  expect(draft.statusCode).toBe(200)

  const enable = await app.inject({
    method: 'PUT',
    url,
    headers,
    payload: { enabled: true },
  })
  expect(enable.statusCode).toBe(200)
  expect(enable.json().integration).toMatchObject({
    enabled: true,
    config: { groupPath: 'enterprise/keep-me' },
    missingConfig: [],
  })

  const disable = await app.inject({
    method: 'PUT',
    url,
    headers,
    payload: { enabled: false },
  })
  expect(disable.statusCode).toBe(200)
  expect(disable.json().integration).toMatchObject({
    enabled: false,
    config: { groupPath: 'enterprise/keep-me' },
  })
})

test('valid config is stored, echoed back and audited with changed key names only', async () => {
  const { db, app, sessions, projectId } = setup()
  const headers = headersFor(sessions, 2)
  const url = integrationsUrl(projectId, 'gitlab')

  const first = await app.inject({
    method: 'PUT',
    url,
    headers,
    payload: { enabled: true, config: { groupPath: 'enterprise/hundred-artisans' } },
  })
  expect(first.statusCode).toBe(200)
  expect(first.json().integration).toMatchObject({
    key: 'gitlab',
    enabled: true,
    config: { groupPath: 'enterprise/hundred-artisans' },
    missingConfig: [],
    updatedBy: 2,
  })
  expect(typeof first.json().integration.updatedAt).toBe('string')

  const unchanged = await app.inject({
    method: 'PUT',
    url,
    headers,
    payload: { enabled: true, config: { groupPath: 'enterprise/hundred-artisans' } },
  })
  expect(unchanged.statusCode).toBe(200)

  const changed = await app.inject({
    method: 'PUT',
    url,
    headers,
    payload: { enabled: false, config: { groupPath: 'enterprise/other' } },
  })
  expect(changed.statusCode).toBe(200)

  const rows = db
    .prepare("select detail_json from audit_events where kind = 'project.integration.update' order by id")
    .all() as Array<{ detail_json: string }>
  expect(rows.map((row) => JSON.parse(row.detail_json))).toEqual([
    { projectId, systemKey: 'gitlab', enabled: true, changedKeys: ['enabled', 'groupPath'] },
    { projectId, systemKey: 'gitlab', enabled: true, changedKeys: [] },
    { projectId, systemKey: 'gitlab', enabled: false, changedKeys: ['enabled', 'groupPath'] },
  ])
  for (const row of rows) {
    expect(row.detail_json).not.toContain('enterprise/hundred-artisans')
    expect(row.detail_json).not.toContain('enterprise/other')
  }
})

test('invalid config shapes and business formats are 400 invalid_config and never persisted', async () => {
  const { db, app, sessions, projectId } = setup()
  const headers = headersFor(sessions, 2)
  const cases: Array<[string, unknown]> = [
    ['gitlab', { groupPath: 'enterprise/../secret' }],
    ['gitlab', { groupPath: '..' }],
    ['gitlab', { groupPath: 'a/./b' }],
    ['gitlab', { groupPath: '/absolute' }],
    ['gitlab', { groupPath: 'a//b' }],
    ['gitlab', { groupPath: 'enterprise team' }],
    ['gitlab', { groupPath: 'https://evil.example/x' }],
    ['gitlab', { groupPath: 'enterprise', token: 'abc' }],
    ['gitlab', { groupPath: 'enterprise', password: 'abc' }],
    ['gitlab', { groupPath: 'enterprise', clientSecret: 'abc' }],
    ['gitlab', { groupPath: 'enterprise', unknownField: 'x' }],
    ['gitlab', { groupPath: 123 }],
    ['gitlab', { groupPath: 'enterprise\u0000team' }],
    ['gitlab', { groupPath: 'a'.repeat(201) }],
    ['gitlab', []],
    ['gitlab', 'groupPath=enterprise'],
    ['oag', { projectKey: 'enterprise' }],
    ['oag', { projectKey: 'C' }],
    ['oag', { projectKey: '1ENTERPRISE' }],
    ['oag', { projectKey: 'ENTERPRISE-1' }],
    ['mail', { domain: 'https://mail.example.com' }],
    ['mail', { domain: 'mail.example.com/path' }],
    ['mail', { domain: 'Mail.Example.com' }],
    ['mail', { domain: 'rich info' }],
    ['jenkins', { jobPrefix: 'bad prefix' }],
    ['jenkins', { jobPrefix: '..' }],
    ['jenkins', { jobPrefix: 'a/../b' }],
  ]
  for (const [key, config] of cases) {
    const res = await app.inject({
      method: 'PUT',
      url: integrationsUrl(projectId, key),
      headers,
      payload: { enabled: false, config },
    })
    expect(res.statusCode, `${key}:${JSON.stringify(config)}`).toBe(400)
    expect(res.json(), `${key}:${JSON.stringify(config)}`).toEqual({ error: 'invalid_config' })
  }
  const stored = db.prepare('select count(*) as count from project_integrations').get() as {
    count: number
  }
  expect(stored.count).toBe(0)
})

test('unknown system keys are 404, including Object.prototype member names', async () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  const { app, sessions, projectId } = setup()
  const headers = headersFor(sessions, 2)

  for (const key of ['nope', 'GitLab', 'toString', 'constructor', '__proto__', 'valueOf']) {
    const put = await app.inject({
      method: 'PUT',
      url: integrationsUrl(projectId, key),
      headers,
      payload: { enabled: false, config: {} },
    })
    expect(put.statusCode, key).toBe(404)
    expect(put.json(), key).toEqual({ error: 'not_found' })

    const probe = await app.inject({
      method: 'POST',
      url: integrationsUrl(projectId, key, '/probe'),
      headers,
    })
    expect(probe.statusCode, key).toBe(404)
    expect(probe.json(), key).toEqual({ error: 'not_found' })
  }
  expect(fetchMock).not.toHaveBeenCalled()
})

test('the enabled flag must be a boolean', async () => {
  const { app, sessions, projectId } = setup()
  const headers = headersFor(sessions, 2)
  for (const payload of [{}, { enabled: 'true', config: {} }, { enabled: 1, config: {} }]) {
    const res = await app.inject({
      method: 'PUT',
      url: integrationsUrl(projectId, 'gitlab'),
      headers,
      payload,
    })
    expect(res.statusCode, JSON.stringify(payload)).toBe(400)
    expect(res.json()).toEqual({ error: 'invalid_request' })
  }
})

test('credential states come from secret metadata only and never leak values', async () => {
  const { db, app, sessions, projectId } = setup()
  addSecretMeta(db, 2, 'gitlab-pat')
  addSecretMeta(db, 2, 'oag-pat')
  addSecretMeta(db, 3, 'gitlab-pat')
  addSecretMeta(db, 5, 'gitlab-pat')
  addSecretMeta(db, 6, 'mail-authcode')

  const res = await app.inject({
    method: 'GET',
    url: integrationsUrl(projectId),
    headers: headersFor(sessions, 2),
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as {
    integrations: Array<{
      key: string
      credential: {
        mode: string
        state: string
        kinds: Array<{ kind: string; label: string; configured: boolean; updatedAt: string | null }>
      }
      teamCredential: { configuredMembers: number; activeMembers: number } | null
    }>
  }
  expect(body.integrations.map((view) => view.key)).toEqual([...INTEGRATION_KEYS])
  const byKey = new Map(body.integrations.map((view) => [view.key, view]))

  const gitlab = byKey.get('gitlab')!
  expect(gitlab.credential.mode).toBe('any')
  expect(gitlab.credential.state).toBe('configured')
  const pat = gitlab.credential.kinds.find((kind) => kind.kind === 'gitlab-pat')!
  expect(pat).toMatchObject({ configured: true })
  expect(typeof pat.updatedAt).toBe('string')
  const ssh = gitlab.credential.kinds.find((kind) => kind.kind === 'gitlab-ssh-key')!
  expect(ssh).toMatchObject({ configured: false, updatedAt: null })
  for (const kind of gitlab.credential.kinds) {
    expect(Object.keys(kind).sort()).toEqual(['configured', 'kind', 'label', 'updatedAt'])
  }

  expect(byKey.get('oag')!.credential).toMatchObject({ mode: 'any', state: 'configured' })
  expect(byKey.get('mail')!.credential).toMatchObject({ mode: 'any', state: 'missing' })
  expect(byKey.get('enterprise-ops')!.credential).toMatchObject({ mode: 'any', state: 'missing' })
  expect(byKey.get('jenkins')!.credential).toEqual({
    mode: 'none',
    state: 'not_applicable',
    kinds: [],
  })
  expect(byKey.get('tencent-docs')!.credential).toEqual({
    mode: 'tenant_oauth',
    state: 'tenant_oauth',
    kinds: [],
  })

  // Only aggregates for owner/admin; no member names and no credential values.
  expect(gitlab.teamCredential).toEqual({ configuredMembers: 2, activeMembers: 3 })
  expect(byKey.get('oag')!.teamCredential).toEqual({ configuredMembers: 1, activeMembers: 3 })
  expect(byKey.get('mail')!.teamCredential).toEqual({ configuredMembers: 1, activeMembers: 3 })
  expect(byKey.get('enterprise-ops')!.teamCredential).toEqual({ configuredMembers: 0, activeMembers: 3 })
  expect(byKey.get('jenkins')!.teamCredential).toBeNull()
  expect(byKey.get('tencent-docs')!.teamCredential).toBeNull()

  const raw = JSON.stringify(body)
  expect(raw).not.toContain('deadbeef')
  expect(raw).not.toContain('owner-user')
  expect(raw).not.toContain('member-user')
  expect(raw).not.toContain('other-member')
  expect(raw).not.toContain('disabled-user')
})

test('members see their own credential state but no team coverage', async () => {
  const { db, app, sessions, projectId } = setup()
  addSecretMeta(db, 2, 'gitlab-pat')
  addSecretMeta(db, 3, 'gitlab-pat')

  const res = await app.inject({
    method: 'GET',
    url: integrationsUrl(projectId),
    headers: headersFor(sessions, 3),
  })
  expect(res.statusCode).toBe(200)
  const views = res.json().integrations as Array<{
    key: string
    credential: { mode: string; state: string }
    teamCredential: unknown
  }>
  for (const view of views) expect(view.teamCredential, view.key).toBeNull()
  expect(views.find((view) => view.key === 'gitlab')!.credential).toMatchObject({
    state: 'configured',
  })
  expect(views.find((view) => view.key === 'mail')!.credential).toMatchObject({ state: 'missing' })
  expect(JSON.stringify(res.json())).not.toContain('member-user')
})

test('global admins see team coverage without being project members', async () => {
  const { db, app, sessions, projectId } = setup()
  addSecretMeta(db, 2, 'gitlab-pat')
  addSecretMeta(db, 3, 'gitlab-pat')
  addSecretMeta(db, 6, 'gitlab-pat')

  const res = await app.inject({
    method: 'GET',
    url: integrationsUrl(projectId),
    headers: headersFor(sessions, 1),
  })
  expect(res.statusCode).toBe(200)
  const gitlab = (res.json().integrations as Array<{
    key: string
    teamCredential: { configuredMembers: number; activeMembers: number } | null
  }>).find((view) => view.key === 'gitlab')!
  expect(gitlab.teamCredential).toEqual({ configuredMembers: 3, activeMembers: 3 })
})

test('authorization matrix: non-members 404, members read-only, owner/admin full', async () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  process.env.HA_PROBE_OAG_URL = 'https://oag.example.com/'
  const { app, sessions, projectId } = setup()
  const headers = {
    admin: headersFor(sessions, 1),
    owner: headersFor(sessions, 2),
    member: headersFor(sessions, 3),
    outsider: headersFor(sessions, 4),
  }
  const listUrl = integrationsUrl(projectId)
  const putUrl = integrationsUrl(projectId, 'gitlab')

  expect((await app.inject({ method: 'GET', url: listUrl, headers: headers.owner })).statusCode).toBe(200)
  expect((await app.inject({ method: 'GET', url: listUrl, headers: headers.admin })).statusCode).toBe(200)
  expect((await app.inject({ method: 'GET', url: listUrl, headers: headers.member })).statusCode).toBe(200)
  expect((await app.inject({ method: 'GET', url: listUrl, headers: headers.outsider })).statusCode).toBe(404)
  expect((await app.inject({ method: 'GET', url: listUrl })).statusCode).toBe(401)

  for (const [role, url] of [
    ['owner', integrationsUrl(projectId, 'oag', '/probe')],
    ['admin', integrationsUrl(projectId, 'tencent-meeting', '/probe')],
  ] as const) {
    const probe = await app.inject({ method: 'POST', url, headers: headers[role] })
    expect(probe.statusCode, `${role} probe`).toBe(200)
  }

  const putPayload = { enabled: false, config: {} }
  expect(
    (await app.inject({ method: 'PUT', url: putUrl, headers: headers.owner, payload: putPayload }))
      .statusCode,
  ).toBe(200)
  expect(
    (await app.inject({ method: 'PUT', url: putUrl, headers: headers.admin, payload: putPayload }))
      .statusCode,
  ).toBe(200)
  for (const [method, url, payload] of [
    ['PUT', putUrl, putPayload],
    ['POST', integrationsUrl(projectId, 'oag', '/probe'), undefined],
  ] as const) {
    const member = await app.inject({ method, url, headers: headers.member, payload })
    expect(member.statusCode, `member ${method}`).toBe(403)
    expect(member.json()).toEqual({ error: 'forbidden' })
    const outsider = await app.inject({ method, url, headers: headers.outsider, payload })
    expect(outsider.statusCode, `outsider ${method}`).toBe(404)
    expect((await app.inject({ method, url, payload })).statusCode, `anon ${method}`).toBe(401)
  }
  // One probe per distinct system key reached the network; the rejected
  // member/outsider/anonymous calls never did.
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

test('invalid and unknown project ids are 404 for every member state', async () => {
  const { app, sessions } = setup()
  for (const projectId of ['abc', '0', '999', '1e3', '-1']) {
    for (const userId of [1, 2]) {
      const res = await app.inject({
        method: 'GET',
        url: integrationsUrl(projectId),
        headers: headersFor(sessions, userId),
      })
      expect(res.statusCode, `${projectId}/${userId}`).toBe(404)
      expect(res.json()).toEqual({ error: 'not_found' })
    }
  }
})

test('PUT and probe require the csrf double-submit token', async () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  const { app, sessions, projectId } = setup()
  const headers = headersFor(sessions, 2, { csrf: false })

  for (const [method, url, payload] of [
    ['PUT', integrationsUrl(projectId, 'gitlab'), { enabled: false, config: {} }],
    ['POST', integrationsUrl(projectId, 'oag', '/probe'), undefined],
  ] as const) {
    const res = await app.inject({ method, url, headers, payload })
    expect(res.statusCode, method).toBe(403)
    expect(res.json(), method).toEqual({ error: 'csrf' })
  }
  expect(fetchMock).not.toHaveBeenCalled()
})

test('GET list never performs a network probe', async () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  const { app, sessions, projectId } = setup()

  const res = await app.inject({
    method: 'GET',
    url: integrationsUrl(projectId),
    headers: headersFor(sessions, 2),
  })
  expect(res.statusCode).toBe(200)
  expect(fetchMock).not.toHaveBeenCalled()
  for (const view of res.json().integrations as Array<{ key: string; probe: unknown }>) {
    expect(view.probe, view.key).toEqual({
      state: 'not_checked',
      statusCode: null,
      latencyMs: null,
      checkedAt: null,
    })
  }
})

test('explicit probe uses the fixed URL and exposes no internal URL or error text', async () => {
  const fetchMock = vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(null, { status: 200 }),
  )
  vi.stubGlobal('fetch', fetchMock)
  process.env.HA_PROBE_OAG_URL = 'https://oag.example.com/'
  const { app, sessions, projectId } = setup()
  const headers = headersFor(sessions, 2)

  const res = await app.inject({
    method: 'POST',
    url: integrationsUrl(projectId, 'oag', '/probe'),
    headers,
    payload: { url: 'https://evil.example/', probeUrl: 'https://evil.example/' },
  })
  expect(res.statusCode).toBe(200)
  expect(res.json().probe).toMatchObject({ state: 'ok', statusCode: 200 })
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const [calledUrl, init] = fetchMock.mock.calls[0]!
  expect(String(calledUrl)).toBe('https://oag.example.com/')
  expect(init).toMatchObject({ method: 'GET', redirect: 'manual', credentials: 'omit' })
  const raw = JSON.stringify(res.json())
  expect(raw).not.toContain('oag.example.com')
  expect(raw).not.toContain('evil.example')
  expect(raw).not.toContain('probeUrl')
})

test('a failing probe maps to unreachable without leaking the exception message', async () => {
  const fetchMock = vi.fn(async () => {
    throw new Error('internal boom https://oag.example.com/')
  })
  vi.stubGlobal('fetch', fetchMock)
  process.env.HA_PROBE_OAG_URL = 'https://oag.example.com/'
  const { app, sessions, projectId } = setup()

  const res = await app.inject({
    method: 'POST',
    url: integrationsUrl(projectId, 'oag', '/probe'),
    headers: headersFor(sessions, 2),
  })
  expect(res.statusCode).toBe(200)
  expect(res.json().probe).toMatchObject({
    state: 'unreachable',
    statusCode: null,
  })
  const raw = JSON.stringify(res.json())
  expect(raw).not.toContain('boom')
  expect(raw).not.toContain('oag.example.com')
})

test('deep links use the fixed origin and degrade to null for legacy bad config', async () => {
  process.env.HA_GITLAB_WEB_URL = 'https://gitlab.example.com/base?x=1'
  const { db, app, sessions, projectId } = setup()
  const headers = headersFor(sessions, 2)

  const put = await app.inject({
    method: 'PUT',
    url: integrationsUrl(projectId, 'gitlab'),
    headers,
    payload: { enabled: true, config: { groupPath: 'enterprise/hundred-artisans' } },
  })
  expect(put.statusCode).toBe(200)
  expect(put.json().integration.deepLink).toBe('https://gitlab.example.com/enterprise/hundred-artisans')

  // Simulate a row written by an older version that bypassed validation.
  db.prepare(
    `update project_integrations set config_json = ?
     where project_id = ? and system_key = 'gitlab'`,
  ).run('{"groupPath":"../etc"}', projectId)

  const res = await app.inject({
    method: 'GET',
    url: integrationsUrl(projectId),
    headers,
  })
  expect(res.statusCode).toBe(200)
  const view = (res.json().integrations as Array<Record<string, unknown>>).find(
    (entry) => entry.key === 'gitlab',
  ) as { deepLink: string | null; missingConfig: string[] }
  expect(view.deepLink).toBeNull()
  expect(view.missingConfig).toEqual(['groupPath'])
})
