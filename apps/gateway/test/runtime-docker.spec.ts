/**
 * Docker 运行时驱动的契约测试。
 *
 * 使用本地假 Docker API（普通 node:http 服务），**按受限代理的白名单应答**：
 * - 令牌头必须正确，否则 401；
 * - 只接受代理放行的「方法 + 路径」组合，其余 403；
 * - 写请求体逐字段校验，未知字段一律拒绝（与 apps/docker-proxy 的 fail-closed 契约一致）。
 * 驱动一旦发出代理会拒绝的请求，测试就会失败——这就是「fail closed 永不越界」的负向验证。
 *
 * 不起真实 Docker、不 `docker build`、不启动长驻进程。
 */

import { createHash } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { DockerApiError, TOKEN_HEADER, createDockerClient } from '../src/runtime/docker-client.js'
import {
  DEFAULT_GATEWAY_CONTAINER,
  CAPABILITIES_LABEL,
  CONTEXT_LABEL,
  KNOWLEDGE_LABEL,
  SKILLS_LABEL,
  TenantNetworkMissingError,
  TenantStartTimeoutError,
  buildContainerCreateBody,
  capabilitiesFingerprint,
  contextFingerprint,
  createDockerRuntime,
  createTenantRuntime,
  knowledgeFingerprint,
  parseTenantSeccomp,
  resolveGatewayContainerName,
  resolveKnowledgeBind,
  tenantContainerName,
  tenantNetworkName,
  tenantVolumeName,
} from '../src/runtime/docker-runtime.js'
import { buildTar } from '../src/secrets/tar.js'
import type { TenantSpec } from '../src/runtime/types.js'

const TOKEN = 'fake-docker-proxy-token-value'
const GATEWAY = DEFAULT_GATEWAY_CONTAINER
const IMAGE = 'hundred-artisans-runtime:0.2.2-rc.5'

interface RecordedCall {
  readonly method: string
  readonly path: string
  readonly headers: http.IncomingHttpHeaders
  /** 文本形式（测试断言用）；二进制请求体同时保留在 `rawBody`。 */
  readonly body: string
  readonly rawBody: Buffer
}

interface FakeFailure {
  readonly method: string
  /** 精确匹配（含查询串）。 */
  readonly path: string
  readonly status: number
  readonly message: string
}

interface FakeContainer {
  id: string
  name: string
  network: string
  status: 'created' | 'running' | 'exited'
  ip: string
  /** 容器进程启动时间；launchToken 只接受不早于它的日志行。 */
  startedAt: string
  /** 创建容器时所用镜像的 ID（`inspect.Image`），用于镜像新鲜度测试。 */
  imageId: string
  config: Record<string, unknown>
}

// ---- 代理契约（与 apps/docker-proxy/src/{allowlist,validation}.ts 对齐） ----

// 假 Docker API 刻意复制一份代理的校验规则（而不是 import docker-proxy）：
// 网关不应依赖代理包，漂移风险接受；真正的端到端契约由 Task 10/11 的集成验收兜底。
const ALLOWED_HOST_CONFIG_KEYS = [
  'Binds',
  'NetworkMode',
  'ReadonlyRootfs',
  'CapDrop',
  'SecurityOpt',
  'Tmpfs',
  'NanoCpus',
  'Memory',
  'MemorySwap',
  'PidsLimit',
] as const

const ALLOWED_CONTAINER_KEYS = [
  'Env',
  'Cmd',
  'Entrypoint',
  'WorkingDir',
  'User',
  'Tty',
  'OpenStdin',
  'Labels',
  'ExposedPorts',
  'Hostname',
  'AttachStdout',
  'AttachStderr',
] as const

const ALLOWED_ROUTES: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: 'GET', path: /^\/_ping$/ },
  { method: 'GET', path: /^\/version$/ },
  { method: 'GET', path: /^\/containers\/json$/ },
  { method: 'POST', path: /^\/containers\/create$/ },
  { method: 'GET', path: /^\/containers\/hundred-artisans-u-[A-Za-z0-9_.-]+\/json$/ },
  { method: 'POST', path: /^\/containers\/hundred-artisans-u-[A-Za-z0-9_.-]+\/(?:start|stop|kill)$/ },
  { method: 'GET', path: /^\/containers\/hundred-artisans-u-[A-Za-z0-9_.-]+\/logs$/ },
  { method: 'GET', path: /^\/containers\/hundred-artisans-u-[A-Za-z0-9_.-]+\/archive$/ },
  { method: 'PUT', path: /^\/containers\/hundred-artisans-u-[A-Za-z0-9_.-]+\/archive$/ },
  { method: 'DELETE', path: /^\/containers\/hundred-artisans-u-[A-Za-z0-9_.-]+$/ },
  { method: 'POST', path: /^\/networks\/create$/ },
  { method: 'GET', path: /^\/networks\/hundred-artisans-u[A-Za-z0-9_.-]*$/ },
  { method: 'POST', path: /^\/networks\/hundred-artisans-u[A-Za-z0-9_.-]*\/(?:connect|disconnect)$/ },
  { method: 'DELETE', path: /^\/networks\/hundred-artisans-u[A-Za-z0-9_.-]*$/ },
  { method: 'POST', path: /^\/volumes\/create$/ },
  { method: 'GET', path: /^\/volumes\/hundred-artisans-home-[0-9]+$/ },
  { method: 'DELETE', path: /^\/volumes\/hundred-artisans-home-[0-9]+$/ },
  { method: 'GET', path: /^\/images\/hundred-artisans-runtime:[A-Za-z0-9_.-]+\/json$/ },
]

function isAllowed(method: string, pathname: string): boolean {
  return ALLOWED_ROUTES.some((route) => route.method === method && route.path.test(pathname))
}

