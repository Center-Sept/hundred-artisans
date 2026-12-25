import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { classifyWrite, createProxyServer, parseRequestTarget, type ProxyConfig } from '../src/server'
import { parseKnowledgeBind } from '../src/validation'

const TOKEN = 'test-token-value'
const GATEWAY_CONTAINER = 'hundred-artisans-gateway'

type JsonObject = Record<string, unknown>

interface UpstreamCall {
  readonly method: string | undefined
  readonly url: string | undefined
  readonly headers: http.IncomingHttpHeaders
  readonly body: string
}

interface FakeUpstream {
  readonly calls: UpstreamCall[]
  close(): Promise<void>
}

async function listenUnix(server: http.Server, socketPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      resolve()
    })
  })
}

async function startUpstream(socketPath: string): Promise<FakeUpstream> {
  const calls: UpstreamCall[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      calls.push({ method: req.method, url: req.url, headers: req.headers, body })
      res.writeHead(201, { 'content-type': 'application/json', 'x-upstream': 'fake' })
      res.end(JSON.stringify({ received: body }))
    })
  })
  await listenUnix(server, socketPath)
  return {
    calls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      }),
  }
}

/** 接受连接但永不响应的上游，用于空闲超时测试。 */
async function startHangingUpstream(socketPath: string): Promise<FakeUpstream> {
  const calls: UpstreamCall[] = []
  const server = http.createServer((req) => {
    calls.push({ method: req.method, url: req.url, headers: req.headers, body: '' })
    // 故意不响应。
  })
  await listenUnix(server, socketPath)
  return {
    calls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      }),
  }
}

interface ProxyHandle {
  readonly url: string
  readonly port: number
  close(): Promise<void>
}

function proxyConfig(socketPath: string, overrides: Partial<ProxyConfig> = {}): ProxyConfig {
  return {
    socketPath,
    token: TOKEN,
    port: 0,
    host: '127.0.0.1',
    gatewayContainer: GATEWAY_CONTAINER,
    ...overrides,
  }
}

async function startProxy(socketPath: string, overrides: Partial<ProxyConfig> = {}): Promise<ProxyHandle> {
  const server = createProxyServer(proxyConfig(socketPath, overrides))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve()
    })
  })
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      }),
  }
}

function rawRequest(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1')
    let data = ''
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      resolve(data)
    }
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      socket.write(payload)
    })
    socket.on('data', (chunk: string) => {
      data += chunk
    })
    socket.on('end', finish)
    socket.on('close', finish)
    socket.on('error', reject)
    socket.setTimeout(5000, () => {
      socket.destroy()
      reject(new Error('raw request timeout'))
    })
  })
}

function statusOf(rawResponse: string): number {
  const match = /^HTTP\/1\.1 ([0-9]{3})/.exec(rawResponse)
  return match === null ? 0 : Number.parseInt(match[1], 10)
}

function rawGet(target: string, extraHeaders = ''): string {
  return `GET ${target} HTTP/1.1\r\nHost: proxy\r\nx-docker-proxy-token: ${TOKEN}\r\nConnection: close\r\n${extraHeaders}\r\n`
}

async function postCreate(proxyUrl: string, name: string | null, body: string, version = ''): Promise<Response> {
  const query = name === null ? '' : `?name=${encodeURIComponent(name)}`
  return fetch(`${proxyUrl}${version}/containers/create${query}`, {
    method: 'POST',
    headers: {
      'x-docker-proxy-token': TOKEN,
      'content-type': 'application/json',
    },
    body,
  })
}

describe('请求目标解析（校验与转发共用同一份）', () => {
  test('规范化路径，保留查询串', () => {
    expect(parseRequestTarget('/containers/hundred-artisans-u-alice/./json?x=1')).toEqual({
      pathname: '/containers/hundred-artisans-u-alice/json',
      search: '?x=1',
    })
  })

  test('在这里一次性剥离 /v1.4x 版本前缀', () => {
    expect(parseRequestTarget('/v1.44/containers/create?name=hundred-artisans-u-alice')).toEqual({
      pathname: '/containers/create',
      search: '?name=hundred-artisans-u-alice',
    })
    expect(parseRequestTarget('/v1.52/networks/hundred-artisans-u7/connect')).toEqual({
      pathname: '/networks/hundred-artisans-u7/connect',
      search: '',
    })
  })

  test.each([
    '/secrets/../containers/json',
    '/containers/json#/../../secrets',
    '/\\evil/containers/json',
    '//host/containers/json',
    '/secrets/%2e%2e/containers/json',
    '/containers%2fjson',
    '/containers/json%09',
    '/containers/json%0a',
    'http://evil.example/_ping',
    '_ping',
    '/containers/json\u0000',
  ])('拒绝 %s', (target) => {
    expect(parseRequestTarget(target)).toBeNull()
  })
})

