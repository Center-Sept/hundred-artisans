/**
 * 租户 WebSocket 反代（`server.on('upgrade')`）的端到端契约测试。
 *
 * 真实 Fastify 实例 + 真实 `ws` 假上游 + 真实 http server upgrade 监听器：
 * 断言 Fastify 钩子不覆盖的升级路径同样完成会话鉴权、改密限制、租户 ensure、
 * 凭据剥离、前缀剥离、Host/Origin 保留与活跃连接计数。
 */

import http from 'node:http'
import { Socket, type AddressInfo } from 'node:net'
import type { IncomingMessage } from 'node:http'
import type { Database } from 'better-sqlite3'
import { WebSocket, WebSocketServer } from 'ws'
import { afterEach, expect, test } from 'vitest'
import { AuditLog } from '../src/audit.js'
import { openDb, migrate } from '../src/db.js'
import { SessionStore } from '../src/auth/sessions.js'
import { buildApp } from '../src/http/app.js'
import {
  activeSocketCount,
  createTenantUpgradeHandler,
  dshCookieName,
  resetDshSessionCache,
  type TenantUpgradeHandler,
} from '../src/http/routes.tenant-proxy.js'
import { TenantService } from '../src/runtime/tenant-service.js'
import type { TenantHandle, TenantRuntime, TenantSpec } from '../src/runtime/types.js'

const IMAGE = 'hundred-artisans-runtime:0.2.2-rc.5'

class FakeRuntime implements TenantRuntime {
  handle: TenantHandle = {
    containerId: 'cid-alice',
    containerName: 'hundred-artisans-u-alice',
    networkName: 'hundred-artisans-u1',
    ipAddress: '127.0.0.1',
    state: 'running',
    skills: '',
    capabilities: '',
    context: '',
    imageCurrent: true,
  }
  ensureCalls = 0
  ensureError: unknown = null
  launchTokenCalls = 0

  async ensure(_spec: TenantSpec): Promise<TenantHandle> {
    this.ensureCalls += 1
    if (this.ensureError !== null) throw this.ensureError
    return { ...this.handle }
  }

  async inspect(): Promise<TenantHandle | null> {
    return { ...this.handle }
  }

  async stop(): Promise<void> {}

  async remove(): Promise<void> {}

  async ensureAttached(): Promise<void> {}

  async putArchive(): Promise<void> {}

  async getArchiveFile(): Promise<string | null> {
    return null
  }

  async launchToken(): Promise<string | null> {
    this.launchTokenCalls += 1
    return 'ws-launch-token'
  }
}

interface ReceivedUpgrade {
  url: string
  headers: http.IncomingHttpHeaders
}

interface Upstream {
  port: number
  wss: WebSocketServer
  connections: ReceivedUpgrade[]
  /** 关掉上游监听：后续连接得到 ECONNREFUSED（模拟上游拒绝）。 */
  shutdown: () => Promise<void>
  close: () => Promise<void>
}