function onlyAllowedKeys(input: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(input).every((key) => allowed.includes(key))
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 返回 null 表示通过，否则是拒绝原因（写进 rejections 便于测试断言）。 */
function validateCreateBody(body: unknown, name: string | null): string | null {
  if (name === null || !/^hundred-artisans-u-[A-Za-z0-9_.-]+$/.test(name)) return 'container name'
  if (!isObject(body)) return 'body not object'
  if (!onlyAllowedKeys(body, ['Image', 'HostConfig', ...ALLOWED_CONTAINER_KEYS])) {
    const allowed: readonly string[] = ALLOWED_CONTAINER_KEYS
    const unknown = Object.keys(body).filter(
      (key) => key !== 'Image' && key !== 'HostConfig' && !allowed.includes(key),
    )
    return `unknown container key: ${unknown.join(',')}`
  }
  if (typeof body.Image !== 'string' || !/^hundred-artisans-runtime:[A-Za-z0-9_.-]+$/.test(body.Image)) return 'image'
  const hostConfig = body.HostConfig
  if (!isObject(hostConfig)) return 'hostconfig'
  if (!onlyAllowedKeys(hostConfig, ALLOWED_HOST_CONFIG_KEYS)) return 'hostconfig key'
  const binds = hostConfig.Binds
  if (!Array.isArray(binds) || binds.length < 1 || binds.length > 2) return 'binds'
  if (typeof binds[0] !== 'string' || !/^hundred-artisans-home-[0-9]+:\/home\/artisan$/.test(binds[0])) return 'bind target'
  if (
    binds.length === 2 &&
    (typeof binds[1] !== 'string' || !/^\/[A-Za-z0-9._/-]+:\/home\/artisan\/knowledge:ro$/.test(binds[1]))
  ) {
    return 'knowledge bind'
  }
  if (typeof hostConfig.NetworkMode !== 'string' || !/^hundred-artisans-u[0-9]+$/.test(hostConfig.NetworkMode)) {
    return 'network mode'
  }
  if (hostConfig.ReadonlyRootfs !== true) return 'readonly rootfs'
  if (!Array.isArray(hostConfig.CapDrop) || !hostConfig.CapDrop.includes('ALL')) return 'capdrop'
  if ('SecurityOpt' in hostConfig) {
    const securityOpt = hostConfig.SecurityOpt
    if (
      !Array.isArray(securityOpt) ||
      !securityOpt.every((entry) => entry === 'no-new-privileges' || entry === 'no-new-privileges:true')
    ) {
      return 'securityopt'
    }
  }
  if ('Tmpfs' in hostConfig) {
    const tmpfs = hostConfig.Tmpfs
    if (!isObject(tmpfs) || Object.keys(tmpfs).length !== 1 || typeof tmpfs['/tmp'] !== 'string') return 'tmpfs'
  }
  for (const key of ['NanoCpus', 'Memory', 'MemorySwap', 'PidsLimit'] as const) {
    if (key in hostConfig && !(typeof hostConfig[key] === 'number' && Number.isInteger(hostConfig[key]))) {
      return key
    }
  }
  if ('Env' in body) {
    const env = body.Env
    if (!Array.isArray(env) || !env.every((entry) => typeof entry === 'string' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(entry))) {
      return 'env'
    }
  }
  if ('Labels' in body) {
    const labels = body.Labels
    if (!isObject(labels) || !Object.values(labels).every((value) => typeof value === 'string')) return 'labels'
  }
  return null
}

function validateNetworkCreateBody(body: unknown): string | null {
  if (!isObject(body) || !onlyAllowedKeys(body, ['Name', 'Driver', 'Labels'])) return 'network keys'
  if (typeof body.Name !== 'string' || !/^hundred-artisans-u[0-9]+$/.test(body.Name)) return 'network name'
  if ('Driver' in body && body.Driver !== 'bridge') return 'network driver'
  return null
}

function validateVolumeCreateBody(body: unknown): string | null {
  if (!isObject(body) || !onlyAllowedKeys(body, ['Name', 'Driver', 'Labels'])) return 'volume keys'
  if (typeof body.Name !== 'string' || !/^hundred-artisans-home-[0-9]+$/.test(body.Name)) return 'volume name'
  if ('Driver' in body && body.Driver !== 'local') return 'volume driver'
  return null
}

function validateNetworkRequestBody(body: unknown, gatewayContainer: string): string | null {
  if (!isObject(body) || Object.keys(body).length !== 1 || body.Container !== gatewayContainer) {
    return 'connect body'
  }
  return null
}

function containerId(name: string): string {
  return createHash('sha256').update(name).digest('hex')
}

class FakeDocker {
  readonly calls: RecordedCall[] = []
  readonly responses: Array<{ method: string; path: string; status: number }> = []
  readonly rejections: string[] = []
  readonly failures: FakeFailure[] = []
  readonly containers = new Map<string, FakeContainer>()
  readonly networks = new Map<string, Map<string, { Name: string }>>()
  readonly volumes = new Set<string>()
  /** 容器日志接口返回的原始字节（非 TTY 帧复用格式）；按容器名索引。 */
  readonly logs = new Map<string, Buffer>()
  /** archive 接口的「文件系统」：`<container>:<path>` -> tar 字节。 */
  readonly archives = new Map<string, Buffer>()
  /** 镜像引用 → 镜像 ID 覆盖；未设置时按引用派生一个稳定 ID。 */
  readonly imageIds = new Map<string, string>()
  /** 代理侧 DOCKER_PROXY_GATEWAY_CONTAINER 的等价物；默认 hundred-artisans-gateway。 */
  gatewayContainer = GATEWAY
  /** 每个响应延迟（毫秒），用于让并发请求真正交错。 */
  responseDelayMs = 0
  private server: http.Server | null = null

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
      })
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks)
        this.handle(req, rawBody, res)
      })
    })
    await new Promise<void>((resolve, reject) => {
      this.server?.once('error', reject)
      this.server?.listen(0, '127.0.0.1', () => resolve())
    })
  }

  get url(): string {
    const address = this.server?.address() as AddressInfo | null
    if (address === null) throw new Error('fake docker not listening')
    return `http://127.0.0.1:${address.port}`
  }

  async close(): Promise<void> {
    const server = this.server
    if (server === null) return
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()))
    })
    this.server = null
  }

  /** 镜像引用对应的镜像 ID；未登记时按引用派生一个稳定值（模拟「同一 tag」）。 */
  imageIdFor(image: string): string {
    return this.imageIds.get(image) ?? `sha256:${createHash('sha256').update(image).digest('hex')}`
  }

  seedContainer(
    name: string,
    options: {
      status: FakeContainer['status']
      network: string
      ip?: string
      startedAt?: string
      /** 创建时所用的镜像 ID；默认为 IMAGE 当前的镜像 ID。 */
      imageId?: string
    },
  ): void {
    this.containers.set(name, {
      id: containerId(name),
      name,
      network: options.network,
      status: options.status,
      ip: options.ip ?? (options.status === 'running' ? '172.30.0.10' : ''),
      startedAt: options.startedAt ?? '2026-01-01T00:00:00.000Z',
      imageId: options.imageId ?? this.imageIdFor(IMAGE),
      // 该驱动创建的容器都带 skills 指纹；seed 的旧容器按「无 skills」建模。
      config: { Labels: { 'hundred-artisans.skills': '' } },
    })
  }

  seedNetwork(name: string, gatewayPresent: boolean): void {
    const containers = new Map<string, { Name: string }>()
    if (gatewayPresent) containers.set(containerId(GATEWAY), { Name: GATEWAY })
    this.networks.set(name, containers)
  }

  /** 生命周期写请求只允许无请求体。 */
  private handle(req: http.IncomingMessage, rawBody: Buffer, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://fake-docker.invalid')
    const method = req.method ?? ''
    const path = url.pathname
    const fullPath = path + url.search
    const body = rawBody.toString('utf8')
    this.calls.push({ method, path: fullPath, headers: req.headers, body, rawBody })

    const send = (status: number, payload?: unknown): void => {
      this.responses.push({ method, path: fullPath, status })
      const write = (): void => {
        if (payload === undefined) {
          res.writeHead(status)
          res.end()
          return
        }
        const text = JSON.stringify(payload)
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
        res.end(text)
      }
      if (this.responseDelayMs > 0) setTimeout(write, this.responseDelayMs)
      else write()
    }

    if (req.headers[TOKEN_HEADER] !== TOKEN) {
      send(401, { message: 'unauthorized' })
      return
    }

    const failure = this.failures.find((entry) => entry.method === method && entry.path === fullPath)
    if (failure !== undefined) {
      send(failure.status, { message: failure.message })
      return
    }

    if (!isAllowed(method, path)) {
      this.rejections.push(`${method} ${path}`)
      send(403, { message: 'forbidden' })
      return
    }

    // archive 请求体是 tar 字节流：必须在 JSON 解析之前处理。
    const archive = /^\/containers\/([^/]+)\/archive$/.exec(path)
    if ((method === 'GET' || method === 'PUT') && archive !== null) {
      const name = archive[1] ?? ''
      if (!this.containers.has(name)) {
        send(404, { message: 'No such container' })
        return
      }
      // 代理只接受字面斜杠：百分号编码的 `%2F` 会被拒绝。
      const rawQuery = (req.url ?? '').split('?')[1] ?? ''
      if (/%2f/i.test(rawQuery)) {
        this.rejections.push(`archive: encoded slash: ${fullPath}`)
        send(403, { message: 'forbidden' })
        return
      }
      const target = url.searchParams.get('path')
      if (
        target === null ||
        (target !== '/home/artisan' && !target.startsWith('/home/artisan/')) ||
        target.includes('..') ||
        target.includes('//')
      ) {
        this.rejections.push(`archive: path: ${fullPath}`)
        send(403, { message: 'forbidden' })
        return
      }
      if (method === 'GET') {
        const bytes = this.archives.get(`${name}:${target}`)
        if (bytes === undefined) {
          send(404, { message: 'no such file' })
          return
        }
        this.responses.push({ method, path: fullPath, status: 200 })
        res.writeHead(200, { 'content-type': 'application/x-tar', 'content-length': bytes.length })
        res.end(bytes)
        return
      }
      if (req.headers['content-type'] !== 'application/x-tar') {
        this.rejections.push(`archive: content-type: ${fullPath}`)
        send(403, { message: 'forbidden' })
        return
      }
      this.archives.set(`${name}:${target}`, rawBody)
      send(200)
      return
    }

    let parsedBody: unknown
    if (body !== '') {
      try {
        parsedBody = JSON.parse(body)
      } catch {
        this.rejections.push(`${method} ${path} invalid json`)
        send(403, { message: 'forbidden' })
        return
      }
    }

    if (method === 'POST' && path === '/containers/create') {
      const error = validateCreateBody(parsedBody, url.searchParams.get('name'))
      if (error !== null) {
        this.rejections.push(`create: ${error}`)
        send(403, { message: 'forbidden' })
        return
      }
      const name = url.searchParams.get('name') ?? ''
      if (this.containers.has(name)) {
        // Docker 的真实语义：同名容器已存在 → 409 Conflict。
        send(409, { message: `Conflict. The container name "/${name}" is already in use` })
        return
      }
      const config = parsedBody as Record<string, unknown>
      const hostConfig = config.HostConfig as Record<string, unknown>
      this.containers.set(name, {
        id: containerId(name),
        name,
        network: String(hostConfig.NetworkMode),
        status: 'created',
        ip: '',
        startedAt: new Date().toISOString(),
        imageId: this.imageIdFor(String(hostConfig.Image ?? config.Image)),
        config,
      })
      send(201, { Id: containerId(name), Warnings: [] })
      return
    }

    if (method === 'POST' && path === '/networks/create') {
      const error = validateNetworkCreateBody(parsedBody)
      if (error !== null) {
        this.rejections.push(`network create: ${error}`)
        send(403, { message: 'forbidden' })
        return
      }
      const name = (parsedBody as { Name: string }).Name
      if (this.networks.has(name)) {
        // Docker 的真实语义：同名网络已存在 → 409 Conflict。
        send(409, { message: `network with name ${name} already exists` })
        return
      }
      this.networks.set(name, new Map())
      send(201, { Id: containerId(`net:${name}`), Warning: '' })
      return
    }

    if (method === 'POST' && path === '/volumes/create') {
      const error = validateVolumeCreateBody(parsedBody)
      if (error !== null) {
        this.rejections.push(`volume create: ${error}`)
        send(403, { message: 'forbidden' })
        return
      }
      const name = (parsedBody as { Name: string }).Name
      if (this.volumes.has(name)) {
        // Docker 的真实语义：同名卷已存在 → 409 Conflict。
        send(409, { message: `volume with name ${name} already exists` })
        return
      }
      this.volumes.add(name)
      send(201, { Name: name, Driver: 'local' })
      return
    }

    const lifecycle = /^\/containers\/([^/]+)\/(start|stop|kill)$/.exec(path)
    if (method === 'POST' && lifecycle !== null) {
      if (body !== '') {
        this.rejections.push(`lifecycle body: ${path}`)
        send(403, { message: 'forbidden' })
        return
      }
      const name = lifecycle[1] ?? ''
      const action = lifecycle[2]
      const container = this.containers.get(name)
      if (container === undefined) {
        send(404, { message: 'No such container' })
        return
      }
      if (action === 'stop' && container.status !== 'running') {
        send(304)
        return
      }
      if (action === 'start' && container.status === 'running') {
        // Docker 的真实语义：已启动容器的 start → 304 Not Modified。
        send(304)
        return
      }
      container.status = action === 'stop' || action === 'kill' ? 'exited' : 'running'
      if (container.status === 'running' && container.ip === '') container.ip = '172.30.0.10'
      send(204)
      return
    }

    const inspect = /^\/containers\/([^/]+)\/json$/.exec(path)
    if (method === 'GET' && inspect !== null) {
      const container = this.containers.get(inspect[1] ?? '')
      if (container === undefined) {
        send(404, { message: 'No such container' })
        return
      }
      send(200, {
        Id: container.id,
        Image: container.imageId,
        Name: `/${container.name}`,
        Config: container.config,
        State: {
          Status: container.status,
          Running: container.status === 'running',
          StartedAt: container.startedAt,
        },
        NetworkSettings: {
          Networks: {
            [container.network]: {
              IPAddress: container.ip,
              NetworkID: containerId(`net:${container.network}`),
            },
          },
        },
      })
      return
    }

    const logs = /^\/containers\/([^/]+)\/logs$/.exec(path)
    if (method === 'GET' && logs !== null) {
      const container = this.containers.get(logs[1] ?? '')
      if (container === undefined) {
        send(404, { message: 'No such container' })
        return
      }
      const bytes = this.logs.get(container.name) ?? Buffer.alloc(0)
      this.responses.push({ method, path: fullPath, status: 200 })
      res.writeHead(200, {
        'content-type': 'application/vnd.docker.raw-stream',
        'content-length': bytes.length,
      })
      res.end(bytes)
      return
    }

    const removeContainer = /^\/containers\/([^/]+)$/.exec(path)
    if (method === 'DELETE' && removeContainer !== null) {
      const name = removeContainer[1] ?? ''
      if (!this.containers.has(name)) {
        send(404, { message: 'No such container' })
        return
      }
      this.containers.delete(name)
      send(204)
      return
    }

    const network = /^\/networks\/([^/]+)$/.exec(path)
    if (method === 'GET' && network !== null) {
      const members = this.networks.get(network[1] ?? '')
      if (members === undefined) {
        send(404, { message: 'network not found' })
        return
      }
      const containers: Record<string, { Name: string }> = {}
      for (const [id, entry] of members) containers[id] = entry
      send(200, { Name: network[1], Id: containerId(`net:${network[1]}`), Containers: containers })
      return
    }

    const connect = /^\/networks\/([^/]+)\/(connect|disconnect)$/.exec(path)
    if (method === 'POST' && connect !== null) {
      const error = validateNetworkRequestBody(parsedBody, this.gatewayContainer)
      if (error !== null) {
        this.rejections.push(`network connect: ${error}`)
        send(403, { message: 'forbidden' })
        return
      }
      const members = this.networks.get(connect[1] ?? '')
      if (members === undefined) {
        send(404, { message: 'network not found' })
        return
      }
      members.set(containerId(this.gatewayContainer), { Name: this.gatewayContainer })
      send(200)
      return
    }

    const volume = /^\/volumes\/([^/]+)$/.exec(path)
    if (method === 'GET' && volume !== null) {
      const name = volume[1] ?? ''
      if (!this.volumes.has(name)) {
        send(404, { message: 'no such volume' })
        return
      }
      send(200, { Name: name, Driver: 'local' })
      return
    }

    const imageInspect = /^\/images\/(hundred-artisans-runtime:[A-Za-z0-9_.-]+)\/json$/.exec(path)
    if (method === 'GET' && imageInspect !== null) {
      const image = imageInspect[1] ?? ''
      send(200, { Id: this.imageIdFor(image), RepoTags: [image] })
      return
    }

    this.rejections.push(`${method} ${path} unhandled`)
    send(403, { message: 'forbidden' })
  }
}