describe('写方法 fail-closed 分类', () => {
  test('已有写接口都有校验分支', () => {
    expect(classifyWrite('POST', '/containers/create')).toBe('container-create')
    expect(classifyWrite('POST', '/networks/create')).toBe('network-create')
    expect(classifyWrite('POST', '/volumes/create')).toBe('volume-create')
    expect(classifyWrite('POST', '/networks/hundred-artisans-u7/connect')).toBe('network-connect')
    expect(classifyWrite('POST', '/containers/hundred-artisans-u-alice/start')).toBe('lifecycle')
    expect(classifyWrite('DELETE', '/volumes/hundred-artisans-home-3')).toBe('lifecycle')
  })

  test('没有校验分支的写请求返回 null（调用方 403）', () => {
    expect(classifyWrite('POST', '/_ping')).toBeNull()
    expect(classifyWrite('PUT', '/containers/hundred-artisans-u-alice/start')).toBeNull()
    expect(classifyWrite('DELETE', '/containers')).toBeNull()
  })
})

describe('docker-proxy 鉴权', () => {
  let dir: string
  let upstream: FakeUpstream
  let proxy: ProxyHandle

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tdp-'))
    upstream = await startUpstream(join(dir, 'docker.sock'))
    proxy = await startProxy(join(dir, 'docker.sock'))
  })

  afterAll(async () => {
    await proxy.close()
    await upstream.close()
    await rm(dir, { recursive: true, force: true })
  })

  test('缺少令牌返回 401，且不回显令牌、不触达上游', async () => {
    const before = upstream.calls.length
    const res = await fetch(`${proxy.url}/_ping`)
    expect(res.status).toBe(401)
    const body = await res.text()
    expect(body).not.toContain(TOKEN)
    expect(body).toContain('unauthorized')
    expect(upstream.calls.length).toBe(before)
  })

  test('错误令牌（同长与不同长）都返回 401', async () => {
    const before = upstream.calls.length
    for (const wrong of ['DUMMY_SECRET_1', 'short']) {
      const res = await fetch(`${proxy.url}/_ping`, {
        headers: { 'x-docker-proxy-token': wrong },
      })
      expect(res.status).toBe(401)
      const body = await res.text()
      expect(body).not.toContain(TOKEN)
      expect(body).not.toContain(wrong)
    }
    expect(upstream.calls.length).toBe(before)
  })

  test('重复的令牌头返回 401，且不触达上游', async () => {
    const before = upstream.calls.length
    const raw = await rawRequest(
      proxy.port,
      `GET /_ping HTTP/1.1\r\nHost: proxy\r\nx-docker-proxy-token: ${TOKEN}\r\nx-docker-proxy-token: ${TOKEN}\r\nConnection: close\r\n\r\n`,
    )
    expect(statusOf(raw)).toBe(401)
    expect(upstream.calls.length).toBe(before)
  })

  test('令牌大小写不敏感的头名也能识别', async () => {
    const res = await fetch(`${proxy.url}/_ping`, {
      headers: { 'X-Docker-Proxy-Token': TOKEN },
    })
    expect(res.status).toBe(201)
  })

  test('令牌正确但路径不在白名单返回 403，且不触达上游', async () => {
    const before = upstream.calls.length
    for (const [method, path] of [
      ['GET', '/secrets'],
      ['POST', '/containers/hundred-artisans-u-alice/exec'],
      ['GET', '/containers/hundred-artisans-gateway/json'],
      ['DELETE', '/containers/hundred-artisans-docker-proxy'],
      ['POST', '/volumes/prune'],
    ]) {
      const res = await fetch(`${proxy.url}${path}`, {
        method,
        headers: { 'x-docker-proxy-token': TOKEN },
      })
      expect(res.status).toBe(403)
    }
    expect(upstream.calls.length).toBe(before)
  })
})

