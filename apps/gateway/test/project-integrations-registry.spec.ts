import { afterEach, expect, test, vi } from 'vitest'
import { INTEGRATION_KEYS, type IntegrationKey } from '@hundred-artisans/shared'
import {
  INTEGRATION_DEFINITIONS,
  configValueValid,
  deepLinkFor,
  getIntegrationDefinition,
  listIntegrationDefinitions,
  normalizeIntegrationConfig,
  probeUrlFor,
} from '../src/integrations/registry'
import { ProbeService } from '../src/integrations/probe'

const DEFINITION = (key: string) => {
  const definition = getIntegrationDefinition(key)
  if (definition === undefined) throw new Error(`missing definition ${key}`)
  return definition
}

const NOT_CHECKED = {
  state: 'not_checked',
  statusCode: null,
  latencyMs: null,
  checkedAt: null,
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('registry exposes exactly the seven shared keys in the shared order', () => {
  expect(INTEGRATION_KEYS).toHaveLength(7)
  const listed = listIntegrationDefinitions()
  expect(listed.map((definition) => definition.key)).toEqual([...INTEGRATION_KEYS])
  expect(Object.keys(INTEGRATION_DEFINITIONS)).toEqual([...INTEGRATION_KEYS])
  for (const key of INTEGRATION_KEYS) {
    expect(DEFINITION(key).key, key).toBe(key)
  }
})

test('only the declared, non-sensitive config fields exist per system', () => {
  const expected: Record<IntegrationKey, string[]> = {
    gitlab: ['groupPath'],
    oag: ['projectKey'],
    jenkins: ['jobPrefix'],
    mail: ['domain'],
    'tencent-meeting': [],
    'tencent-docs': [],
    'enterprise-ops': [],
  }
  for (const definition of listIntegrationDefinitions()) {
    expect(definition.configFields.map((field) => field.key), definition.key).toEqual(
      expected[definition.key],
    )
    for (const field of definition.configFields) {
      expect(field.key, `${definition.key}.${field.key}`).not.toMatch(
        /token|secret|password|passwd|pwd|api[-_]?key|private[-_]?key|authorization|credential/i,
      )
      expect(typeof field.label).toBe('string')
      expect(field.label.length).toBeGreaterThan(0)
      expect(typeof field.placeholder).toBe('string')
      expect(typeof field.help).toBe('string')
      expect(field.maxLength).toBeGreaterThan(0)
      expect(field.maxLength).toBeLessThanOrEqual(500)
    }
  }
})

test('unknown lookup never falls through to Object.prototype members', () => {
  for (const key of ['', 'nope', 'GitLab', 'gitlab ', 'toString', 'constructor', 'valueOf', '__proto__']) {
    expect(getIntegrationDefinition(key), key).toBeUndefined()
  }
})

test('normalize rejects unknown, sensitive, non-string, control and overlong config values', () => {
  const gitlab = DEFINITION('gitlab')
  const invalid: Array<[string, unknown]> = [
    ['unknown field', { groupPath: 'enterprise', extra: 'x' }],
    ['token field', { groupPath: 'enterprise', token: 'abc' }],
    ['secret field', { groupPath: 'enterprise', clientSecret: 'abc' }],
    ['password field', { groupPath: 'enterprise', password: 'abc' }],
    ['non-string', { groupPath: 42 }],
    ['array body', []],
    ['string body', 'groupPath=enterprise'],
    ['control character', { groupPath: 'enterprise\u0000team' }],
    ['newline', { groupPath: 'enterprise\nteam' }],
    ['overlong', { groupPath: 'a'.repeat(201) }],
  ]
  for (const [label, raw] of invalid) {
    expect(normalizeIntegrationConfig(gitlab, raw), label).toEqual({
      ok: false,
      error: 'invalid_config',
    })
  }
})

test('normalize trims declared fields and reports missing required keys without failing', () => {
  const gitlab = DEFINITION('gitlab')
  expect(normalizeIntegrationConfig(gitlab, null)).toEqual({
    ok: true,
    config: { groupPath: '' },
    missing: ['groupPath'],
  })
  expect(normalizeIntegrationConfig(gitlab, { groupPath: '  enterprise/hundred-artisans  ' })).toEqual({
    ok: true,
    config: { groupPath: 'enterprise/hundred-artisans' },
    missing: [],
  })
  expect(normalizeIntegrationConfig(gitlab, { groupPath: '   ' })).toEqual({
    ok: true,
    config: { groupPath: '' },
    missing: ['groupPath'],
  })
  // Systems without declared fields accept only an empty object.
  expect(normalizeIntegrationConfig(DEFINITION('tencent-docs'), {})).toEqual({
    ok: true,
    config: {},
    missing: [],
  })
})

test('business format validation accepts safe values and rejects traversal/URL-like input', () => {
  expect(configValueValid('groupPath', 'enterprise/hundred-artisans')).toBe(true)
  expect(configValueValid('groupPath', 'enterprise')).toBe(true)
  for (const value of ['..', '.', 'a/../b', 'a/./b', '../a', '/abs', 'a//b', 'a b', 'a:b', 'https://evil.example/x']) {
    expect(configValueValid('groupPath', value), value).toBe(false)
  }

  expect(configValueValid('jobPrefix', 'ENTERPRISE')).toBe(true)
  expect(configValueValid('jobPrefix', 'ENTERPRISE/team')).toBe(true)
  for (const value of ['..', '.', 'a/../b', 'a/./b', '../a', '/abs', 'a//b', 'a b']) {
    expect(configValueValid('jobPrefix', value), value).toBe(false)
  }

  expect(configValueValid('projectKey', 'ENTERPRISE')).toBe(true)
  for (const value of ['enterprise', 'C', '1ENTERPRISE', 'ENTERPRISE-1', 'CM OA', '']) {
    expect(configValueValid('projectKey', value), value).toBe(false)
  }

  expect(configValueValid('domain', 'mail.example.com')).toBe(true)
  expect(configValueValid('domain', 'qa.mail.example.com')).toBe(true)
  for (const value of ['https://mail.example.com', 'mail.example.com/path', 'Mail.Example.com', 'rich info', '']) {
    expect(configValueValid('domain', value), value).toBe(false)
  }
})

test('deep links only combine a fixed origin with a validated relative path', () => {
  const env = {
    HA_GITLAB_WEB_URL: 'https://gitlab.example.com/base?x=1#frag',
    HA_JENKINS_WEB_URL: 'https://jenkins.example.com/ci',
    HA_MAIL_WEB_URL: 'https://mail.example.com/login',
    HA_OAG_WEB_URL: 'https://oag.example.com/portal?x=1#frag',
  } as NodeJS.ProcessEnv

  expect(deepLinkFor(DEFINITION('gitlab'), { groupPath: 'enterprise/hundred-artisans' }, env)).toBe(
    'https://gitlab.example.com/enterprise/hundred-artisans',
  )
  expect(deepLinkFor(DEFINITION('gitlab'), { groupPath: 'enterprise' }, {})).toBeNull()
  expect(deepLinkFor(DEFINITION('gitlab'), { groupPath: 'a/../b' }, env)).toBeNull()
  expect(deepLinkFor(DEFINITION('gitlab'), { groupPath: 'https://evil.example/x' }, env)).toBeNull()
  expect(deepLinkFor(DEFINITION('gitlab'), { groupPath: '//evil.example/x' }, env)).toBeNull()
  expect(deepLinkFor(DEFINITION('gitlab'), {}, env)).toBeNull()

  expect(deepLinkFor(DEFINITION('jenkins'), { jobPrefix: 'ENTERPRISE/team' }, env)).toBe(
    'https://jenkins.example.com/job/ENTERPRISE/team/',
  )
  expect(deepLinkFor(DEFINITION('jenkins'), { jobPrefix: '..' }, env)).toBeNull()
  expect(deepLinkFor(DEFINITION('jenkins'), { jobPrefix: 'a/../b' }, env)).toBeNull()
  expect(deepLinkFor(DEFINITION('jenkins'), { jobPrefix: 'ENTERPRISE' }, {})).toBeNull()

  expect(deepLinkFor(DEFINITION('oag'), { projectKey: 'ENTERPRISE' }, env)).toBe(
    'https://oag.example.com/browse/ENTERPRISE',
  )
  expect(deepLinkFor(DEFINITION('oag'), { projectKey: 'ENTERPRISE' }, {})).toBeNull()
  expect(deepLinkFor(DEFINITION('oag'), { projectKey: 'enterprise' }, env)).toBeNull()
  expect(deepLinkFor(DEFINITION('oag'), { projectKey: '../../x' }, env)).toBeNull()
  expect(deepLinkFor(DEFINITION('oag'), {}, env)).toBeNull()

  expect(deepLinkFor(DEFINITION('mail'), { domain: 'mail.example.com' }, env)).toBe(
    'https://mail.example.com',
  )
  expect(deepLinkFor(DEFINITION('mail'), { domain: 'mail.example.com' }, {})).toBeNull()

  // Fixed public deep links never take user input.
  expect(deepLinkFor(DEFINITION('tencent-meeting'), {}, env)).toBe('https://meeting.tencent.com/')
  expect(deepLinkFor(DEFINITION('tencent-docs'), {}, env)).toBe('https://docs.qq.com/')
  expect(deepLinkFor(DEFINITION('enterprise-ops'), {}, env)).toBeNull()
})

test('probe URLs come from the registry or deployment env, never from callers', () => {
  expect(probeUrlFor(DEFINITION('oag'), { HA_PROBE_OAG_URL: 'https://oag.example.com/' })).toBe(
    'https://oag.example.com/',
  )
  expect(probeUrlFor(DEFINITION('oag'), {})).toBeNull()
  expect(probeUrlFor(DEFINITION('tencent-meeting'), {})).toBe('https://meeting.tencent.com/')
  expect(probeUrlFor(DEFINITION('tencent-docs'), {})).toBe('https://docs.qq.com/')

  const env = { HA_PROBE_GITLAB_URL: 'https://gitlab.internal.example:8443/probe' }
  expect(probeUrlFor(DEFINITION('gitlab'), env)).toBe(
    'https://gitlab.internal.example:8443/probe',
  )
  expect(probeUrlFor(DEFINITION('gitlab'), {})).toBeNull()
  expect(probeUrlFor(DEFINITION('gitlab'), { HA_PROBE_GITLAB_URL: 'ftp://x/' })).toBeNull()
  expect(probeUrlFor(DEFINITION('gitlab'), { HA_PROBE_GITLAB_URL: 'not a url' })).toBeNull()
  expect(probeUrlFor(DEFINITION('enterprise-ops'), {})).toBeNull()
})

function okResponse(status = 200): Response {
  return new Response(null, { status })
}

function fetchMock(): ReturnType<typeof vi.fn> {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => okResponse())
}