const fakeServers: FakeDocker[] = []

async function startFake(): Promise<FakeDocker> {
  const fake = new FakeDocker()
  await fake.start()
  fakeServers.push(fake)
  return fake
}

afterEach(async () => {
  while (fakeServers.length > 0) {
    await fakeServers.pop()?.close()
  }
})

function runtimeFor(fake: FakeDocker, overrides: Partial<Parameters<typeof createDockerRuntime>[0]> = {}) {
  return createDockerRuntime({
    client: createDockerClient({ baseUrl: fake.url, token: TOKEN }),
    probe: async () => 200,
    probeIntervalMs: 10,
    probeTimeoutMs: 500,
    ...overrides,
  })
}

function spec(overrides: Partial<TenantSpec> = {}): TenantSpec {
  return {
    userId: 7,
    username: 'bob',
    image: IMAGE,
    publicUrl: 'http://gateway.example/t/bob/',
    trustedHosts: ['gateway.example', '127.0.0.1:18100'],
    skills: [],
    ...overrides,
  }
}

function createCalls(fake: FakeDocker): RecordedCall[] {
  return fake.calls.filter((call) => call.method === 'POST' && call.path.startsWith('/containers/create'))
}

function callSequence(fake: FakeDocker): string[] {
  return fake.calls.map((call) => `${call.method} ${call.path}`)
}

describe('docker runtime names', () => {
  test('uses fixed tenant namespace for containers, networks and volumes', () => {
    expect(tenantContainerName('alice')).toBe('hundred-artisans-u-alice')
    expect(tenantNetworkName(7)).toBe('hundred-artisans-u7')
    expect(tenantVolumeName(7)).toBe('hundred-artisans-home-7')
  })
})

describe('ensure', () => {
  test('creates volume, network, container, attaches gateway, starts and waits for readiness', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)

    const handle = await runtime.ensure(spec())

    const sequence = callSequence(fake)
    expect(sequence).toEqual([
      'GET /containers/hundred-artisans-u-bob/json',
      'GET /volumes/hundred-artisans-home-7',
      'POST /volumes/create',
      'GET /networks/hundred-artisans-u7',
      'POST /networks/create',
      'GET /networks/hundred-artisans-u7',
      'POST /networks/hundred-artisans-u7/connect',
      'POST /containers/create?name=hundred-artisans-u-bob',
      'POST /containers/hundred-artisans-u-bob/start',
      'GET /containers/hundred-artisans-u-bob/json',
    ])

    const volumeCreate = fake.calls.find((call) => call.path === '/volumes/create')
    expect(JSON.parse(volumeCreate?.body ?? 'null')).toEqual({ Name: 'hundred-artisans-home-7', Driver: 'local' })
    const networkCreate = fake.calls.find((call) => call.path === '/networks/create')
    expect(JSON.parse(networkCreate?.body ?? 'null')).toEqual({ Name: 'hundred-artisans-u7', Driver: 'bridge' })
    const connect = fake.calls.find((call) => call.path === '/networks/hundred-artisans-u7/connect')
    expect(JSON.parse(connect?.body ?? 'null')).toEqual({ Container: GATEWAY })

    expect(fake.rejections).toEqual([])
    expect(handle).toEqual({
      containerId: containerId('hundred-artisans-u-bob'),
      containerName: 'hundred-artisans-u-bob',
      networkName: 'hundred-artisans-u7',
      ipAddress: '172.30.0.10',
      state: 'running',
      skills: '',
      capabilities: '',
      context: '',
      imageCurrent: true,
    })
  })

  test('create payload carries exactly the proxy allowlisted minimal-privilege fields', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)

    await runtime.ensure(spec())
    const [create] = createCalls(fake)
    expect(create).toBeDefined()
    const body = JSON.parse(create?.body ?? '{}') as Record<string, unknown>

    expect(Object.keys(body).sort()).toEqual(['Env', 'HostConfig', 'Image', 'Labels'])
    expect(body.Image).toBe(IMAGE)
    expect(body.Env).toEqual([
      'HOME=/home/artisan',
      'DSH_AGENTS_HOME=/home/artisan/.agents',
      'HA_PUBLIC_URL=http://gateway.example/t/bob/',
      'HA_TRUSTED_HOSTS=gateway.example,127.0.0.1:18100',
    ])

    const hostConfig = body.HostConfig as Record<string, unknown>
    expect(Object.keys(hostConfig).sort()).toEqual(
      [
        'Binds',
        'CapDrop',
        'Memory',
        'MemorySwap',
        'NanoCpus',
        'NetworkMode',
        'PidsLimit',
        'ReadonlyRootfs',
        'SecurityOpt',
        'Tmpfs',
      ].sort(),
    )
    expect(hostConfig.Binds).toEqual(['hundred-artisans-home-7:/home/artisan'])
    expect(hostConfig.NetworkMode).toBe('hundred-artisans-u7')
    expect(hostConfig.ReadonlyRootfs).toBe(true)
    expect(hostConfig.CapDrop).toEqual(['ALL'])
    expect(hostConfig.SecurityOpt).toEqual(['no-new-privileges:true'])
    expect(hostConfig.Tmpfs).toEqual({ '/tmp': 'rw,exec,nosuid,size=256m' })
    expect(hostConfig.NanoCpus).toBe(2_000_000_000)
    expect(hostConfig.Memory).toBe(2 * 1024 * 1024 * 1024)
    expect(hostConfig.PidsLimit).toBe(512)

    // 负向：代理会 403 的危险/未列字段一个都不出现。
    const serialized = JSON.stringify(body)
    for (const forbidden of ['RestartPolicy', 'Privileged', 'PortBindings', 'PidMode', 'UsernsMode', 'Devices', 'CapAdd', 'NetworkModeHost']) {
      expect(serialized).not.toContain(forbidden)
    }
    expect(fake.rejections).toEqual([])
  })

  test('does not connect the gateway when it is already on the tenant network', async () => {
    const fake = await startFake()
    fake.seedNetwork('hundred-artisans-u7', true)
    const runtime = runtimeFor(fake)

    await runtime.ensure(spec())

    expect(fake.calls.some((call) => call.path === '/networks/hundred-artisans-u7/connect')).toBe(false)
    expect(fake.calls.some((call) => call.path === '/networks/create')).toBe(false)
    expect(fake.rejections).toEqual([])
  })

  test('connects the configured gateway container name from dependency injection', async () => {
    const fake = await startFake()
    fake.seedNetwork('hundred-artisans-u7', false)
    fake.gatewayContainer = 'my-gateway'
    const runtime = runtimeFor(fake, { gatewayContainerName: 'my-gateway' })

    expect(GATEWAY).not.toBe('my-gateway')
    await runtime.ensure(spec())

    const connect = fake.calls.find((call) => call.path === '/networks/hundred-artisans-u7/connect')
    expect(JSON.parse(connect?.body ?? 'null')).toEqual({ Container: 'my-gateway' })
  })

  test('ensureAttached connects the gateway even when the tenant is already running', async () => {
    const fake = await startFake()
    // 网关容器被 compose 重建后的场景：租户仍 running，但网络里没有网关接入。
    fake.seedContainer('hundred-artisans-u-bob', {
      status: 'running',
      network: 'hundred-artisans-u1',
    })
    fake.seedNetwork('hundred-artisans-u1', false)
    const runtime = runtimeFor(fake)

    await runtime.ensureAttached({ userId: 1, username: 'bob' })

    const connect = fake.calls.find((call) => call.path === '/networks/hundred-artisans-u1/connect')
    expect(JSON.parse(connect?.body ?? 'null')).toEqual({ Container: GATEWAY })
  })

  test('ensureAttached caches attached networks per gateway process and force re-checks', async () => {
    const fake = await startFake()
    fake.seedNetwork('hundred-artisans-u1', false)
    const runtime = runtimeFor(fake)
    const networkPath = '/networks/hundred-artisans-u1'
    const connectPath = '/networks/hundred-artisans-u1/connect'

    await runtime.ensureAttached({ userId: 1, username: 'bob' })
    expect(fake.calls.filter((call) => call.path === connectPath)).toHaveLength(1)

    fake.calls.length = 0
    await runtime.ensureAttached({ userId: 1, username: 'bob' })
    expect(fake.calls.filter((call) => call.path === networkPath)).toHaveLength(0)

    // 模拟网关进程重启后接入再次丢失：force 必须重新检查并接入。
    fake.seedNetwork('hundred-artisans-u1', false)
    fake.calls.length = 0
    await runtime.ensureAttached({ userId: 1, username: 'bob' }, { force: true })
    expect(fake.calls.filter((call) => call.path === networkPath)).toHaveLength(1)
    expect(fake.calls.filter((call) => call.path === connectPath)).toHaveLength(1)
  })

  test('second ensure does not create or start again, and returns the running container', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)

    const first = await runtime.ensure(spec())
    const second = await runtime.ensure(spec())

    expect(createCalls(fake)).toHaveLength(1)
    expect(fake.calls.filter((call) => call.path === '/containers/hundred-artisans-u-bob/start')).toHaveLength(1)
    expect(second).toEqual(first)
    expect(fake.rejections).toEqual([])
  })

  test('two parallel ensures for the same cold user both resolve and create resources once', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)

    const [first, second] = await Promise.all([runtime.ensure(spec()), runtime.ensure(spec())])

    expect(second).toEqual(first)
    expect(createCalls(fake)).toHaveLength(1)
    expect(fake.calls.filter((call) => call.path === '/containers/hundred-artisans-u-bob/start')).toHaveLength(1)
    expect(fake.calls.filter((call) => call.path === '/networks/hundred-artisans-u7/connect')).toHaveLength(1)
    expect(fake.containers.size).toBe(1)
    expect(fake.networks.size).toBe(1)
    expect(fake.volumes.size).toBe(1)
    expect(fake.rejections).toEqual([])
  })

  test('treats daemon 409 duplicate-create and 304 already-started as success across driver instances', async () => {
    const fake = await startFake()
    // 让两个驱动实例的请求真正交错（独立单飞表 = 两个进程副本的竞态模型）。
    fake.responseDelayMs = 25
    const runtimeA = runtimeFor(fake)
    const runtimeB = runtimeFor(fake)

    const [a, b] = await Promise.all([runtimeA.ensure(spec()), runtimeB.ensure(spec())])

    expect(a.state).toBe('running')
    expect(b.state).toBe('running')
    expect(fake.containers.size).toBe(1)
    expect(fake.networks.size).toBe(1)
    expect(fake.volumes.size).toBe(1)
    // 幂等分支确实被走到：至少一个 409（重复 create）与一个 304（已启动 start）。
    expect(fake.responses.some((response) => response.status === 409)).toBe(true)
    expect(
      fake.responses.some(
        (response) => response.status === 304 && response.path.startsWith('/containers/'),
      ),
    ).toBe(true)
    expect(fake.rejections).toEqual([])
  })

  test('ensure after remove recreates the container but keeps the volume', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)

    await runtime.ensure(spec())
    await runtime.remove(7, 'bob')
    const handle = await runtime.ensure(spec())

    expect(handle.state).toBe('running')
    expect(fake.volumes.has('hundred-artisans-home-7')).toBe(true)
    expect(fake.calls.filter((call) => call.path === '/volumes/create')).toHaveLength(1)
    expect(createCalls(fake)).toHaveLength(2)
    expect(fake.rejections).toEqual([])
  })

  test('starts an existing stopped container without recreating it', async () => {
    const fake = await startFake()
    fake.seedContainer('hundred-artisans-u-bob', { status: 'exited', network: 'hundred-artisans-u7' })
    fake.seedNetwork('hundred-artisans-u7', true)
    const runtime = runtimeFor(fake)

    const handle = await runtime.ensure(spec())

    expect(createCalls(fake)).toHaveLength(0)
    expect(fake.calls.some((call) => call.path === '/containers/hundred-artisans-u-bob/start')).toBe(true)
    expect(handle.state).toBe('running')
    expect(handle.ipAddress).toBe('172.30.0.10')
  })

  test('throws tenant_network_missing (not a 30s timeout) when the running container is off the tenant network', async () => {
    const fake = await startFake()
    // 容器在跑，但只在 other-net 上；租户网络 u7 存在且已接入网关。
    fake.seedContainer('hundred-artisans-u-bob', {
      status: 'running',
      network: 'other-net',
      ip: '172.31.0.9',
    })
    fake.seedNetwork('hundred-artisans-u7', true)
    const runtime = runtimeFor(fake)

    const error = await runtime.ensure(spec()).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(TenantNetworkMissingError)
    expect((error as TenantNetworkMissingError).code).toBe('tenant_network_missing')
    expect((error as Error).message).toContain('hundred-artisans-u-bob')
    expect((error as Error).message).toContain('hundred-artisans-u7')
  })

  test('polls the tenant HTTP endpoint until it answers a non-5xx status', async () => {
    const fake = await startFake()
    const probed: string[] = []
    const statuses = [503, 502, 401]
    const runtime = runtimeFor(fake, {
      probe: async (url) => {
        probed.push(url)
        return statuses.shift() ?? 200
      },
    })

    const handle = await runtime.ensure(spec())

    expect(probed).toEqual([
      'http://172.30.0.10:3080/',
      'http://172.30.0.10:3080/',
      'http://172.30.0.10:3080/',
    ])
    expect(handle.state).toBe('running')
  })

  test('throws tenant_start_timeout when the tenant never becomes reachable', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake, {
      probe: async () => null,
      probeIntervalMs: 5,
      probeTimeoutMs: 40,
      tenantPort: 3080,
    })

    const error = await runtime.ensure(spec()).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(TenantStartTimeoutError)
    expect((error as TenantStartTimeoutError).code).toBe('tenant_start_timeout')
    expect(fake.containers.get('hundred-artisans-u-bob')?.status).toBe('running')
  })

  test('rejects invalid usernames and images before touching docker', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)

    await expect(runtime.ensure(spec({ username: 'a/b' }))).rejects.toThrow(/username/)
    await expect(runtime.ensure(spec({ username: '../escape' }))).rejects.toThrow(/username/)
    await expect(runtime.ensure(spec({ image: 'nginx:alpine' }))).rejects.toThrow(/image/)
    expect(fake.calls).toEqual([])
  })
})