describe('docker-proxy 校验/转发差异回归', () => {
  let dir: string
  let upstream: FakeUpstream
  let proxy: ProxyHandle

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tdp-'))
    upstream = await startUpstream(join(dir, 'docker.sock'))
    proxy = await startProxy(join(dir, 'docker.sock'))
  })

  afterAll(async () => {
    await proxy.close()
    await upstream.close()
    await rm(dir, { recursive: true, force: true })
  })

  test.each([
    '/secrets/../containers/json',
    '/containers/json#/../../secrets',
    '/\\evil/containers/json',
    '//host/x',
    '/secrets/%2e%2e/containers/json',
    '/containers%2fjson',
    '/containers/json%09',
    '/containers/json%0a',
  ])('恶意目标 %s 返回 403 且不触达上游', async (target) => {
    const before = upstream.calls.length
    const raw = await rawRequest(proxy.port, rawGet(target))
    expect(statusOf(raw)).toBe(403)
    expect(upstream.calls.length).toBe(before)
  })

  test('原始控制字符在 HTTP 解析层就被拒绝，且不触达上游', async () => {
    const before = upstream.calls.length
    // 字面 TAB 无法通过 Node 的 HTTP 解析器（400），确保它不会被转发即可。
    const raw = await rawRequest(proxy.port, `GET /containers/json\t HTTP/1.1\r\nHost: proxy\r\nx-docker-proxy-token: ${TOKEN}\r\nConnection: close\r\n\r\n`)
    expect([400, 403]).toContain(statusOf(raw))
    expect(upstream.calls.length).toBe(before)
  })

  test('合法请求转发规范化后的 pathname + search', async () => {
    const raw = await rawRequest(proxy.port, rawGet('/containers/hundred-artisans-u-alice/./json?x=1&y=2'))
    expect(statusOf(raw)).toBe(201)
    expect(upstream.calls.at(-1)?.url).toBe('/containers/hundred-artisans-u-alice/json?x=1&y=2')
  })
})

describe('docker-proxy 转发', () => {
  let dir: string
  let upstream: FakeUpstream
  let proxy: ProxyHandle

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tdp-'))
    upstream = await startUpstream(join(dir, 'docker.sock'))
    proxy = await startProxy(join(dir, 'docker.sock'))
  })

  afterAll(async () => {
    await proxy.close()
    await upstream.close()
    await rm(dir, { recursive: true, force: true })
  })

  test('转发方法、完整路径（含查询串）、请求体与响应头/状态码', async () => {
    const payload = '{"signal":"SIGTERM"}'
    const res = await fetch(`${proxy.url}/containers/hundred-artisans-u-alice/stop?t=10`, {
      method: 'POST',
      headers: {
        'x-docker-proxy-token': TOKEN,
        'content-type': 'application/json',
      },
      body: payload,
    })

    expect(res.status).toBe(201)
    expect(res.headers.get('x-upstream')).toBe('fake')
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual({ received: payload })

    const call = upstream.calls.at(-1)
    expect(call?.method).toBe('POST')
    expect(call?.url).toBe('/containers/hundred-artisans-u-alice/stop?t=10')
    expect(call?.body).toBe(payload)
    expect(call?.headers['content-type']).toBe('application/json')
    // 代理令牌只用于本服务鉴权，绝不能出现在发往 Docker 的请求里。
    expect(call?.headers['x-docker-proxy-token']).toBeUndefined()
  })

  test('GET 查询串原样保留', async () => {
    const res = await fetch(`${proxy.url}/containers/json?all=1&size=0`, {
      headers: { 'x-docker-proxy-token': TOKEN },
    })
    expect(res.status).toBe(201)
    expect(upstream.calls.at(-1)?.url).toBe('/containers/json?all=1&size=0')
  })

  test('剥离 Connection 点名的首部、凭据与代理首部', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: proxy.port,
          path: '/containers/hundred-artisans-u-alice/start',
          method: 'POST',
          headers: {
            'x-docker-proxy-token': TOKEN,
            connection: 'x-secret',
            'x-secret': 'leak',
            authorization: 'Bearer leak',
            cookie: 'a=b',
            'proxy-x': 'p',
            'x-keep': 'yes',
          },
        },
        (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode ?? 0))
        },
      )
      req.on('error', reject)
      req.end()
    })

    expect(status).toBe(201)
    const headers = upstream.calls.at(-1)?.headers
    expect(headers?.['x-secret']).toBeUndefined()
    expect(headers?.authorization).toBeUndefined()
    expect(headers?.cookie).toBeUndefined()
    expect(headers?.['proxy-x']).toBeUndefined()
    expect(headers?.['x-keep']).toBe('yes')
    expect(headers?.['x-docker-proxy-token']).toBeUndefined()
  })

  test('分块请求体流式转发', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: proxy.port,
          path: '/containers/hundred-artisans-u-alice/kill',
          method: 'POST',
          headers: { 'x-docker-proxy-token': TOKEN },
        },
        (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode ?? 0))
        },
      )
      req.on('error', reject)
      // 不设置 content-length，Node 会使用 chunked 编码。
      req.write('chunk-one')
      setTimeout(() => {
        req.write('-two')
        req.end()
      }, 10)
    })

    expect(status).toBe(201)
    expect(upstream.calls.at(-1)?.body).toBe('chunk-one-two')
  })

  test('上游不可达返回 502', async () => {
    const missing = await startProxy(join(dir, 'missing.sock'))
    try {
      const res = await fetch(`${missing.url}/_ping`, {
        headers: { 'x-docker-proxy-token': TOKEN },
      })
      expect(res.status).toBe(502)
      const body = await res.text()
      expect(body).toContain('bad gateway')
      expect(body).not.toContain(TOKEN)
    } finally {
      await missing.close()
    }
  })
})