test('probe sends a hardened GET to the fixed URL and exposes no internals', async () => {
  const fetchImpl = fetchMock()
  const service = new ProbeService({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    env: { HA_PROBE_OAG_URL: 'https://oag.example.com/' } as NodeJS.ProcessEnv,
  })

  const result = await service.probe('oag')
  expect(result).toMatchObject({ state: 'ok', statusCode: 200 })
  expect(typeof result.latencyMs).toBe('number')
  expect(new Date(result.checkedAt!).toISOString()).toBe(result.checkedAt)
  expect(Object.keys(result).sort()).toEqual(['checkedAt', 'latencyMs', 'state', 'statusCode'])
  expect(JSON.stringify(result)).not.toContain('oag.example.com')

  expect(fetchImpl).toHaveBeenCalledTimes(1)
  const [url, init] = fetchImpl.mock.calls[0]!
  expect(String(url)).toBe('https://oag.example.com/')
  expect(init).toMatchObject({ method: 'GET', redirect: 'manual', credentials: 'omit' })
  const headerNames = Object.keys((init?.headers ?? {}) as Record<string, string>).map((name) =>
    name.toLowerCase(),
  )
  expect(headerNames).not.toContain('authorization')
  expect(headerNames).not.toContain('cookie')
})

test('probe uses the deployment env URL for internal systems', async () => {
  const fetchImpl = fetchMock()
  const service = new ProbeService({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    env: { HA_PROBE_GITLAB_URL: 'https://gitlab.internal.example/probe' },
  })
  const result = await service.probe('gitlab')
  expect(result.state).toBe('ok')
  expect(String(fetchImpl.mock.calls[0]![0])).toBe('https://gitlab.internal.example/probe')
})