describe('tenant seccomp', () => {
  test('default leaves Docker seccomp untouched', () => {
    const body = buildContainerCreateBody(spec(), 'hundred-artisans-u7', 'hundred-artisans-home-7')
    expect(body.HostConfig.SecurityOpt).toEqual(['no-new-privileges:true'])
  })

  test('unconfined is appended only when explicitly configured', () => {
    const body = buildContainerCreateBody(
      spec(),
      'hundred-artisans-u7',
      'hundred-artisans-home-7',
      undefined,
      'unconfined',
    )
    expect(body.HostConfig.SecurityOpt).toEqual([
      'no-new-privileges:true',
      'seccomp=unconfined',
    ])
  })

  test('parseTenantSeccomp accepts only default/unconfined', () => {
    expect(parseTenantSeccomp(undefined)).toBeUndefined()
    expect(parseTenantSeccomp('')).toBeUndefined()
    expect(parseTenantSeccomp('default')).toBeUndefined()
    expect(parseTenantSeccomp('unconfined')).toBe('unconfined')
    expect(() => parseTenantSeccomp('none')).toThrow(/TENANT_SECCOMP/)
    expect(() => parseTenantSeccomp('/etc/seccomp.json')).toThrow(/TENANT_SECCOMP/)
  })
})

describe('skills fingerprint', () => {
  const NAME = 'hundred-artisans-u-bob'

  test('create body carries a sorted HA_SKILLS env and label', () => {
    const body = buildContainerCreateBody(
      spec({ skills: ['beta', 'alpha'] }),
      'hundred-artisans-u7',
      'hundred-artisans-home-7',
    )
    expect(body.Env).toContain('HA_SKILLS=alpha,beta')
    expect(body.Labels['hundred-artisans.skills']).toBe('alpha,beta')
  })

  test('create body carries HA_ROLE_NAME for a known role', () => {
    const body = buildContainerCreateBody(
      spec({ roleName: '后端开发' }),
      'hundred-artisans-u7',
      'hundred-artisans-home-7',
    )
    expect(body.Env).toContain('HA_ROLE_NAME=后端开发')
    // 角色名不进重建指纹：标签仍只反映 skill 列表。
    expect(body.Labels['hundred-artisans.skills']).toBe('')
  })

  test('omits HA_ROLE_NAME when the role is unknown', () => {
    const body = buildContainerCreateBody(spec(), 'hundred-artisans-u7', 'hundred-artisans-home-7')
    expect(body.Env.some((entry) => entry.startsWith('HA_ROLE_NAME='))).toBe(false)
  })

  test('omits the env and writes an empty label when the role has no skills', () => {
    const body = buildContainerCreateBody(spec({ skills: [] }), 'hundred-artisans-u7', 'hundred-artisans-home-7')
    expect(body.Env.some((entry) => entry.startsWith('HA_SKILLS='))).toBe(false)
    expect(body.Labels['hundred-artisans.skills']).toBe('')
  })

  test('deduplicates skills before sorting so the fingerprint ignores duplicates', () => {
    const duplicated = buildContainerCreateBody(
      spec({ skills: ['beta', 'alpha', 'alpha'] }),
      'hundred-artisans-u7',
      'hundred-artisans-home-7',
    )
    const unique = buildContainerCreateBody(
      spec({ skills: ['alpha', 'beta'] }),
      'hundred-artisans-u7',
      'hundred-artisans-home-7',
    )
    expect(duplicated.Env).toContain('HA_SKILLS=alpha,beta')
    expect(duplicated.Env.some((entry) => entry.includes('alpha,alpha'))).toBe(false)
    expect(duplicated.Labels['hundred-artisans.skills']).toBe('alpha,beta')
    expect(duplicated.Labels).toEqual(unique.Labels)
    expect(duplicated.Env).toEqual(unique.Env)
  })

  test('recreates a container whose skills label differs, preserving the named volume', async () => {
    const fake = await startFake()
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    fake.containers.get(NAME)!.config = { Labels: { 'hundred-artisans.skills': 'stale' } }
    fake.volumes.add('hundred-artisans-home-7')
    fake.seedNetwork('hundred-artisans-u7', true)
    const runtime = runtimeFor(fake)

    await runtime.ensure(spec({ skills: ['beta', 'alpha'] }))

    const sequence = callSequence(fake)
    expect(sequence).toContain(`POST /containers/${NAME}/stop?t=10`)
    expect(sequence).toContain(`DELETE /containers/${NAME}?v=0`)
    expect(sequence.indexOf(`DELETE /containers/${NAME}?v=0`)).toBeLessThan(
      sequence.indexOf(`POST /containers/create?name=${NAME}`),
    )
    expect(createCalls(fake)).toHaveLength(1)
    expect(fake.calls.some((call) => call.method === 'DELETE' && call.path.startsWith('/volumes/'))).toBe(false)
    expect(fake.volumes.has('hundred-artisans-home-7')).toBe(true)
    expect(fake.containers.get(NAME)?.config).toMatchObject({
      Labels: { 'hundred-artisans.skills': 'alpha,beta' },
    })
    expect(fake.rejections).toEqual([])
  })

  test('does not recreate when the skills fingerprint is unchanged (order-insensitive)', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)

    await runtime.ensure(spec({ skills: ['beta', 'alpha'] }))
    await runtime.ensure(spec({ skills: ['alpha', 'beta'] }))

    expect(createCalls(fake)).toHaveLength(1)
    expect(fake.calls.filter((call) => call.method === 'DELETE')).toHaveLength(0)
    expect(fake.rejections).toEqual([])
  })
})