describe('容器创建请求体校验', () => {
  let dir: string
  let upstream: FakeUpstream
  let proxy: ProxyHandle

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tdp-'))
    upstream = await startUpstream(join(dir, 'docker.sock'))
    proxy = await startProxy(join(dir, 'docker.sock'))
  })

  afterAll(async () => {
    await proxy.close()
    await upstream.close()
    await rm(dir, { recursive: true, force: true })
  })

  function baseCreateBody(): JsonObject {
    return {
      Image: 'hundred-artisans-runtime:0.2.2-rc.5',
      Env: ['HA_TRUSTED_HOSTS=localhost'],
      HostConfig: {
        Binds: ['hundred-artisans-home-7:/home/artisan'],
        NetworkMode: 'hundred-artisans-u7',
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        Tmpfs: { '/tmp': '' },
        NanoCpus: 500_000_000,
        Memory: 536_870_912,
      },
    }
  }

  function withHost(patch: (host: JsonObject) => void): JsonObject {
    const body = baseCreateBody()
    const host = body.HostConfig as JsonObject
    patch(host)
    return body
  }

  test('合法请求转发重新序列化后的安全字段', async () => {
    const body = baseCreateBody()
    const res = await postCreate(proxy.url, 'hundred-artisans-u-alice', JSON.stringify(body))
    expect(res.status).toBe(201)

    const call = upstream.calls.at(-1)
    expect(call?.url).toBe('/containers/create?name=hundred-artisans-u-alice')
    expect(JSON.parse(call?.body ?? 'null')).toEqual(body)
  })

  test('允许显式的 seccomp=unconfined，但拒绝任意 seccomp 路径', async () => {
    const body = withHost((host) => {
      host.SecurityOpt = ['no-new-privileges', 'seccomp=unconfined']
    })
    const res = await postCreate(proxy.url, 'hundred-artisans-u-alice', JSON.stringify(body))
    expect(res.status).toBe(201)

    const before = upstream.calls.length
    const rejected = withHost((host) => {
      host.SecurityOpt = ['seccomp=/tmp/custom.json']
    })
    const bad = await postCreate(proxy.url, 'hundred-artisans-u-alice', JSON.stringify(rejected))
    expect(bad.status).toBe(403)
    expect(upstream.calls.length).toBe(before)
  })

  test('版本前缀不能绕过请求体校验：合法请求按无前缀路径转发', async () => {
    const before = upstream.calls.length
    const res = await postCreate(proxy.url, 'hundred-artisans-u-alice', JSON.stringify(baseCreateBody()), '/v1.44')
    expect(res.status).toBe(201)
    expect(upstream.calls.length).toBe(before + 1)
    expect(upstream.calls.at(-1)?.url).toBe('/containers/create?name=hundred-artisans-u-alice')
  })

  test('版本前缀不能绕过请求体校验：Privileged/PidMode 仍然 403', async () => {
    const before = upstream.calls.length
    const body = withHost((host) => {
      host.Privileged = true
      host.PidMode = 'host'
    })
    const res = await postCreate(proxy.url, 'hundred-artisans-u-alice', JSON.stringify(body), '/v1.44')
    expect(res.status).toBe(403)
    expect(upstream.calls.length).toBe(before)
  })

  const rejections: ReadonlyArray<readonly [string, string | null, JsonObject | string]> = [
    ['name 为网关容器', 'hundred-artisans-gateway', baseCreateBody()],
    ['name 为代理容器', 'hundred-artisans-docker-proxy', baseCreateBody()],
    ['缺少 name', null, baseCreateBody()],
    ['非运行时镜像', 'hundred-artisans-u-alice', { ...baseCreateBody(), Image: 'nginx:latest' }],
    ['镜像缺 tag', 'hundred-artisans-u-alice', { ...baseCreateBody(), Image: 'hundred-artisans-runtime' }],
    ['Privileged', 'hundred-artisans-u-alice', withHost((h) => { h.Privileged = true })],
    ['PidMode', 'hundred-artisans-u-alice', withHost((h) => { h.PidMode = 'host' })],
    ['UsernsMode', 'hundred-artisans-u-alice', withHost((h) => { h.UsernsMode = 'host' })],
    ['Devices', 'hundred-artisans-u-alice', withHost((h) => { h.Devices = [] })],
    ['Binds 目标不是 /home/artisan', 'hundred-artisans-u-alice', withHost((h) => { h.Binds = ['/etc:/etc'] })],
    ['Binds 卷名不在租户命名空间', 'hundred-artisans-u-alice', withHost((h) => { h.Binds = ['other-volume:/home/artisan'] })],
    ['Binds 用宿主路径伪装成卷', 'hundred-artisans-u-alice', withHost((h) => { h.Binds = ['/var/lib/hundred-artisans-home-1:/home/artisan'] })],
    ['Binds 带 :ro 后缀', 'hundred-artisans-u-alice', withHost((h) => { h.Binds = ['hundred-artisans-home-1:/home/artisan:ro'] })],
    ['HostConfig 未知字段', 'hundred-artisans-u-alice', withHost((h) => { h.RestartPolicy = { Name: 'always' } })],
    ['容器级未知字段', 'hundred-artisans-u-alice', { ...baseCreateBody(), NetworkingConfig: {} }],
    ['NetworkMode 非租户网络', 'hundred-artisans-u-alice', withHost((h) => { h.NetworkMode = 'bridge' })],
    ['NetworkMode 为网关网络', 'hundred-artisans-u-alice', withHost((h) => { h.NetworkMode = 'hundred-artisans-gateway' })],
    ['ReadonlyRootfs=false', 'hundred-artisans-u-alice', withHost((h) => { h.ReadonlyRootfs = false })],
    ['缺少 ReadonlyRootfs', 'hundred-artisans-u-alice', withHost((h) => { delete h.ReadonlyRootfs })],
    ['CapDrop 缺 ALL', 'hundred-artisans-u-alice', withHost((h) => { h.CapDrop = ['CHOWN'] })],
    ['缺少 CapDrop', 'hundred-artisans-u-alice', withHost((h) => { delete h.CapDrop })],
    ['SecurityOpt 越权', 'hundred-artisans-u-alice', withHost((h) => { h.SecurityOpt = ['seccomp=/tmp/custom.json'] })],
    ['Tmpfs 挂载点越权', 'hundred-artisans-u-alice', withHost((h) => { h.Tmpfs = { '/run': '' } })],
    ['内存参数不是整数', 'hundred-artisans-u-alice', withHost((h) => { h.Memory = '512m' })],
    ['请求体不是 JSON', 'hundred-artisans-u-alice', '{not json'],
  ]

  test.each(rejections)('拒绝：%s', async (_label, name, body) => {
    const before = upstream.calls.length
    const payload = typeof body === 'string' ? body : JSON.stringify(body)
    const res = await postCreate(proxy.url, name, payload)
    expect(res.status).toBe(403)
    expect(upstream.calls.length).toBe(before)
  })
})