async function startUpstream(): Promise<Upstream> {
  const connections: ReceivedUpgrade[] = []
  const server = http.createServer((req, res) => {
    // 网关侧的启动令牌交换（HTTP，不是 Upgrade）：真实 dsh 返回 303 + dsh 会话 Cookie。
    if ((req.url ?? '').startsWith('/?token=')) {
      res.writeHead(303, {
        'set-cookie': 'dsh-auth-ws=ws-session; Path=/; HttpOnly; SameSite=Strict',
      })
      res.end()
      return
    }
    res.writeHead(400)
    res.end()
  })
  const wss = new WebSocketServer({ server })
  wss.on('connection', (ws, request) => {
    connections.push({ url: request.url ?? '', headers: request.headers })
    ws.on('message', (data) => ws.send(data.toString()))
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as AddressInfo).port

  let closed = false
  const shutdown = async (): Promise<void> => {
    if (closed) return
    closed = true
    for (const client of wss.clients) client.terminate()
    await new Promise<void>((resolve) => wss.close(() => resolve()))
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  return { port, wss, connections, shutdown, close: shutdown }
}

interface Setup {
  base: string
  port: number
  authority: string
  db: Database
  sessions: SessionStore
  runtime: FakeRuntime
  upstream: Upstream
  handleUpgrade: TenantUpgradeHandler
  cookieFor: (userId: number) => string
  closeApp: () => Promise<void>
}

interface Cleanup {
  clients: WebSocket[]
  setup: Setup | null
  extras: Array<() => Promise<void>>
}

const cleanup: Cleanup = { clients: [], setup: null, extras: [] }

afterEach(async () => {
  for (const client of cleanup.clients) client.terminate()
  cleanup.clients = []
  const setup = cleanup.setup
  cleanup.setup = null
  if (setup !== null) {
    // 每个用例收尾都必须把计数归零，避免泄漏到 Task 8 或下一个用例。
    for (const userId of [1, 2, 3, 4]) {
      await expect.poll(() => activeSocketCount(userId), { timeout: 2_000 }).toBe(0)
    }
    await setup.closeApp()
    await setup.upstream.close()
    setup.db.close()
  }
  while (cleanup.extras.length > 0) {
    await cleanup.extras.pop()?.()
  }
})

/** 接受 TCP 升级但永不回应的上游：用于握手超时/客户端中止的回收用例。 */
interface SilentUpstream {
  port: number
  state: { connections: number; sockets: Set<Socket> }
  close: () => Promise<void>
}

async function startSilentUpstream(): Promise<SilentUpstream> {
  const state = { connections: 0, sockets: new Set<Socket>() }
  const server = http.createServer()
  // 故意不写响应也不销毁：连接会一直半开，直到网关侧超时或中止。
  server.on('upgrade', (_request, socket) => {
    const netSocket = socket as Socket
    state.connections += 1
    state.sockets.add(netSocket)
    const forget = (): void => {
      state.sockets.delete(netSocket)
    }
    netSocket.on('close', forget)
    // 网关侧销毁后这里收到 FIN；默认 allowHalfOpen 下 Node 也会自行 close，
    // 显式 destroy 让假上游不留下半开连接（server.close 会等所有连接结束）。
    netSocket.on('end', () => {
      forget()
      netSocket.destroy()
    })
    netSocket.on('error', forget)
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as AddressInfo).port

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    for (const socket of state.sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  cleanup.extras.push(close)

  return { port, state, close }
}

function insertFixtures(db: Database): void {
  db.prepare("insert into roles(id,parent_id,name,kind) values (1,null,'admin','admin')").run()
  db.prepare("insert into roles(id,parent_id,name,kind) values (2,null,'开发','category')").run()
  db.prepare(
    "insert into users(id,username,display_name,role_id,password_hash,created_at,must_change_password) values " +
      "(1,'alice','Alice',2,'x','2026-01-01',0)," +
      "(2,'bob','Bob',2,'x','2026-01-01',0)," +
      "(3,'root','Root',1,'x','2026-01-01',0)," +
      "(4,'eve','Eve',2,'x','2026-01-01',1)",
  ).run()
}

interface SetupOptions {
  /** 覆盖 ensure 后的连接目标端口（例如指向「只收不回」的上游）。 */
  tenantPort?: number
  wsHandshakeTimeoutMs?: number
}

async function setup(options: SetupOptions = {}): Promise<Setup> {
  // 会话缓存是进程级的；每个用例独立容器身份（都是 cid-alice/用户 1），必须清空隔离。
  resetDshSessionCache()
  const upstream = await startUpstream()
  const tenantPort = options.tenantPort ?? upstream.port
  const db = openDb(':memory:')
  migrate(db)
  insertFixtures(db)

  const sessions = new SessionStore(db)
  const audit = new AuditLog(db)
  const runtime = new FakeRuntime()
  const tenants = new TenantService({
    db,
    runtime,
    audit,
    now: () => new Date(),
    image: IMAGE,
    publicUrlBase: 'https://dsh.example',
    trustedHosts: ['dsh.example'],
  })

  const app = buildApp({ db, sessions, audit, tenants, tenantPort })
  const handleUpgrade = createTenantUpgradeHandler({
    tenants,
    sessions,
    db,
    tenantPort,
    ...(options.wsHandshakeTimeoutMs === undefined
      ? {}
      : { wsHandshakeTimeoutMs: options.wsHandshakeTimeoutMs }),
  })
  const listener = (request: IncomingMessage, socket: Socket, head: Buffer): void => {
    void handleUpgrade(request, socket, head)
  }
  app.server.on('upgrade', listener)

  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address() as AddressInfo
  const port = address.port

  const result: Setup = {
    base: `http://127.0.0.1:${port}`,
    port,
    authority: `127.0.0.1:${port}`,
    db,
    sessions,
    runtime,
    upstream,
    handleUpgrade,
    cookieFor: (userId: number) => `ha_session=${sessions.create(userId)}`,
    closeApp: async () => {
      // 升级 socket 不受普通请求生命周期管理：测试收尾强制断开残留连接，避免 close 挂住。
      app.server.closeAllConnections()
      await app.close()
    },
  }
  cleanup.setup = result
  return result
}

/** 测试里独立计算 dsh Cookie 名：`dsh-auth-<base64url(sha256(authority))>`。 */
function dshCookie(authority: string): string {
  return `${dshCookieName(authority)}=v1.payload.signature`
}

/** 发起一次真实 upgrade 握手，返回握手结果状态码（101 也算成功）。 */
function upgradeStatus(s: Setup, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: s.port,
      path,
      headers: { connection: 'Upgrade', upgrade: 'websocket', ...headers },
    })
    req.on('response', (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode ?? 0))
    })
    req.on('upgrade', (res, socket) => {
      socket.destroy()
      resolve(res.statusCode ?? 101)
    })
    req.on('error', reject)
    req.end()
  })
}

