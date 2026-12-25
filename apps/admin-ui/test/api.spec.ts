// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, type Router } from 'vue-router'
import { api, ApiError } from '../src/api'
import { createAppRouter } from '../src/router'

interface FakeResponseInit {
  status?: number
  body?: unknown
}

/** Minimal fetch Response stand-in; the client only reads status/ok/json. */
function fakeResponse({ status = 200, body }: FakeResponseInit = {}): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response
}

function clearCookies(): void {
  for (const entry of document.cookie.split(';')) {
    const name = entry.split('=')[0]?.trim()
    if (name !== undefined && name !== '') {
      document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`
    }
  }
}

function lastFetchCall(): [RequestInfo | URL, RequestInit] {
  const fetchMock = vi.mocked(fetch)
  const call = fetchMock.mock.calls.at(-1)
  if (call === undefined || call[1] === undefined) throw new Error('fetch was not called with init')
  return [call[0], call[1]]
}

describe('admin api client', () => {
  let router: Router
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    router = createAppRouter(createMemoryHistory())
    clearCookies()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends credentials and no csrf header on reads', async () => {
    fetchMock.mockResolvedValue(fakeResponse({ body: { users: [] } }))

    await api.listUsers()

    const [url, init] = lastFetchCall()
    expect(url).toBe('/api/admin/users')
    expect(init.credentials).toBe('include')
    expect(init.method).toBe('GET')
    const headers = init.headers as Record<string, string>
    expect(headers['x-csrf-token']).toBeUndefined()
  })

  it('echoes the csrf cookie on write requests', async () => {
    document.cookie = 'ha_csrf=tok123'
    fetchMock.mockResolvedValue(fakeResponse({ status: 201, body: { user: { id: 1 } } }))

    await api.createUser({ username: 'alice', displayName: 'Alice', password: 'Passw0rd!x', roleId: 2 })

    const [, init] = lastFetchCall()
    const headers = init.headers as Record<string, string>
    expect(headers['x-csrf-token']).toBe('tok123')
    expect(headers['content-type']).toBe('application/json')
    expect(init.credentials).toBe('include')
    expect(JSON.parse(String(init.body))).toMatchObject({ username: 'alice', roleId: 2 })
  })

  it('sends the csrf header on PUT capability updates', async () => {
    document.cookie = 'ha_csrf=cap-token'
    fetchMock.mockResolvedValue(fakeResponse({ status: 204 }))

    await api.putCapabilities(7, { tools: ['shell'] })

    const [url, init] = lastFetchCall()
    expect(url).toBe('/api/admin/roles/7/capabilities')
    expect(init.method).toBe('PUT')
    const headers = init.headers as Record<string, string>
    expect(headers['x-csrf-token']).toBe('cap-token')
  })

  it('lists tenants over GET without a csrf header', async () => {
    fetchMock.mockResolvedValue(fakeResponse({ body: { tenants: [] } }))

    await api.listTenants()

    const [url, init] = lastFetchCall()
    expect(url).toBe('/api/admin/tenants')
    expect(init.method).toBe('GET')
    expect(init.credentials).toBe('include')
    expect((init.headers as Record<string, string>)['x-csrf-token']).toBeUndefined()
  })

  it('posts tenant restarts and stops with the csrf header and no body', async () => {
    document.cookie = 'ha_csrf=tenant-token; path=/'

    fetchMock.mockResolvedValue(fakeResponse({ body: { state: 'running' } }))
    const restarted = await api.restartTenant(7)
    const [restartUrl, restartInit] = lastFetchCall()
    expect(restartUrl).toBe('/api/admin/tenants/7/restart')
    expect(restartInit.method).toBe('POST')
    expect(restartInit.body).toBeUndefined()
    expect((restartInit.headers as Record<string, string>)['x-csrf-token']).toBe('tenant-token')
    expect(restarted).toEqual({ state: 'running' })

    fetchMock.mockResolvedValue(fakeResponse({ body: { state: 'stopped' } }))
    const stopped = await api.stopTenant(7)
    const [stopUrl, stopInit] = lastFetchCall()
    expect(stopUrl).toBe('/api/admin/tenants/7/stop')
    expect(stopInit.method).toBe('POST')
    expect(stopInit.body).toBeUndefined()
    expect((stopInit.headers as Record<string, string>)['x-csrf-token']).toBe('tenant-token')
    expect(stopped).toEqual({ state: 'stopped' })
  })

  it('reads the user home overview over GET without a csrf header', async () => {
    fetchMock.mockResolvedValue(
      fakeResponse({
        body: {
          role: { id: 7, name: '后端开发' },
          capabilities: { skills: [], mcpServers: [], shell: false, webAccess: false },
          workspace: null,
          samples: [],
        },
      }),
    )

    const result = await api.meHome()

    const [url, init] = lastFetchCall()
    expect(url).toBe('/api/me/home')
    expect(init.method).toBe('GET')
    expect(init.credentials).toBe('include')
    expect((init.headers as Record<string, string>)['x-csrf-token']).toBeUndefined()
    expect(result.role.name).toBe('后端开发')
    expect(result.workspace).toBeNull()
  })

  it('lists personal secrets over GET without a csrf header', async () => {
    fetchMock.mockResolvedValue(fakeResponse({ body: { secrets: [] } }))

    const result = await api.listSecrets()

    const [url, init] = lastFetchCall()
    expect(url).toBe('/api/me/secrets')
    expect(init.method).toBe('GET')
    expect(init.credentials).toBe('include')
    expect((init.headers as Record<string, string>)['x-csrf-token']).toBeUndefined()
    expect(result).toEqual({ secrets: [] })
  })

  it('puts a secret with the typed value and the csrf header', async () => {
    document.cookie = 'ha_csrf=secrets-token'
    fetchMock.mockResolvedValue(fakeResponse({ status: 204 }))

    await api.setSecret('gitlab-pat', 'fake-pat-value-not-real')

    const [url, init] = lastFetchCall()
    expect(url).toBe('/api/me/secrets/gitlab-pat')
    expect(init.method).toBe('PUT')
    expect(init.credentials).toBe('include')
    const headers = init.headers as Record<string, string>
    expect(headers['x-csrf-token']).toBe('secrets-token')
    expect(headers['content-type']).toBe('application/json')
    expect(JSON.parse(String(init.body))).toEqual({ value: 'fake-pat-value-not-real' })
  })

  it('deletes a secret with DELETE and the csrf header', async () => {
    document.cookie = 'ha_csrf=secrets-token'
    fetchMock.mockResolvedValue(fakeResponse({ status: 204 }))

    await api.deleteSecret('deploy-env')

    const [url, init] = lastFetchCall()
    expect(url).toBe('/api/me/secrets/deploy-env')
    expect(init.method).toBe('DELETE')
    expect(init.body).toBeUndefined()
    expect((init.headers as Record<string, string>)['x-csrf-token']).toBe('secrets-token')
  })

  it('surfaces the secrets API error code', async () => {
    document.cookie = 'ha_csrf=secrets-token'
    fetchMock.mockResolvedValue(fakeResponse({ status: 503, body: { error: 'secrets_unavailable' } }))

    const caught = await api
      .setSecret('oag-pat', 'fake-oag-token')
      .catch((error: unknown) => error)

    expect(caught).toBeInstanceOf(ApiError)
    expect((caught as ApiError).status).toBe(503)
    expect((caught as ApiError).code).toBe('secrets_unavailable')
  })

  it('throws ApiError on 401 and routes to /login', async () => {
    fetchMock.mockResolvedValue(fakeResponse({ status: 401, body: { error: 'unauthorized' } }))

    let caught: unknown
    try {
      await api.listUsers()
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(ApiError)
    const apiError = caught as ApiError
    expect(apiError.status).toBe(401)
    expect(apiError.code).toBe('unauthorized')
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/login'))
  })

  it('lets a quiet session probe answer 401 without redirecting a public page', async () => {
    fetchMock.mockResolvedValue(fakeResponse({ status: 401, body: { error: 'unauthorized' } }))
    await router.push('/no-such-page')
    expect(router.currentRoute.value.path).toBe('/no-such-page')

    await expect(api.me({ quiet: true })).rejects.toBeInstanceOf(ApiError)

    // Quiet means anonymous, not "the session just died": the visitor keeps
    // the explanation page instead of being sent to the login form.
    expect(router.currentRoute.value.path).toBe('/no-such-page')
  })

  it('keeps an LDAP login 401 on the directory form', async () => {
    fetchMock.mockResolvedValue(fakeResponse({ status: 401, body: { error: 'invalid_credentials' } }))
    await router.push('/login/ldap/ad')

    await expect(
      api.ldapLogin({ slug: 'ad', username: 'alice', password: 'wrong' }),
    ).rejects.toBeInstanceOf(ApiError)

    // A wrong directory password is a form error, not an expired session.
    expect(router.currentRoute.value.path).toBe('/login/ldap/ad')
  })

  it('throws ApiError with the server code for other failures', async () => {
    fetchMock.mockResolvedValue(fakeResponse({ status: 409, body: { error: 'username_taken' } }))

    const caught = await api.createUser({
      username: 'bob',
      displayName: 'Bob',
      password: 'Passw0rd!x',
      roleId: 2,
    }).catch((error: unknown) => error)

    expect(caught).toBeInstanceOf(ApiError)
    expect((caught as ApiError).status).toBe(409)
    expect((caught as ApiError).code).toBe('username_taken')
  })

  it('redirects guarded routes to /login when the session is missing', async () => {
    fetchMock.mockResolvedValue(fakeResponse({ status: 401, body: { error: 'unauthorized' } }))

    await router.push('/users')

    expect(router.currentRoute.value.path).toBe('/login')
  })

  it('keeps the user on guarded routes when the session is valid', async () => {
    fetchMock.mockResolvedValue(
      fakeResponse({
        body: {
          user: {
            id: 1,
            username: 'root',
            displayName: 'Root',
            roleId: 1,
            status: 'active',
            mustChangePassword: false,
          },
        },
      }),
    )

    await router.push('/users')

    expect(router.currentRoute.value.path).toBe('/users')
  })

  it('deletes a user with the exact username as the only confirmation field', async () => {
    document.cookie = 'ha_csrf=tok123'
    fetchMock.mockResolvedValue(fakeResponse({ status: 204 }))

    await api.deleteUser(7, 'bob')

    const [url, init] = lastFetchCall()
    expect(url).toBe('/api/admin/users/7')
    expect(init.method).toBe('DELETE')
    const headers = init.headers as Record<string, string>
    expect(headers['x-csrf-token']).toBe('tok123')
    expect(JSON.parse(String(init.body))).toEqual({ confirm: 'bob' })
  })

  it('lists projects over GET without a csrf header', async () => {
    fetchMock.mockResolvedValue(fakeResponse({ body: { projects: [] } }))

    const result = await api.listProjects()

    const [url, init] = lastFetchCall()
    expect(url).toBe('/api/projects')
    expect(init.method).toBe('GET')
    expect((init.headers as Record<string, string>)['x-csrf-token']).toBeUndefined()
    expect(result).toEqual({ projects: [] })
  })

  it('creates a project with the csrf header', async () => {
    document.cookie = 'ha_csrf=tok123'
    fetchMock.mockResolvedValue(fakeResponse({ status: 201, body: { project: { id: 3 } } }))

    await api.createProject({ name: '企业运维', description: '说明' })

    const [url, init] = lastFetchCall()
    expect(url).toBe('/api/projects')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['x-csrf-token']).toBe('tok123')
    expect(JSON.parse(String(init.body))).toEqual({ name: '企业运维', description: '说明' })
  })

  it('deletes a project with the project name as confirmation', async () => {
    document.cookie = 'ha_csrf=tok123'
    fetchMock.mockResolvedValue(fakeResponse({ status: 204 }))

    await api.deleteProject(9, '企业运维')

    const [url, init] = lastFetchCall()
    expect(url).toBe('/api/projects/9')
    expect(init.method).toBe('DELETE')
    expect(JSON.parse(String(init.body))).toEqual({ confirm: '企业运维' })
  })

  it('probes an integration with POST and encodes the candidate query', async () => {
    document.cookie = 'ha_csrf=tok123'
    fetchMock.mockResolvedValue(fakeResponse({ body: { probe: { state: 'not_checked' } } }))

    await api.probeProjectIntegration(9, 'gitlab')
    let [url, init] = lastFetchCall()
    expect(url).toBe('/api/projects/9/integrations/gitlab/probe')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['x-csrf-token']).toBe('tok123')

    fetchMock.mockResolvedValue(fakeResponse({ body: { candidates: [] } }))
    await api.searchMemberCandidates(9, '张 三')
    ;[url, init] = lastFetchCall()
    expect(url).toBe('/api/projects/9/member-candidates?q=%E5%BC%A0+%E4%B8%89')
    expect(init.method).toBe('GET')
  })
})