describe('parseKnowledgeBind 配置校验', () => {
  const OK = '/opt/hundred-artisans/knowledge:/home/artisan/knowledge:ro'

  test('未配置时返回 null', () => {
    expect(parseKnowledgeBind(undefined)).toBeNull()
    expect(parseKnowledgeBind('')).toBeNull()
  })

  test('合法挂载串原样返回', () => {
    expect(parseKnowledgeBind(OK)).toBe(OK)
    expect(parseKnowledgeBind('/srv/kb_1/x:/home/artisan/knowledge:ro')).toBe('/srv/kb_1/x:/home/artisan/knowledge:ro')
  })

  test.each([
    ['相对路径', 'opt/knowledge:/home/artisan/knowledge:ro'],
    ['含 ..', '/opt/../etc:/home/artisan/knowledge:ro'],
    ['目标不是 knowledge', '/opt/knowledge:/home/artisan'],
    ['缺少 :ro', '/opt/knowledge:/home/artisan/knowledge'],
    ['可写挂载', '/opt/knowledge:/home/artisan/knowledge:rw'],
    ['多段冒号', '/opt/knowledge:/home/artisan/knowledge:ro:z'],
    ['带空格', '/opt/team knowledge:/home/artisan/knowledge:ro'],
  ])('拒绝：%s', (_label, raw) => {
    expect(() => parseKnowledgeBind(raw)).toThrow(/not a safe host bind/)
  })
})