function connect(
  s: Setup,
  path: string,
  headers: Record<string, string> = {},
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}${path}`, { headers })
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
  })
}

function echo(ws: WebSocket, text: string): Promise<string> {
  return new Promise((resolve) => {
    const onMessage = (data: Buffer): void => {
      ws.off('message', onMessage)
      resolve(data.toString())
    }
    ws.on('message', onMessage)
    ws.send(text)
  })
}

/** 上游拒绝连接时客户端应尽快被关闭（不挂住）。 */
function expectRefused(s: Setup, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}${path}`, { headers })
    cleanup.clients.push(ws)
    const timer = setTimeout(() => reject(new Error('client socket was not closed')), 2_000)
    const done = (): void => {
      clearTimeout(timer)
      ws.terminate()
      resolve(Date.now() - started)
    }
    ws.once('error', done)
    ws.once('close', done)
    ws.on('unexpected-response', (_req, res) => {
      res.resume()
      done()
    })
  })
}

test('the owner upgrades and bytes echo in both directions', async () => {
  const s = await setup()
  const ws = await connect(s, '/t/alice/api/remote.mux', {
    cookie: `${s.cookieFor(1)}; ${dshCookie(s.authority)}`,
    origin: `http://${s.authority}`,
  })
  cleanup.clients.push(ws)

  expect(await echo(ws, 'ping')).toBe('ping')
  expect(s.upstream.connections).toHaveLength(1)
  const seen = s.upstream.connections[0]!
  expect(seen.url).toBe('/api/remote.mux')
  // Host 与 Origin 原样送达（dsh 的围栏拿二者做比较，改写任何一方都会 403）。
  expect(seen.headers.host).toBe(s.authority)
  expect(seen.headers.origin).toBe(`http://${s.authority}`)

  await expect.poll(() => activeSocketCount(1)).toBe(1)
  ws.close()
  await expect.poll(() => activeSocketCount(1)).toBe(0)
})

test('another user and an admin get 403 before any upstream connection', async () => {
  const s = await setup()
  const dsh = dshCookie(s.authority)

  expect(await upgradeStatus(s, '/t/alice/api/remote.mux', { cookie: `${s.cookieFor(2)}; ${dsh}` })).toBe(403)
  expect(await upgradeStatus(s, '/t/alice/api/remote.mux', { cookie: `${s.cookieFor(3)}; ${dsh}` })).toBe(403)
  expect(s.upstream.connections).toHaveLength(0)
  expect(s.runtime.ensureCalls).toBe(0)
})