describe('role capabilities fingerprint', () => {
  const NAME = 'hundred-artisans-u-bob'
  const YAML = '- id: approval\n  config:\n    policy: "never"\n'

  test('create body injects HA_ROLE_PATCH_B64 (base64 yaml) and the capabilities label', () => {
    const body = buildContainerCreateBody(
      spec({ rolePatchYaml: YAML }),
      'hundred-artisans-u7',
      'hundred-artisans-home-7',
    )
    expect(body.Env).toContain(
      `HA_ROLE_PATCH_B64=${Buffer.from(YAML, 'utf8').toString('base64')}`,
    )
    expect(body.Labels[CAPABILITIES_LABEL]).toBe(capabilitiesFingerprint(YAML))
    expect(capabilitiesFingerprint(YAML)).toMatch(/^[0-9a-f]{16}$/)
  })

  test('omits the env and writes an empty label/fingerprint without a role patch', () => {
    const body = buildContainerCreateBody(spec(), 'hundred-artisans-u7', 'hundred-artisans-home-7')
    expect(body.Env.some((entry) => entry.startsWith('HA_ROLE_PATCH_B64='))).toBe(false)
    expect(body.Labels[CAPABILITIES_LABEL]).toBe('')
    expect(capabilitiesFingerprint(undefined)).toBe('')
    expect(capabilitiesFingerprint('')).toBe('')
  })

  test('recreates a container whose capabilities label differs, preserving the named volume', async () => {
    const fake = await startFake()
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    fake.containers.get(NAME)!.config = {
      Labels: { 'hundred-artisans.skills': '', [CAPABILITIES_LABEL]: 'stale' },
    }
    fake.volumes.add('hundred-artisans-home-7')
    fake.seedNetwork('hundred-artisans-u7', true)
    const runtime = runtimeFor(fake)

    await runtime.ensure(spec({ rolePatchYaml: YAML }))

    const sequence = callSequence(fake)
    expect(sequence).toContain(`DELETE /containers/${NAME}?v=0`)
    expect(createCalls(fake)).toHaveLength(1)
    expect(fake.volumes.has('hundred-artisans-home-7')).toBe(true)
    expect(fake.containers.get(NAME)?.config).toMatchObject({
      Labels: { [CAPABILITIES_LABEL]: capabilitiesFingerprint(YAML) },
    })
    expect(fake.rejections).toEqual([])
  })

  test('reuses the container when the capabilities fingerprint is unchanged', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)

    await runtime.ensure(spec({ rolePatchYaml: YAML }))
    await runtime.ensure(spec({ rolePatchYaml: YAML }))

    expect(createCalls(fake)).toHaveLength(1)
    expect(fake.calls.filter((call) => call.method === 'DELETE')).toHaveLength(0)
    expect(fake.rejections).toEqual([])
  })

  test('create body carries both fingerprint labels, the base64 patch env and the role name together', () => {
    const body = buildContainerCreateBody(
      spec({ skills: ['beta', 'alpha'], roleName: '后端开发', rolePatchYaml: YAML }),
      'hundred-artisans-u7',
      'hundred-artisans-home-7',
    )

    expect(body.Env).toContain('HA_SKILLS=alpha,beta')
    expect(body.Env).toContain(
      `HA_ROLE_PATCH_B64=${Buffer.from(YAML, 'utf8').toString('base64')}`,
    )
    expect(body.Env).toContain('HA_ROLE_NAME=后端开发')
    expect(body.Labels[SKILLS_LABEL]).toBe('alpha,beta')
    expect(body.Labels[CAPABILITIES_LABEL]).toBe(capabilitiesFingerprint(YAML))
  })

  test('recreates exactly once when both fingerprint labels are stale, preserving the named volume', async () => {
    const fake = await startFake()
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    fake.containers.get(NAME)!.config = {
      Labels: { [SKILLS_LABEL]: 'stale-skills', [CAPABILITIES_LABEL]: 'stale-capabilities' },
    }
    fake.volumes.add('hundred-artisans-home-7')
    fake.seedNetwork('hundred-artisans-u7', true)
    const runtime = runtimeFor(fake)

    const handle = await runtime.ensure(spec({ skills: ['beta', 'alpha'], rolePatchYaml: YAML }))

    expect(handle).toMatchObject({
      skills: 'alpha,beta',
      capabilities: capabilitiesFingerprint(YAML),
    })
    const sequence = callSequence(fake)
    expect(sequence.filter((entry) => entry === `POST /containers/${NAME}/stop?t=10`)).toHaveLength(1)
    expect(sequence.filter((entry) => entry === `DELETE /containers/${NAME}?v=0`)).toHaveLength(1)
    expect(createCalls(fake)).toHaveLength(1)
    expect(sequence.indexOf(`DELETE /containers/${NAME}?v=0`)).toBeLessThan(
      sequence.indexOf(`POST /containers/create?name=${NAME}`),
    )
    expect(fake.calls.some((call) => call.method === 'DELETE' && call.path.startsWith('/volumes/'))).toBe(false)
    expect(fake.volumes.has('hundred-artisans-home-7')).toBe(true)
    expect(fake.containers.get(NAME)?.config).toMatchObject({
      Labels: {
        [SKILLS_LABEL]: 'alpha,beta',
        [CAPABILITIES_LABEL]: capabilitiesFingerprint(YAML),
      },
    })
    expect(fake.rejections).toEqual([])
  })

  test('recreates when only the capabilities label is stale while the skills label matches', async () => {
    const fake = await startFake()
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    fake.containers.get(NAME)!.config = {
      Labels: { [SKILLS_LABEL]: 'alpha,beta', [CAPABILITIES_LABEL]: 'stale' },
    }
    fake.volumes.add('hundred-artisans-home-7')
    fake.seedNetwork('hundred-artisans-u7', true)
    const runtime = runtimeFor(fake)

    const handle = await runtime.ensure(spec({ skills: ['beta', 'alpha'], rolePatchYaml: YAML }))

    expect(handle).toMatchObject({
      skills: 'alpha,beta',
      capabilities: capabilitiesFingerprint(YAML),
    })
    expect(createCalls(fake)).toHaveLength(1)
    expect(fake.calls.filter((call) => call.method === 'DELETE')).toHaveLength(1)
    expect(fake.volumes.has('hundred-artisans-home-7')).toBe(true)
    expect(fake.containers.get(NAME)?.config).toMatchObject({
      Labels: {
        [SKILLS_LABEL]: 'alpha,beta',
        [CAPABILITIES_LABEL]: capabilitiesFingerprint(YAML),
      },
    })
    expect(fake.rejections).toEqual([])
  })

  test('recreates when only the skills label is stale while the capabilities label matches', async () => {
    const fake = await startFake()
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    fake.containers.get(NAME)!.config = {
      Labels: { [SKILLS_LABEL]: 'stale', [CAPABILITIES_LABEL]: capabilitiesFingerprint(YAML) },
    }
    fake.volumes.add('hundred-artisans-home-7')
    fake.seedNetwork('hundred-artisans-u7', true)
    const runtime = runtimeFor(fake)

    const handle = await runtime.ensure(spec({ skills: ['beta', 'alpha'], rolePatchYaml: YAML }))

    expect(handle).toMatchObject({
      skills: 'alpha,beta',
      capabilities: capabilitiesFingerprint(YAML),
    })
    expect(createCalls(fake)).toHaveLength(1)
    expect(fake.calls.filter((call) => call.method === 'DELETE')).toHaveLength(1)
    expect(fake.volumes.has('hundred-artisans-home-7')).toBe(true)
    expect(fake.containers.get(NAME)?.config).toMatchObject({
      Labels: {
        [SKILLS_LABEL]: 'alpha,beta',
        [CAPABILITIES_LABEL]: capabilitiesFingerprint(YAML),
      },
    })
    expect(fake.rejections).toEqual([])
  })

  test('recreates a pre-upgrade container that has no fingerprint labels at all', async () => {
    const fake = await startFake()
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    // 升级前创建的容器：两个指纹标签都不存在。
    fake.containers.get(NAME)!.config = {}
    fake.volumes.add('hundred-artisans-home-7')
    fake.seedNetwork('hundred-artisans-u7', true)
    const runtime = runtimeFor(fake)

    const handle = await runtime.ensure(spec({ skills: ['beta', 'alpha'], rolePatchYaml: YAML }))

    expect(handle).toMatchObject({
      skills: 'alpha,beta',
      capabilities: capabilitiesFingerprint(YAML),
    })
    expect(createCalls(fake)).toHaveLength(1)
    expect(fake.calls.filter((call) => call.method === 'DELETE')).toHaveLength(1)
    expect(fake.volumes.has('hundred-artisans-home-7')).toBe(true)
    expect(fake.rejections).toEqual([])
  })
})