describe('共享知识库只读挂载放行', () => {
  const KNOWLEDGE = '/opt/hundred-artisans/knowledge:/home/artisan/knowledge:ro'
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tdp-kb-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function createBody(binds: string[]): JsonObject {
    return {
      Image: 'hundred-artisans-runtime:0.2.2-rc.5',
      Env: ['HA_TRUSTED_HOSTS=localhost'],
      HostConfig: {
        Binds: binds,
        NetworkMode: 'hundred-artisans-u7',
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        Tmpfs: { '/tmp': '' },
        NanoCpus: 500_000_000,
        Memory: 536_870_912,
      },
    }
  }

  async function withProxy<T>(overrides: Partial<ProxyConfig>, run: (ctx: { proxy: ProxyHandle; upstream: FakeUpstream }) => Promise<T>): Promise<T> {
    const upstream = await startUpstream(join(dir, 'docker.sock'))
    const proxy = await startProxy(join(dir, 'docker.sock'), overrides)
    try {
      return await run({ proxy, upstream })
    } finally {
      await proxy.close()
      await upstream.close()
    }
  }

  test('代理配置了同一挂载时放行，请求体原样转发', async () => {
    await withProxy({ knowledgeBind: KNOWLEDGE }, async ({ proxy, upstream }) => {
      const body = createBody(['hundred-artisans-home-7:/home/artisan', KNOWLEDGE])
      const res = await postCreate(proxy.url, 'hundred-artisans-u-alice', JSON.stringify(body))
      expect(res.status).toBe(201)
      expect(JSON.parse(upstream.calls.at(-1)?.body ?? 'null')).toEqual(body)
    })
  })

  test('代理未配置知识库挂载时，同一条挂载被 403 拒绝', async () => {
    await withProxy({}, async ({ proxy, upstream }) => {
      const before = upstream.calls.length
      const res = await postCreate(proxy.url, 'hundred-artisans-u-alice', JSON.stringify(createBody(['hundred-artisans-home-7:/home/artisan', KNOWLEDGE])))
      expect(res.status).toBe(403)
      expect(upstream.calls.length).toBe(before)
    })
  })

  test.each([
    ['别的宿主路径', ['hundred-artisans-home-7:/home/artisan', '/etc:/home/artisan/knowledge:ro']],
    ['可写挂载', ['hundred-artisans-home-7:/home/artisan', '/opt/hundred-artisans/knowledge:/home/artisan/knowledge:rw']],
    ['挂到别的位置', ['hundred-artisans-home-7:/home/artisan', '/opt/hundred-artisans/knowledge:/home/artisan:ro']],
  ])('配置了知识库时仍拒绝：%s', async (_label, binds) => {
    await withProxy({ knowledgeBind: KNOWLEDGE }, async ({ proxy, upstream }) => {
      const before = upstream.calls.length
      const res = await postCreate(proxy.url, 'hundred-artisans-u-alice', JSON.stringify(createBody(binds)))
      expect(res.status).toBe(403)
      expect(upstream.calls.length).toBe(before)
    })
  })
})