test('anonymous upgrades are 401 and never reach the upstream', async () => {
  const s = await setup()
  expect(await upgradeStatus(s, '/t/alice/api/remote.mux', { cookie: dshCookie(s.authority) })).toBe(401)
  expect(s.upstream.connections).toHaveLength(0)
  expect(s.runtime.ensureCalls).toBe(0)
})

test('mustChangePassword is 403 on the upgrade path too', async () => {
  const s = await setup()
  const status = await upgradeStatus(s, '/t/eve/api/remote.mux', {
    cookie: `${s.cookieFor(4)}; ${dshCookie(s.authority)}`,
  })
  expect(status).toBe(403)
  expect(s.upstream.connections).toHaveLength(0)
})

test('non-/t/ paths are not handled (handleUpgrade resolves false)', async () => {
  const s = await setup()
  const socket = new Socket()
  const handled = await s.handleUpgrade(
    { url: '/api/remote.mux', headers: {} } as unknown as IncomingMessage,
    socket,
    Buffer.alloc(0),
  )
  socket.destroy()
  expect(handled).toBe(false)
  expect(s.runtime.ensureCalls).toBe(0)
})

test('the container never receives gateway cookies or bearer credentials', async () => {
  const s = await setup()
  const dsh = dshCookie(s.authority)
  const ws = await connect(s, '/t/alice/api/remote.mux', {
    cookie: `${s.cookieFor(1)}; ha_csrf=csrfvalue; ${dsh}`,
    authorization: 'Bearer gateway-secret',
    'proxy-authorization': 'Basic proxy-secret',
    origin: `http://${s.authority}`,
  })
  cleanup.clients.push(ws)
  await echo(ws, 'x')

  const seen = s.upstream.connections[0]!
  expect(seen.headers.cookie).toBe(dsh)
  expect(seen.headers.authorization).toBeUndefined()
  expect(seen.headers['proxy-authorization']).toBeUndefined()
  expect(JSON.stringify(seen.headers)).not.toContain('csrfvalue')
  expect(JSON.stringify(seen.headers)).not.toContain('gateway-secret')
})

test('an upgrade without a browser dsh cookie exchanges once and injects the cached cookie', async () => {
  const s = await setup()

  const ws = await connect(s, '/t/alice/api/remote.mux', {
    cookie: s.cookieFor(1),
    origin: `http://${s.authority}`,
  })
  cleanup.clients.push(ws)
  expect(await echo(ws, 'ping')).toBe('ping')
  expect(s.upstream.connections).toHaveLength(1)
  // 浏览器没带 dsh Cookie：网关自己交换令牌，把会话 Cookie 补给了容器。
  expect(s.upstream.connections[0]!.headers.cookie).toBe('dsh-auth-ws=ws-session')
  expect(s.runtime.launchTokenCalls).toBe(1)

  // 第二次升级复用进程缓存，不再交换令牌。
  const second = await connect(s, '/t/alice/api/remote.mux', {
    cookie: s.cookieFor(1),
    origin: `http://${s.authority}`,
  })
  cleanup.clients.push(second)
  expect(await echo(second, 'pong')).toBe('pong')
  expect(s.upstream.connections[1]!.headers.cookie).toBe('dsh-auth-ws=ws-session')
  expect(s.runtime.launchTokenCalls).toBe(1)
})

test('the /t/<username> prefix and query survive stripping', async () => {
  const s = await setup()
  const ws = await connect(s, '/t/alice/api/remote.mux?session=7', {
    cookie: `${s.cookieFor(1)}; ${dshCookie(s.authority)}`,
    origin: `http://${s.authority}`,
  })
  cleanup.clients.push(ws)
  await echo(ws, 'x')
  expect(s.upstream.connections[0]!.url).toBe('/api/remote.mux?session=7')
})