test('systems without a probe URL are not_checked and never fetched', async () => {
  const fetchImpl = fetchMock()
  const service = new ProbeService({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    env: {},
  })
  expect(await service.probe('enterprise-ops')).toEqual(NOT_CHECKED)
  expect(await service.probe('gitlab')).toEqual(NOT_CHECKED)
  // Unknown keys must not resolve through Object.prototype either.
  expect(await service.probe('toString' as IntegrationKey)).toEqual(NOT_CHECKED)
  expect(fetchImpl).not.toHaveBeenCalled()
})

test('probe maps status codes per the fixed contract', async () => {
  const cases: Array<[number, string]> = [
    [200, 'ok'],
    [301, 'ok'],
    [302, 'ok'],
    [401, 'ok'],
    [403, 'ok'],
    [500, 'http_error'],
    [503, 'http_error'],
  ]
  for (const [status, expected] of cases) {
    const service = new ProbeService({
      fetchImpl: (async () => okResponse(status)) as unknown as typeof fetch,
      env: { HA_PROBE_OAG_URL: 'https://oag.example.com/' } as NodeJS.ProcessEnv,
    })
    const result = await service.probe('oag')
    expect(result.state, String(status)).toBe(expected)
    expect(result.statusCode).toBe(status)
  }
})

test('network failures map to unreachable without leaking the error message', async () => {
  const service = new ProbeService({
    fetchImpl: (async () => {
      throw new Error('internal boom https://oag.example.com/')
    }) as unknown as typeof fetch,
    env: { HA_PROBE_OAG_URL: 'https://oag.example.com/' } as NodeJS.ProcessEnv,
  })
  const result = await service.probe('oag')
  expect(result).toMatchObject({ state: 'unreachable', statusCode: null })
  expect(JSON.stringify(result)).not.toContain('boom')
  expect(JSON.stringify(result)).not.toContain('oag.example.com')
})