describe('shared knowledge mount', () => {
  const NAME = 'hundred-artisans-u-bob'
  const BIND = '/opt/hundred-artisans/knowledge:/home/artisan/knowledge:ro'

  test('create body adds the read-only bind and a knowledge label when enabled', () => {
    const body = buildContainerCreateBody(spec(), 'hundred-artisans-u7', 'hundred-artisans-home-7', BIND)
    expect(body.HostConfig.Binds).toEqual(['hundred-artisans-home-7:/home/artisan', BIND])
    expect(body.Labels[KNOWLEDGE_LABEL]).toBe(knowledgeFingerprint(BIND))
    expect(knowledgeFingerprint(BIND)).toMatch(/^[0-9a-f]{16}$/)
  })

  test('omits the knowledge bind and writes an empty label when disabled', () => {
    const body = buildContainerCreateBody(spec(), 'hundred-artisans-u7', 'hundred-artisans-home-7')
    expect(body.HostConfig.Binds).toEqual(['hundred-artisans-home-7:/home/artisan'])
    expect(body.Labels[KNOWLEDGE_LABEL]).toBe('')
    expect(knowledgeFingerprint(undefined)).toBe('')
    expect(knowledgeFingerprint('')).toBe('')
  })

  test('resolveKnowledgeBind accepts a safe absolute dir and rejects unsafe input', () => {
    expect(resolveKnowledgeBind(undefined)).toBeUndefined()
    expect(resolveKnowledgeBind('')).toBeUndefined()
    expect(resolveKnowledgeBind('/opt/hundred-artisans/knowledge/')).toBe(BIND)
    expect(() => resolveKnowledgeBind('relative/path')).toThrow(/safe absolute/)
    expect(() => resolveKnowledgeBind('/opt/../etc')).toThrow(/safe absolute/)
    expect(() => resolveKnowledgeBind('/opt/a b')).toThrow(/safe absolute/)
  })

  test('recreates a container when the knowledge mount is newly enabled', async () => {
    const fake = await startFake()
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    fake.containers.get(NAME)!.config = { Labels: { 'hundred-artisans.skills': '', [KNOWLEDGE_LABEL]: '' } }
    fake.volumes.add('hundred-artisans-home-7')
    fake.seedNetwork('hundred-artisans-u7', true)
    const runtime = runtimeFor(fake, { knowledgeBind: BIND })

    await runtime.ensure(spec())

    expect(createCalls(fake)).toHaveLength(1)
    const created = JSON.parse(createCalls(fake)[0]!.body)
    expect(created.HostConfig.Binds).toEqual(['hundred-artisans-home-7:/home/artisan', BIND])
    expect(createCalls(fake)[0]!.body).toContain(KNOWLEDGE_LABEL)
    expect(fake.rejections).toEqual([])
  })

  test('reuses the container when the knowledge label already matches', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake, { knowledgeBind: BIND })

    await runtime.ensure(spec())
    await runtime.ensure(spec())

    expect(createCalls(fake)).toHaveLength(1)
    expect(fake.calls.filter((call) => call.method === 'DELETE')).toHaveLength(0)
    expect(fake.rejections).toEqual([])
  })

  test('createTenantRuntime reads HA_KNOWLEDGE_DIR from the environment', () => {
    const runtime = createTenantRuntime({
      DOCKER_PROXY_URL: 'http://127.0.0.1:23750',
      DOCKER_PROXY_TOKEN: TOKEN,
      HA_KNOWLEDGE_DIR: '/opt/hundred-artisans/knowledge',
    }) as unknown as { knowledgeBind?: string }
    expect(runtime.knowledgeBind).toBe(BIND)
  })
})

describe('image freshness', () => {
  const NAME = 'hundred-artisans-u-bob'

  function seedRunningWithNetwork(fake: FakeDocker): void {
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    fake.volumes.add('hundred-artisans-home-7')
    fake.seedNetwork('hundred-artisans-u7', true)
  }

  test('recreates the container when the image ID behind the same tag changed', async () => {
    const fake = await startFake()
    await runtimeFor(fake).ensure(spec())
    expect(createCalls(fake)).toHaveLength(1)
    const oldImageId = fake.containers.get(NAME)?.imageId

    // 同一 tag 被重新构建/导入：镜像 ID 变化，但 RUNTIME_IMAGE 不变。
    fake.imageIds.set(IMAGE, 'sha256:rebuilt')
    // 新驱动实例（缓存为空），模拟网关重启/缓存过期后重新比对。
    await runtimeFor(fake).ensure(spec())

    expect(createCalls(fake)).toHaveLength(2)
    expect(fake.containers.get(NAME)?.imageId).toBe('sha256:rebuilt')
    expect(fake.containers.get(NAME)?.imageId).not.toBe(oldImageId)
    expect(
      fake.calls.some(
        (call) => call.method === 'DELETE' && call.path === `/containers/${NAME}?v=0`,
      ),
    ).toBe(true)
    expect(fake.volumes.has('hundred-artisans-home-7')).toBe(true)
    expect(fake.rejections).toEqual([])
  })

  test('reuses the container when the image ID is unchanged', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)

    await runtime.ensure(spec())
    await runtime.ensure(spec())

    expect(createCalls(fake)).toHaveLength(1)
    expect(fake.calls.filter((call) => call.method === 'DELETE')).toHaveLength(0)
    expect(fake.rejections).toEqual([])
  })

  test('a failing image lookup neither recreates nor fails the request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const fake = await startFake()
      seedRunningWithNetwork(fake)
      fake.failures.push({
        method: 'GET',
        path: `/images/${IMAGE}/json`,
        status: 500,
        message: 'daemon exploded',
      })
      const runtime = runtimeFor(fake)

      await expect(runtime.ensure(spec())).resolves.toMatchObject({
        containerName: NAME,
        imageCurrent: true,
      })
      expect(createCalls(fake)).toHaveLength(0)

      const inspected = await runtime.inspect({ userId: 7, username: 'bob', image: IMAGE })
      expect(inspected?.imageCurrent).toBe(false)
      // 固定告警只打一次。
      expect(warn.mock.calls.filter((call) => String(call[0]).includes('镜像 ID'))).toHaveLength(1)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('archive transport', () => {
  const NAME = 'hundred-artisans-u-bob'
  const GITCONFIG = { path: '.gitconfig', content: '[user]\n\tname = Test\n', mode: 0o600 }

  test('putArchive sends the tar to the literal /home/artisan path as application/x-tar', async () => {
    const fake = await startFake()
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    const runtime = runtimeFor(fake)
    const tar = buildTar([GITCONFIG])

    await runtime.putArchive!(NAME, '/home/artisan', tar)

    const call = fake.calls.find((entry) => entry.path.includes('/archive'))
    expect(call).toMatchObject({
      method: 'PUT',
      path: `/containers/${NAME}/archive?path=/home/artisan`,
    })
    expect(call?.path).not.toContain('%2F')
    expect(call?.headers['content-type']).toBe('application/x-tar')
    expect(fake.archives.get(`${NAME}:/home/artisan`)).toEqual(tar)
    expect(fake.rejections).toEqual([])
  })

  test('getArchiveFile returns null when Docker answers 404', async () => {
    const fake = await startFake()
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    const runtime = runtimeFor(fake)

    await expect(runtime.getArchiveFile!(NAME, '/home/artisan/.gitconfig')).resolves.toBeNull()

    const call = fake.calls.find((entry) => entry.path.includes('/archive'))
    expect(call?.method).toBe('GET')
    expect(call?.path).toBe(`/containers/${NAME}/archive?path=/home/artisan/.gitconfig`)
    expect(call?.path).not.toContain('%2F')
    // GET 没有请求体，因此不带 content-type（避免误导上游解析空体）。
    expect(call?.headers['content-type']).toBeUndefined()
    expect(fake.rejections).toEqual([])
  })

  test('a large non-2xx archive response still surfaces DockerApiError with the real status', async () => {
    const fake = await startFake()
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    fake.failures.push({
      method: 'GET',
      path: `/containers/${NAME}/archive?path=/home/artisan/.gitconfig`,
      status: 500,
      // 超过成功路径的 1 MiB 上限：也必须是带真实 status 的 DockerApiError，而不是 generic Error。
      message: 'x'.repeat(1_200_000),
    })
    const runtime = runtimeFor(fake)

    await expect(runtime.getArchiveFile!(NAME, '/home/artisan/.gitconfig')).rejects.toMatchObject({
      name: 'DockerApiError',
      status: 500,
    })
  })

  test('getArchiveFile parses the single file out of a 200 tar response', async () => {
    const fake = await startFake()
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    fake.archives.set(`${NAME}:/home/artisan/.gitconfig`, buildTar([GITCONFIG]))
    const runtime = runtimeFor(fake)

    await expect(runtime.getArchiveFile!(NAME, '/home/artisan/.gitconfig')).resolves.toBe(
      '[user]\n\tname = Test\n',
    )
  })

  test('getArchiveFile returns null for an empty archive and propagates non-404 failures', async () => {
    const fake = await startFake()
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    fake.archives.set(`${NAME}:/home/artisan/.gitconfig`, buildTar([]))
    const runtime = runtimeFor(fake)

    await expect(runtime.getArchiveFile!(NAME, '/home/artisan/.gitconfig')).resolves.toBeNull()

    fake.failures.push({
      method: 'GET',
      path: `/containers/${NAME}/archive?path=/home/artisan/.ssh/config`,
      status: 500,
      message: 'daemon exploded',
    })
    await expect(runtime.getArchiveFile!(NAME, '/home/artisan/.ssh/config')).rejects.toMatchObject({
      status: 500,
    })
  })
})

describe('inspect / stop / remove', () => {
  test('inspect maps absent to null and reports created, stopped and running states with the network ip', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)

    await expect(runtime.inspect({ userId: 7, username: 'bob' })).resolves.toBeNull()

    fake.seedContainer('hundred-artisans-u-bob', { status: 'created', network: 'hundred-artisans-u7' })
    const created = await runtime.inspect({ userId: 7, username: 'bob' })
    expect(created).toMatchObject({ state: 'created', ipAddress: '', containerName: 'hundred-artisans-u-bob', networkName: 'hundred-artisans-u7' })

    fake.seedContainer('hundred-artisans-u-bob', { status: 'exited', network: 'hundred-artisans-u7' })
    expect(await runtime.inspect({ userId: 7, username: 'bob' })).toMatchObject({ state: 'stopped' })

    fake.seedContainer('hundred-artisans-u-bob', { status: 'running', network: 'hundred-artisans-u7', ip: '172.30.0.42' })
    // 不传 image 时不做镜像比对，imageCurrent 为 false。
    expect(await runtime.inspect({ userId: 7, username: 'bob' })).toMatchObject({
      imageCurrent: false,
    })
    const running = await runtime.inspect({ userId: 7, username: 'bob', image: IMAGE })
    expect(running).toEqual({
      containerId: containerId('hundred-artisans-u-bob'),
      containerName: 'hundred-artisans-u-bob',
      networkName: 'hundred-artisans-u7',
      ipAddress: '172.30.0.42',
      state: 'running',
      skills: '',
      capabilities: '',
      context: '',
      imageCurrent: true,
    })
  })

  test('inspect surfaces a running container without its tenant network as error', async () => {
    const fake = await startFake()
    fake.seedContainer('hundred-artisans-u-bob', {
      status: 'running',
      network: 'other-net',
      ip: '172.31.0.9',
    })
    const runtime = runtimeFor(fake)

    const handle = await runtime.inspect({ userId: 7, username: 'bob' })

    expect(handle).toMatchObject({
      containerName: 'hundred-artisans-u-bob',
      networkName: 'hundred-artisans-u7',
      state: 'error',
      ipAddress: '',
    })
  })

  test('stop sends a body-less stop with a 10 second grace period', async () => {
    const fake = await startFake()
    fake.seedContainer('hundred-artisans-u-bob', { status: 'running', network: 'hundred-artisans-u7' })
    const runtime = runtimeFor(fake)

    await runtime.stop(7, 'bob')

    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]).toMatchObject({ method: 'POST', path: '/containers/hundred-artisans-u-bob/stop?t=10', body: '' })
    expect(fake.containers.get('hundred-artisans-u-bob')?.status).toBe('exited')
  })

  test('stop of a missing container is a no-op', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)

    await expect(runtime.stop(7, 'bob')).resolves.toBeUndefined()
    expect(fake.calls.map((call) => call.path)).toEqual(['/containers/hundred-artisans-u-bob/stop?t=10'])
  })

  test('remove stops then deletes the container without the volume', async () => {
    const fake = await startFake()
    fake.seedContainer('hundred-artisans-u-bob', { status: 'running', network: 'hundred-artisans-u7' })
    fake.volumes.add('hundred-artisans-home-7')
    const runtime = runtimeFor(fake)

    await runtime.remove(7, 'bob')

    expect(callSequence(fake)).toEqual([
      'POST /containers/hundred-artisans-u-bob/stop?t=10',
      'DELETE /containers/hundred-artisans-u-bob?v=0',
    ])
    expect(fake.calls.some((call) => call.method === 'DELETE' && call.path.startsWith('/volumes/'))).toBe(false)
    expect(fake.containers.has('hundred-artisans-u-bob')).toBe(false)
    expect(fake.volumes.has('hundred-artisans-home-7')).toBe(true)
  })
})