describe('租户网络 connect/disconnect 校验', () => {
  let dir: string
  let upstream: FakeUpstream
  let proxy: ProxyHandle

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tdp-'))
    upstream = await startUpstream(join(dir, 'docker.sock'))
    proxy = await startProxy(join(dir, 'docker.sock'))
  })

  afterAll(async () => {
    await proxy.close()
    await upstream.close()
    await rm(dir, { recursive: true, force: true })
  })

  async function postNetwork(path: string, body: unknown): Promise<Response> {
    return fetch(`${proxy.url}${path}`, {
      method: 'POST',
      headers: { 'x-docker-proxy-token': TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  test('只把网关容器接入租户网络，丢弃其它字段', async () => {
    const res = await postNetwork('/networks/hundred-artisans-u7/connect', {
      Container: GATEWAY_CONTAINER,
      EndpointConfig: { Aliases: ['gateway'] },
    })
    expect(res.status).toBe(201)
    expect(JSON.parse(upstream.calls.at(-1)?.body ?? 'null')).toEqual({ Container: GATEWAY_CONTAINER })
  })

  test.each([
    ['另一个租户容器', { Container: 'hundred-artisans-u-alice' }],
    ['代理容器', { Container: 'hundred-artisans-docker-proxy' }],
    ['缺少 Container', {}],
    ['Container 不是字符串', { Container: 1 }],
  ])('拒绝 %s，且不触达上游', async (_label, body) => {
    const before = upstream.calls.length
    const res = await postNetwork('/networks/hundred-artisans-u7/connect', body)
    expect(res.status).toBe(403)
    expect(upstream.calls.length).toBe(before)
  })

  test('拒绝非租户网络名', async () => {
    const before = upstream.calls.length
    const res = await postNetwork('/networks/hundred-artisans-gateway/connect', { Container: GATEWAY_CONTAINER })
    expect(res.status).toBe(403)
    expect(upstream.calls.length).toBe(before)
  })

  test('版本前缀不能绕过网络 connect 校验（外部容器）', async () => {
    const before = upstream.calls.length
    const res = await postNetwork('/v1.44/networks/hundred-artisans-u7/connect', {
      Container: 'hundred-artisans-u-alice',
    })
    expect(res.status).toBe(403)
    expect(upstream.calls.length).toBe(before)
  })

  test('版本前缀的合法 connect 按无前缀路径转发', async () => {
    const res = await postNetwork('/v1.44/networks/hundred-artisans-u7/connect', { Container: GATEWAY_CONTAINER })
    expect(res.status).toBe(201)
    expect(upstream.calls.at(-1)?.url).toBe('/networks/hundred-artisans-u7/connect')
  })
})

describe('网络与卷创建请求体校验', () => {
  let dir: string
  let upstream: FakeUpstream
  let proxy: ProxyHandle

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tdp-'))
    upstream = await startUpstream(join(dir, 'docker.sock'))
    proxy = await startProxy(join(dir, 'docker.sock'))
  })

  afterAll(async () => {
    await proxy.close()
    await upstream.close()
    await rm(dir, { recursive: true, force: true })
  })

  async function postJson(path: string, body: unknown, version = ''): Promise<Response> {
    return fetch(`${proxy.url}${version}${path}`, {
      method: 'POST',
      headers: { 'x-docker-proxy-token': TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  test('网络创建：合法 bridge 网络转发', async () => {
    const body = { Name: 'hundred-artisans-u7', Driver: 'bridge', Labels: { tenant: '7' } }
    const res = await postJson('/networks/create', body)
    expect(res.status).toBe(201)
    expect(upstream.calls.at(-1)?.url).toBe('/networks/create')
    expect(JSON.parse(upstream.calls.at(-1)?.body ?? 'null')).toEqual(body)
  })

  test('网络创建：版本前缀合法请求按无前缀路径转发', async () => {
    const res = await postJson('/networks/create', { Name: 'hundred-artisans-u8' }, '/v1.44')
    expect(res.status).toBe(201)
    expect(upstream.calls.at(-1)?.url).toBe('/networks/create')
  })

  test.each([
    ['macvlan + parent', { Name: 'hundred-artisans-u7', Driver: 'macvlan', Options: { parent: 'eth0' } }],
    ['ipvlan', { Name: 'hundred-artisans-u7', Driver: 'ipvlan' }],
    ['overlay', { Name: 'hundred-artisans-u7', Driver: 'overlay' }],
    ['IPAM 覆盖', { Name: 'hundred-artisans-u7', IPAM: { Config: [{ Subnet: '192.168.0.0/24' }] } }],
    ['Options', { Name: 'hundred-artisans-u7', Options: { 'com.docker.network.bridge.name': 'eth0' } }],
    ['网关网络名', { Name: 'hundred-artisans-gateway' }],
    ['非数字租户网络名', { Name: 'hundred-artisans-u-alice' }],
    ['未知字段', { Name: 'hundred-artisans-u7', CheckDuplicate: true }],
  ])('网络创建拒绝：%s', async (_label, body) => {
    const before = upstream.calls.length
    const res = await postJson('/networks/create', body)
    expect(res.status).toBe(403)
    expect(upstream.calls.length).toBe(before)
  })

  test('卷创建：合法 local 卷转发', async () => {
    const body = { Name: 'hundred-artisans-home-3', Driver: 'local', Labels: { tenant: '3' } }
    const res = await postJson('/volumes/create', body)
    expect(res.status).toBe(201)
    expect(upstream.calls.at(-1)?.url).toBe('/volumes/create')
    expect(JSON.parse(upstream.calls.at(-1)?.body ?? 'null')).toEqual(body)
  })

  test('卷创建：版本前缀合法请求按无前缀路径转发', async () => {
    const res = await postJson('/volumes/create', { Name: 'hundred-artisans-home-4' }, '/v1.44')
    expect(res.status).toBe(201)
    expect(upstream.calls.at(-1)?.url).toBe('/volumes/create')
  })

  test.each([
    [
      'bind 驱动把宿主路径带进卷',
      {
        Name: 'hundred-artisans-home-3',
        Driver: 'local',
        DriverOpts: { type: 'none', o: 'bind', device: '/etc' },
      },
    ],
    [
      'nfs 驱动',
      {
        Name: 'hundred-artisans-home-3',
        Driver: 'local',
        DriverOpts: { type: 'nfs', o: 'addr=10.0.0.1', device: ':/export' },
      },
    ],
    ['非 local 驱动', { Name: 'hundred-artisans-home-3', Driver: 'nfs' }],
    ['非租户卷名', { Name: 'other-volume' }],
    ['卷名带路径', { Name: '../hundred-artisans-home-3' }],
    ['未知字段', { Name: 'hundred-artisans-home-3', Mountpoint: '/tmp' }],
  ])('卷创建拒绝：%s', async (_label, body) => {
    const before = upstream.calls.length
    const res = await postJson('/volumes/create', body)
    expect(res.status).toBe(403)
    expect(upstream.calls.length).toBe(before)
  })
})

describe('上游空闲超时', () => {
  let dir: string
  let upstream: FakeUpstream
  let proxy: ProxyHandle

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tdp-'))
    upstream = await startHangingUpstream(join(dir, 'hang.sock'))
    proxy = await startProxy(join(dir, 'hang.sock'), { upstreamTimeoutMs: 300 })
  })

  afterAll(async () => {
    await proxy.close()
    await upstream.close()
    await rm(dir, { recursive: true, force: true })
  })

  test('上游挂起时在超时内返回 502', async () => {
    const started = Date.now()
    const res = await fetch(`${proxy.url}/_ping`, {
      headers: { 'x-docker-proxy-token': TOKEN },
    })
    expect(res.status).toBe(502)
    expect(Date.now() - started).toBeLessThan(5000)
  })
})