test('the default 1.5s timeout aborts the request and maps to timeout', async () => {
  vi.useFakeTimers()
  const fetchImpl = vi.fn(
    (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
      }),
  )
  const service = new ProbeService({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    env: { HA_PROBE_OAG_URL: 'https://oag.example.com/' } as NodeJS.ProcessEnv,
  })

  const pending = service.probe('oag')
  await vi.advanceTimersByTimeAsync(1499)
  await vi.advanceTimersByTimeAsync(1)
  const result = await pending
  expect(result).toMatchObject({ state: 'timeout', statusCode: null })
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

test('results are cached for 60s, including failures', async () => {
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z')
  const now = () => new Date(nowMs)
  const failing = vi.fn(async () => {
    throw new Error('boom')
  })
  const service = new ProbeService({
    fetchImpl: failing as unknown as typeof fetch,
    env: { HA_PROBE_OAG_URL: 'https://oag.example.com/' } as NodeJS.ProcessEnv,
    now,
  })

  expect((await service.probe('oag')).state).toBe('unreachable')
  expect((await service.probe('oag')).state).toBe('unreachable')
  expect(failing).toHaveBeenCalledTimes(1)

  nowMs += 60_000
  expect(service.getCached('oag').state).toBe('unreachable')
  await service.probe('oag')
  expect(failing).toHaveBeenCalledTimes(1)

  nowMs += 1
  expect(service.getCached('oag').state).toBe('not_checked')
  await service.probe('oag')
  expect(failing).toHaveBeenCalledTimes(2)
})

test('consecutive probe failures open the circuit until the cooldown ends', async () => {
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z')
  const now = () => new Date(nowMs)
  const failing = vi.fn(async () => {
    throw new Error('boom')
  })
  const service = new ProbeService({
    fetchImpl: failing as unknown as typeof fetch,
    env: { HA_PROBE_OAG_URL: 'https://oag.example.com/' } as NodeJS.ProcessEnv,
    now,
    cacheTtlMs: 0,
    circuitFailureThreshold: 3,
    circuitCooldownMs: 60_000,
  })

  for (let i = 0; i < 3; i++) {
    nowMs += 1
    expect((await service.probe('oag')).state).toBe('unreachable')
  }
  expect(failing).toHaveBeenCalledTimes(3)

  nowMs += 1
  const open = await service.probe('oag')
  expect(open.state).toBe('circuit_open')
  expect(open.statusCode).toBeNull()
  // 冷却期内不发外呼；列表只读也显示熔断状态。
  expect(failing).toHaveBeenCalledTimes(3)
  expect(service.getCached('oag').state).toBe('circuit_open')
  expect(service.circuitStatus('oag').open).toBe(true)
  expect(service.circuitSnapshot()).toEqual([
    expect.objectContaining({ key: 'oag', open: true, consecutiveFailures: 3 }),
  ])

  // 冷却结束自动半开：下一次探测重新外呼。
  nowMs += 60_000
  expect((await service.probe('oag')).state).toBe('unreachable')
  expect(failing).toHaveBeenCalledTimes(4)
})

test('a successful probe keeps the circuit closed', async () => {
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z')
  const fetchImpl = fetchMock()
  const service = new ProbeService({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    env: { HA_PROBE_OAG_URL: 'https://oag.example.com/' } as NodeJS.ProcessEnv,
    now: () => new Date((nowMs += 1)),
    cacheTtlMs: 0,
    circuitFailureThreshold: 1,
  })

  expect((await service.probe('oag')).state).toBe('ok')
  expect((await service.probe('oag')).state).toBe('ok')
  expect(fetchImpl).toHaveBeenCalledTimes(2)
  expect(service.circuitStatus('oag').open).toBe(false)
})

test('concurrent probes for the same key share one request', async () => {
  let resolveFetch: ((response: Response) => void) | undefined
  const fetchImpl = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve
      }),
  )
  const service = new ProbeService({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    env: { HA_PROBE_OAG_URL: 'https://oag.example.com/' } as NodeJS.ProcessEnv,
  })

  const first = service.probe('oag')
  const second = service.probe('oag')
  expect(fetchImpl).toHaveBeenCalledTimes(1)

  resolveFetch!(okResponse())
  const [firstResult, secondResult] = await Promise.all([first, second])
  expect(firstResult.state).toBe('ok')
  expect(secondResult.state).toBe('ok')

  await service.probe('oag')
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})