describe('fail-closed contract', () => {
  test('every request path is proxy-allowlisted, version-free, and never uses a container hex id', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)

    await runtime.ensure(spec())
    await runtime.inspect({ userId: 7, username: 'bob' })
    await runtime.stop(7, 'bob')
    await runtime.remove(7, 'bob')

    const id = containerId('hundred-artisans-u-bob')
    expect(id).toMatch(/^[0-9a-f]{64}$/)
    for (const call of fake.calls) {
      const pathname = call.path.split('?')[0] ?? ''
      expect(pathname.startsWith('/v1.')).toBe(false)
      expect(call.path).not.toContain(id)
      expect(call.path).not.toMatch(/[0-9a-f]{32,}/)
      expect(isAllowed(call.method, pathname)).toBe(true)
    }
    expect(fake.rejections).toEqual([])
  })

  test('client never sends the token anywhere except the dedicated header', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)

    await runtime.ensure(spec())

    for (const call of fake.calls) {
      expect(call.headers[TOKEN_HEADER]).toBe(TOKEN)
      expect(call.path).not.toContain(TOKEN)
      expect(call.body).not.toContain(TOKEN)
      expect(call.headers.authorization).toBeUndefined()
      expect(call.headers.cookie).toBeUndefined()
    }
  })

  test('DockerApiError carries status and message but never the token', async () => {
    const fake = await startFake()
    fake.failures.push({
      method: 'GET',
      path: '/containers/hundred-artisans-u-bob/json',
      status: 500,
      message: `daemon exploded while reading ${TOKEN}`,
    })
    const client = createDockerClient({ baseUrl: fake.url, token: TOKEN })

    const error = await client.request('GET', '/containers/hundred-artisans-u-bob/json').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(DockerApiError)
    expect((error as DockerApiError).status).toBe(500)
    expect((error as DockerApiError).message).toContain('daemon exploded')
    expect((error as DockerApiError).message).not.toContain(TOKEN)
    expect(String(error)).not.toContain(TOKEN)
  })

  test('client rejects non-origin-form paths before any network call', async () => {
    const fake = await startFake()
    const client = createDockerClient({ baseUrl: fake.url, token: TOKEN })

    await expect(client.request('GET', '//evil.example/containers/json')).rejects.toThrow(/origin-form/)
    await expect(client.request('GET', 'http://evil.example/x')).rejects.toThrow(/origin-form/)
    expect(fake.calls).toEqual([])
  })

  test('createTenantRuntime fails closed when proxy env is missing', () => {
    expect(() => createTenantRuntime({})).toThrow(/DOCKER_PROXY_URL/)
    expect(() => createTenantRuntime({ DOCKER_PROXY_URL: 'http://127.0.0.1:23750' })).toThrow(
      /DOCKER_PROXY_TOKEN/,
    )
    expect(() =>
      createTenantRuntime({ DOCKER_PROXY_URL: 'ftp://127.0.0.1:23750', DOCKER_PROXY_TOKEN: TOKEN }),
    ).toThrow(/http\(s\)/)
    expect(() =>
      createTenantRuntime({
        DOCKER_PROXY_URL: 'http://user:pw@127.0.0.1:23750',
        DOCKER_PROXY_TOKEN: TOKEN,
      }),
    ).toThrow(/credentials/)
  })

  test('gateway container name reads GATEWAY_CONTAINER_NAME then DOCKER_PROXY_GATEWAY_CONTAINER', () => {
    expect(resolveGatewayContainerName({})).toBe(DEFAULT_GATEWAY_CONTAINER)
    expect(resolveGatewayContainerName({ DOCKER_PROXY_GATEWAY_CONTAINER: 'proxy-gw' })).toBe('proxy-gw')
    expect(
      resolveGatewayContainerName({
        GATEWAY_CONTAINER_NAME: 'gateway-env',
        DOCKER_PROXY_GATEWAY_CONTAINER: 'proxy-gw',
      }),
    ).toBe('gateway-env')
  })

  test('buildContainerCreateBody is deterministic and independent of the transport', () => {
    const body = buildContainerCreateBody(spec(), 'hundred-artisans-u7', 'hundred-artisans-home-7')
    expect(body.HostConfig.Binds).toEqual(['hundred-artisans-home-7:/home/artisan'])
    expect(body.HostConfig.NetworkMode).toBe('hundred-artisans-u7')
    expect(body.Image).toBe(IMAGE)
  })

  test('model patch env is passed only when the spec carries one', () => {
    const without = buildContainerCreateBody(spec(), 'hundred-artisans-u7', 'hundred-artisans-home-7')
    expect(without.Env.some((entry) => entry.startsWith('HA_MODEL_PATCH_B64='))).toBe(false)

    const withPatch = buildContainerCreateBody(
      spec({ modelPatchB64: 'aGVsbG86IHdvcmxkCg==' }),
      'hundred-artisans-u7',
      'hundred-artisans-home-7',
    )
    expect(withPatch.Env).toContain('HA_MODEL_PATCH_B64=aGVsbG86IHdvcmxkCg==')
    expect(withPatch.Env.some((entry) => entry.startsWith('HA_MODEL_API_KEY='))).toBe(false)

    const withKey = buildContainerCreateBody(
      spec({ modelApiKey: 'test-model-key' }),
      'hundred-artisans-u7',
      'hundred-artisans-home-7',
    )
    expect(withKey.Env).toContain('HA_MODEL_API_KEY=test-model-key')
  })

  test('team read-only DB password env is passed only when the spec carries one', () => {
    const without = buildContainerCreateBody(spec(), 'hundred-artisans-u7', 'hundred-artisans-home-7')
    expect(without.Env.some((entry) => entry.startsWith('DBQ_PASS='))).toBe(false)

    const withPass = buildContainerCreateBody(
      spec({ dbqPass: 'ro-db-pass' }),
      'hundred-artisans-u7',
      'hundred-artisans-home-7',
    )
    expect(withPass.Env).toContain('DBQ_PASS=ro-db-pass')
  })

  describe('launchToken', () => {
    const NAME = 'hundred-artisans-u-bob'
    const LOG_PATH = `/containers/${NAME}/logs?stdout=1&stderr=1&timestamps=1&tail=200`
    const STARTED = '2026-01-01T00:00:00.000Z'

    /** Docker 非 TTY 日志帧：`[stream][0,0,0][len:4 BE][payload]`。 */
    function frame(stream: 1 | 2, payload: string): Buffer {
      const body = Buffer.from(payload, 'utf8')
      const header = Buffer.alloc(8)
      header[0] = stream
      header.writeUInt32BE(body.length, 4)
      return Buffer.concat([header, body])
    }

    function logLine(timestamp: string, payload: string): string {
      return `${timestamp} ${payload}\n`
    }

    test('demultiplexes frames, concatenates a token split across frames and caches it', async () => {
      const fake = await startFake()
      fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7', startedAt: STARTED })
      const token = 'tok-Abc_123.~'
      fake.logs.set(
        NAME,
        Buffer.concat([
          frame(1, logLine('2026-01-01T00:00:01.000Z', 'boot: pid 1')),
          frame(1, '2026-01-01T00:00:02.000Z dsh web: http://172.30.0.10:3080/t/bob/?tok'),
          // 令牌横跨 stdout/stderr 两帧：只有拼接 payload 后才能匹配。
          frame(2, `en=${token}\n`),
          frame(1, logLine('2026-01-01T00:00:03.000Z', 'ready')),
        ]),
      )
      const runtime = runtimeFor(fake)

      expect(await runtime.launchToken(7, 'bob')).toBe(token)

      const logCalls = (): number => fake.calls.filter((call) => call.path === LOG_PATH).length
      expect(logCalls()).toBe(1)
      // 第二次走内存缓存，不再读日志。
      expect(await runtime.launchToken(7, 'bob')).toBe(token)
      expect(logCalls()).toBe(1)
    })

    test('returns the last printed token when the log contains several', async () => {
      const fake = await startFake()
      fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7', startedAt: STARTED })
      fake.logs.set(
        NAME,
        Buffer.concat([
          frame(1, logLine('2026-01-01T00:00:01.000Z', 'dsh web: http://172.30.0.10:3080/?token=old-token')),
          frame(1, logLine('2026-01-01T00:00:02.000Z', 'dsh web: http://172.30.0.10:3080/?token=new.token')),
        ]),
      )
      expect(await runtimeFor(fake).launchToken(7, 'bob')).toBe('new.token')
    })

    test('ignores a token printed before the current process started (retained old log)', async () => {
      const fake = await startFake()
      let nowMs = Date.parse('2026-06-01T00:00:02.000Z')
      fake.seedContainer(NAME, {
        status: 'running',
        network: 'hundred-artisans-u7',
        startedAt: '2026-06-01T00:00:00.000Z',
      })
      fake.logs.set(
        NAME,
        frame(1, logLine('2026-01-01T00:00:01.000Z', 'dsh web: http://172.30.0.10:3080/?token=stale')),
      )
      const runtime = runtimeFor(fake, { now: () => nowMs })
      expect(await runtime.launchToken(7, 'bob')).toBeNull()

      // 新进程随后打印的令牌才可接受；负缓存过期后再读。
      fake.logs.set(
        NAME,
        Buffer.concat([
          frame(1, logLine('2026-01-01T00:00:01.000Z', 'dsh web: http://172.30.0.10:3080/?token=stale')),
          frame(1, logLine('2026-06-01T00:00:05.000Z', 'dsh web: http://172.30.0.10:3080/?token=fresh')),
        ]),
      )
      nowMs += 2_001
      expect(await runtime.launchToken(7, 'bob')).toBe('fresh')
    })

    test('drops truncated trailing frames instead of treating them as text', async () => {
      const fake = await startFake()
      fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7', startedAt: STARTED })
      const truncatedHeader = Buffer.alloc(8)
      truncatedHeader[0] = 1
      truncatedHeader.writeUInt32BE(100, 4)
      fake.logs.set(
        NAME,
        Buffer.concat([
          frame(1, logLine('2026-01-01T00:00:01.000Z', 'dsh web: http://172.30.0.10:3080/?token=good')),
          truncatedHeader,
          Buffer.from('only-ten-b', 'utf8'),
        ]),
      )
      expect(await runtimeFor(fake).launchToken(7, 'bob')).toBe('good')
    })

    test('negative-caches a missing token for a short TTL', async () => {
      const fake = await startFake()
      let nowMs = Date.parse('2026-01-01T00:00:02.000Z')
      fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7', startedAt: STARTED })
      fake.logs.set(NAME, frame(1, logLine('2026-01-01T00:00:01.000Z', 'still starting')))
      const runtime = runtimeFor(fake, { now: () => nowMs })
      const logCalls = (): number => fake.calls.filter((call) => call.path === LOG_PATH).length

      expect(await runtime.launchToken(7, 'bob')).toBeNull()
      expect(logCalls()).toBe(1)
      expect(await runtime.launchToken(7, 'bob')).toBeNull()
      expect(logCalls()).toBe(1)

      nowMs += 2_001
      expect(await runtime.launchToken(7, 'bob')).toBeNull()
      expect(logCalls()).toBe(2)
    })

    test('aborts an oversized log response instead of buffering it', async () => {
      const fake = await startFake()
      fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7', startedAt: STARTED })
      // content-length 超过 requestRaw 的 256 KiB 上限：应拒绝而非读入内存。
      fake.logs.set(NAME, Buffer.alloc(300 * 1024))
      expect(await runtimeFor(fake).launchToken(7, 'bob')).toBeNull()
    })

    test('returns null when the container is absent, stopped or has no token line', async () => {
      const fake = await startFake()
      const runtime = runtimeFor(fake)
      expect(await runtime.launchToken(7, 'bob')).toBeNull()

      fake.seedContainer(NAME, { status: 'exited', network: 'hundred-artisans-u7' })
      expect(await runtime.launchToken(7, 'bob')).toBeNull()

      fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
      fake.logs.set(NAME, frame(1, logLine('2026-01-01T00:00:01.000Z', 'still starting')))
      expect(await runtime.launchToken(7, 'bob')).toBeNull()
    })

    test('a restarted container drops the cached token (new process, new token)', async () => {
      const fake = await startFake()
      fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7', startedAt: STARTED })
      fake.logs.set(NAME, frame(1, logLine('2026-01-01T00:00:01.000Z', 'dsh web: http://172.30.0.10:3080/?token=first')))
      const runtime = runtimeFor(fake)
      expect(await runtime.launchToken(7, 'bob')).toBe('first')

      await runtime.stop(7, 'bob')
      fake.containers.get(NAME)!.status = 'running'
      fake.logs.set(NAME, frame(1, logLine('2026-01-01T00:00:04.000Z', 'dsh web: http://172.30.0.10:3080/?token=second')))
      expect(await runtime.launchToken(7, 'bob')).toBe('second')
    })

    test('an out-of-band restart (same container id, new StartedAt) re-reads the token', async () => {
      const fake = await startFake()
      fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7', startedAt: STARTED })
      fake.logs.set(NAME, frame(1, logLine('2026-01-01T00:00:01.000Z', 'dsh web: http://172.30.0.10:3080/?token=first')))
      const runtime = runtimeFor(fake)
      const logCalls = (): number => fake.calls.filter((call) => call.path === LOG_PATH).length

      expect(await runtime.launchToken(7, 'bob')).toBe('first')
      expect(logCalls()).toBe(1)

      // `docker restart` 不经过驱动：容器 id 不变，只有 StartedAt 与日志变化。
      const container = fake.containers.get(NAME)!
      container.status = 'running'
      container.startedAt = '2026-01-01T00:00:03.000Z'
      fake.logs.set(
        NAME,
        Buffer.concat([
          frame(1, logLine('2026-01-01T00:00:01.000Z', 'dsh web: http://172.30.0.10:3080/?token=first')),
          frame(1, logLine('2026-01-01T00:00:04.000Z', 'dsh web: http://172.30.0.10:3080/?token=second')),
        ]),
      )

      expect(await runtime.launchToken(7, 'bob')).toBe('second')
      expect(logCalls()).toBe(2)
    })

    test('refresh bypasses the cache and re-reads the log (token rotated in-process)', async () => {
      const fake = await startFake()
      fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7', startedAt: STARTED })
      const runtime = runtimeFor(fake)
      const logCalls = (): number => fake.calls.filter((call) => call.path === LOG_PATH).length
      fake.logs.set(NAME, frame(1, logLine('2026-01-01T00:00:01.000Z', 'dsh web: http://172.30.0.10:3080/?token=first')))

      expect(await runtime.launchToken(7, 'bob')).toBe('first')
      expect(logCalls()).toBe(1)

      // 同一进程、同一 StartedAt，日志里出现新令牌：普通读取仍命中缓存。
      fake.logs.set(
        NAME,
        Buffer.concat([
          frame(1, logLine('2026-01-01T00:00:01.000Z', 'dsh web: http://172.30.0.10:3080/?token=first')),
          frame(1, logLine('2026-01-01T00:00:02.000Z', 'dsh web: http://172.30.0.10:3080/?token=second')),
        ]),
      )
      expect(await runtime.launchToken(7, 'bob')).toBe('first')
      expect(logCalls()).toBe(1)

      // refresh 强制丢弃缓存重读。
      expect(await runtime.launchToken(7, 'bob', { refresh: true })).toBe('second')
      expect(logCalls()).toBe(2)
    })
  })
})