test('a stopped tenant rejects the handshake with 503 and no upstream connection', async () => {
  const s = await setup()
  s.runtime.handle = { ...s.runtime.handle, state: 'stopped' }
  const status = await upgradeStatus(s, '/t/alice/api/remote.mux', {
    cookie: `${s.cookieFor(1)}; ${dshCookie(s.authority)}`,
  })
  expect(status).toBe(503)
  expect(s.upstream.connections).toHaveLength(0)
})

test('an upstream close releases the active socket count', async () => {
  const s = await setup()
  const ws = await connect(s, '/t/alice/api/remote.mux', {
    cookie: `${s.cookieFor(1)}; ${dshCookie(s.authority)}`,
    origin: `http://${s.authority}`,
  })
  cleanup.clients.push(ws)
  await echo(ws, 'x')
  await expect.poll(() => activeSocketCount(1)).toBe(1)

  for (const client of s.upstream.wss.clients) client.terminate()
  await expect.poll(() => activeSocketCount(1)).toBe(0)
  ws.terminate()
})

test('an upstream refusal closes the client socket promptly', async () => {
  const s = await setup()
  await s.upstream.shutdown()

  const elapsed = await expectRefused(s, '/t/alice/api/remote.mux', {
    cookie: `${s.cookieFor(1)}; ${dshCookie(s.authority)}`,
    origin: `http://${s.authority}`,
  })
  expect(elapsed).toBeLessThan(2_000)
  await expect.poll(() => activeSocketCount(1)).toBe(0)
})

test('ensure failures reject the handshake with a plain 503 and no upstream', async () => {
  const s = await setup()
  s.runtime.ensureError = new Error('cannot reach 10.9.8.7 token=leaked')
  const status = await upgradeStatus(s, '/t/alice/api/remote.mux', {
    cookie: `${s.cookieFor(1)}; ${dshCookie(s.authority)}`,
  })
  expect(status).toBe(503)
  expect(s.upstream.connections).toHaveLength(0)
})

test('a running tenant without an IP is also rejected with 503', async () => {
  const s = await setup()
  s.runtime.handle = { ...s.runtime.handle, ipAddress: '' }
  const status = await upgradeStatus(s, '/t/alice/api/remote.mux', {
    cookie: `${s.cookieFor(1)}; ${dshCookie(s.authority)}`,
  })
  expect(status).toBe(503)
  expect(s.upstream.connections).toHaveLength(0)
})

test('a client abort during an in-flight handshake tears down the upstream request', async () => {
  const silent = await startSilentUpstream()
  const s = await setup({ tenantPort: silent.port })
  // 用原始 upgrade 请求而不是 ws 客户端：可以在 CONNECTING 阶段确定性地 destroy。
  const req = http.request({
    host: '127.0.0.1',
    port: s.port,
    path: '/t/alice/api/remote.mux',
    headers: {
      connection: 'Upgrade',
      upgrade: 'websocket',
      cookie: `${s.cookieFor(1)}; ${dshCookie(s.authority)}`,
    },
  })
  req.on('error', () => {})
  req.end()

  await expect.poll(() => silent.state.connections, { timeout: 2_000 }).toBe(1)
  req.destroy()
  // 上游 ClientRequest/socket 必须随客户端中止一起回收，不能挂成半开连接。
  await expect.poll(() => silent.state.sockets.size, { timeout: 1_000 }).toBe(0)
  await expect.poll(() => activeSocketCount(1)).toBe(0)
})

test('an upstream that accepts but never answers is destroyed after the handshake timeout', async () => {
  const silent = await startSilentUpstream()
  const s = await setup({ tenantPort: silent.port, wsHandshakeTimeoutMs: 120 })
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/t/alice/api/remote.mux`, {
    headers: { cookie: `${s.cookieFor(1)}; ${dshCookie(s.authority)}` },
  })
  cleanup.clients.push(ws)
  ws.on('error', () => {})

  await expect.poll(() => silent.state.connections, { timeout: 2_000 }).toBe(1)
  await expect.poll(() => silent.state.sockets.size, { timeout: 2_000 }).toBe(0)
  await expect.poll(() => activeSocketCount(1)).toBe(0)
})