describe('context injection', () => {
  const NAME = 'hundred-artisans-u-bob'
  const CONTEXT = {
    markdown: '# 百工 生效上下文\n\n## 系统\n\n### 工作区布局\n\n~/workspace/enterprise\n',
    fingerprint: 'a'.repeat(64),
  }

  test('create body injects HA_CONTEXT_B64 and the context label', () => {
    const body = buildContainerCreateBody(
      spec({ context: CONTEXT }),
      'hundred-artisans-u7',
      'hundred-artisans-home-7',
    )
    expect(body.Env).toContain(
      `HA_CONTEXT_B64=${Buffer.from(CONTEXT.markdown, 'utf8').toString('base64')}`,
    )
    expect(body.Labels[CONTEXT_LABEL]).toBe(CONTEXT.fingerprint)
  })

  test('omits the env and writes an empty label/fingerprint without context', () => {
    const body = buildContainerCreateBody(spec(), 'hundred-artisans-u7', 'hundred-artisans-home-7')
    expect(body.Env.some((entry) => entry.startsWith('HA_CONTEXT_B64='))).toBe(false)
    expect(body.Labels[CONTEXT_LABEL]).toBe('')
    expect(contextFingerprint(undefined)).toBe('')
    expect(contextFingerprint(CONTEXT)).toBe(CONTEXT.fingerprint)
  })

  test('recreates a container whose context label differs, preserving the named volume', async () => {
    const fake = await startFake()
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    fake.containers.get(NAME)!.config = {
      Labels: {
        [SKILLS_LABEL]: '',
        [CAPABILITIES_LABEL]: '',
        [KNOWLEDGE_LABEL]: '',
        [CONTEXT_LABEL]: 'stale-context',
      },
    }
    fake.volumes.add('hundred-artisans-home-7')
    fake.seedNetwork('hundred-artisans-u7', true)
    const runtime = runtimeFor(fake)

    const handle = await runtime.ensure(spec({ context: CONTEXT }))

    expect(handle.context).toBe(CONTEXT.fingerprint)
    expect(callSequence(fake)).toContain(`DELETE /containers/${NAME}?v=0`)
    expect(createCalls(fake)).toHaveLength(1)
    expect(fake.volumes.has('hundred-artisans-home-7')).toBe(true)
    expect(fake.containers.get(NAME)?.config).toMatchObject({
      Labels: { [CONTEXT_LABEL]: CONTEXT.fingerprint },
    })
    expect(fake.rejections).toEqual([])
  })

  test('reuses the container when the context fingerprint is unchanged', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)

    await runtime.ensure(spec({ context: CONTEXT }))
    await runtime.ensure(spec({ context: CONTEXT }))

    expect(createCalls(fake)).toHaveLength(1)
    expect(fake.calls.filter((call) => call.method === 'DELETE')).toHaveLength(0)
    expect(fake.rejections).toEqual([])
  })

  test('a stale context label does not recreate containers when both sides are empty', async () => {
    const fake = await startFake()
    fake.seedContainer(NAME, { status: 'running', network: 'hundred-artisans-u7' })
    fake.containers.get(NAME)!.config = {
      // 老容器没有 context 标签（undefined 按空指纹处理）。
      Labels: { [SKILLS_LABEL]: '', [CAPABILITIES_LABEL]: '', [KNOWLEDGE_LABEL]: '' },
    }
    fake.volumes.add('hundred-artisans-home-7')
    fake.seedNetwork('hundred-artisans-u7', true)
    const runtime = runtimeFor(fake)

    await runtime.ensure(spec())

    expect(createCalls(fake)).toHaveLength(0)
    expect(fake.calls.filter((call) => call.method === 'DELETE')).toHaveLength(0)
  })

  test('inspect exposes the context label', async () => {
    const fake = await startFake()
    const runtime = runtimeFor(fake)
    await runtime.ensure(spec({ context: CONTEXT }))
    const inspected = await runtime.inspect({ userId: 7, username: 'bob' })
    expect(inspected?.context).toBe(CONTEXT.fingerprint)
  })
})
