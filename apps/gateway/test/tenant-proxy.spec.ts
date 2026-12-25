/**
 * 租户 HTTP 反代入口（`/t/<username>/…`）的端到端契约测试。
 *
 * 真实 Fastify 实例 + 真实假上游 HTTP 服务（不碰 Docker/colima）：网关用
 * `TenantService` + 假 `TenantRuntime` 拉起「容器」，上游记录每个请求的方法、
 * 路径与字节，用来断言前缀剥离、Host 保留、Cookie/Location 改写与 503 页面。
 */

import { createHash } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Database } from 'better-sqlite3'
import { afterEach, expect, test } from 'vitest'
import { AuditLog } from '../src/audit.js'
import { openDb, migrate } from '../src/db.js'
import { SessionStore } from '../src/auth/sessions.js'
import { buildApp } from '../src/http/app.js'
import { resetDshSessionCache } from '../src/http/routes.tenant-proxy.js'
import { TenantService } from '../src/runtime/tenant-service.js'
import { NO_TOKEN_RETRY_MS, TenantStartTimeoutError } from '../src/runtime/docker-runtime.js'
import type { TenantHandle, TenantRuntime, TenantSpec, TenantState } from '../src/runtime/types.js'
import { UsageCollector } from '../src/usage/collector.js'
import { UsageStore } from '../src/usage/store.js'

const IMAGE = 'hundred-artisans-runtime:0.2.2-rc.5'
const TOKEN = 'tok-Abc_123.~'

interface RecordedRequest {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  body: Buffer
}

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
  ensureError: unknown = null
  ensureCalls = 0
  launchTokenCalls = 0
  launchTokenRefreshCalls = 0
  ensureAttachedCalls = 0
  ensureAttachedForceCalls = 0
  launchTokenValue: string | null = TOKEN
  /** refresh 重读时触发，用于模拟「重读后令牌已更新」。 */
  onRefresh?: () => void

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

  async putArchive(): Promise<void> {}

  async getArchiveFile(): Promise<string | null> {
    return null
  }

  async ensureAttached(
    _spec?: unknown,
    options: { force?: boolean } = {},
  ): Promise<void> {
    this.ensureAttachedCalls += 1
    if (options.force === true) this.ensureAttachedForceCalls += 1
  }

  async launchToken(
    _userId?: number,
    _username?: string,
    options: { refresh?: boolean } = {},
  ): Promise<string | null> {
    this.launchTokenCalls += 1
    if (options.refresh === true) {
      this.launchTokenRefreshCalls += 1
      this.onRefresh?.()
    }
    return this.launchTokenValue
  }
}

interface Upstream {
  base: string
  port: number
  requests: RecordedRequest[]
  /** `/`+token 交换端点返回的状态与 Set-Cookie；测试可改写。 */
  exchange: { status: number; cookies: string[] | null }
  /** 反代根路径 `/`（不带 token）返回的状态；默认 200，测试可改成 401 复现会话失效。 */
  rootStatus: { status: number }
  close: () => Promise<void>
}

async function startUpstream(): Promise<Upstream> {
  const requests: RecordedRequest[] = []
  const exchange: { status: number; cookies: string[] | null } = { status: 303, cookies: null }
  const rootStatus = { status: 200 }
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const url = req.url ?? '/'
      requests.push({ method: req.method ?? '', url, headers: req.headers, body })
      const path = url.split('?')[0] ?? '/'

      // 网关侧启动令牌交换：真实 dsh 返回 303 + host-only Path=/ 的 dsh-auth Cookie。
      if (path === '/' && url.includes('token=')) {
        if (exchange.status !== 303) {
          res.writeHead(exchange.status, { 'content-type': 'text/plain' })
          res.end('exchange failed')
          return
        }
        res.writeHead(303, {
          location: './',
          'set-cookie':
            exchange.cookies ?? [
              'dsh-auth-test=v1.payload; Path=/; HttpOnly; SameSite=Strict',
            ],
        })
        res.end()
        return
      }

      if (path === '/abort') {
        // 声明很大的 Content-Length，只写一点就销毁：复现上游中途断开。
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': 10_000 })
        res.write('x'.repeat(100))
        setTimeout(() => res.destroy(), 10)
        return
      }

      if (path === '/redirect-absolute') {
        res.writeHead(302, { location: '/dash' })
        res.end()
        return
      }
      if (path === '/redirect-relative') {
        res.writeHead(302, { location: './' })
        res.end()
        return
      }
      if (path === '/redirect-external') {
        res.writeHead(302, { location: 'https://example.com/x' })
        res.end()
        return
      }
      if (path === '/cookies') {
        res.writeHead(200, {
          'content-type': 'text/plain',
          'set-cookie': [
            'one=1; Path=/; HttpOnly; SameSite=Strict',
            'two=2; Path=/foo; HttpOnly',
            'three=3; HttpOnly; SameSite=Lax',
          ],
        })
        res.end('cookies')
        return
      }
      if (path === '/') {
        if (rootStatus.status !== 200) {
          res.writeHead(rootStatus.status, { 'content-type': 'text/plain' })
          res.end('dsh web authentication required')
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><body><div id="root"></div></body></html>')
        return
      }
      if (path === '/boom') {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end('upstream exploded')
        return
      }

      // 默认：回显方法与路径（POST 原样回显字节，用于 body 保真断言）。
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'x-upstream-method': req.method ?? '',
      })
      res.end(body)
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo
  return {
    base: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests,
    exchange,
    rootStatus,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}

interface Setup {
  base: string
  authority: string
  db: Database
  sessions: SessionStore
  runtime: FakeRuntime
  upstream: Upstream
  usage: UsageCollector
  cookieFor: (userId: number) => string
  close: () => Promise<void>
}

const active: Array<() => Promise<void>> = []

afterEach(async () => {
  while (active.length > 0) {
    await active.pop()?.()
  }
})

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

async function setup(
  options: { now?: () => Date; secureCookies?: boolean; tenantPublicBaseUrl?: string } = {},
): Promise<Setup> {
  // 会话缓存是进程级的；每个用例独立容器身份（都是 cid-alice/用户 1），必须清空隔离。
  resetDshSessionCache()
  const clock = options.now ?? (() => new Date())
  const upstream = await startUpstream()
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
    now: clock,
    image: IMAGE,
    publicUrlBase: 'https://dsh.example',
    trustedHosts: ['dsh.example'],
  })

  const usage = new UsageCollector(new UsageStore(db, clock), { now: clock })
  const app = buildApp({
    db,
    sessions,
    audit,
    tenants,
    tenantPort: upstream.port,
    now: clock,
    tenantCookieSecure: options.secureCookies === true,
    tenantPublicBaseUrl: options.tenantPublicBaseUrl,
    usage,
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address() as AddressInfo
  const base = `http://127.0.0.1:${address.port}`
  const authority = `127.0.0.1:${address.port}`

  const close = async (): Promise<void> => {
    await app.close()
    await upstream.close()
    db.close()
  }
  active.push(close)

  return {
    base,
    authority,
    db,
    sessions,
    runtime,
    upstream,
    usage,
    cookieFor: (userId: number) => `ha_session=${sessions.create(userId)}`,
    close,
  }
}

/** 测试里独立计算 dsh Cookie 名：`dsh-auth-<base64url(sha256(authority))>`。 */
function dshCookie(authority: string): string {
  const name = `dsh-auth-${createHash('sha256')
    .update(authority.trim().toLowerCase())
    .digest('base64url')}`
  return `${name}=v1.payload.signature`
}

function request(
  s: Setup,
  path: string,
  options: {
    method?: string
    cookies?: string[]
    body?: Buffer | string
    headers?: Record<string, string>
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) }
  if (options.cookies !== undefined && options.cookies.length > 0) {
    headers.cookie = options.cookies.join('; ')
  }
  return fetch(`${s.base}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body,
    redirect: 'manual',
  })
}

test('anonymous request is 401 and never reaches the upstream', async () => {
  const s = await setup()
  const res = await request(s, '/t/alice/', { cookies: [dshCookie(s.authority)] })
  expect(res.status).toBe(401)
  expect(s.upstream.requests).toHaveLength(0)
  expect(s.runtime.ensureCalls).toBe(0)
})

test('anonymous browser navigation to a workspace redirects to the unified login page', async () => {
  const s = await setup({ tenantPublicBaseUrl: 'http://dsh.example:18084' })
  const res = await request(s, '/t/alice/?tab=1', {
    headers: { accept: 'text/html,application/xhtml+xml' },
  })
  expect(res.status).toBe(302)
  expect(res.headers.get('location')).toBe(
    'http://dsh.example:18084/login?redirect=%2Ft%2Falice%2F%3Ftab%3D1',
  )
  expect(res.headers.get('cache-control')).toBe('no-store')
  expect(res.headers.get('referrer-policy')).toBe('no-referrer')
  expect(s.upstream.requests).toHaveLength(0)
  expect(s.runtime.ensureCalls).toBe(0)
})

test('anonymous non-browser requests still get 401 JSON', async () => {
  const s = await setup({ tenantPublicBaseUrl: 'http://dsh.example:18084' })
  const res = await request(s, '/t/alice/', { headers: { accept: 'application/json' } })
  expect(res.status).toBe(401)
  await expect(res.json()).resolves.toEqual({ error: 'unauthorized' })
})

test('another user and an admin both get 403 before any upstream call', async () => {
  const s = await setup()
  const bob = await request(s, '/t/alice/', { cookies: [s.cookieFor(2), dshCookie(s.authority)] })
  expect(bob.status).toBe(403)

  const admin = await request(s, '/t/alice/', { cookies: [s.cookieFor(3), dshCookie(s.authority)] })
  expect(admin.status).toBe(403)

  expect(s.upstream.requests).toHaveLength(0)
  expect(s.runtime.ensureCalls).toBe(0)
})

test('mustChangePassword is 403 on the ingress', async () => {
  const s = await setup()
  const res = await request(s, '/t/eve/', { cookies: [s.cookieFor(4), dshCookie(s.authority)] })
  expect(res.status).toBe(403)
  expect(s.upstream.requests).toHaveLength(0)
})

test('bare /t/<user> is a 308 to the trailing-slash URL and keeps the query', async () => {
  const s = await setup()
  const res = await request(s, '/t/alice?tab=1', { cookies: [s.cookieFor(1), dshCookie(s.authority)] })
  expect(res.status).toBe(308)
  expect(res.headers.get('location')).toBe('/t/alice/?tab=1')
  expect(s.upstream.requests).toHaveLength(0)
})

test('proxies GET with the prefix stripped and the browser Host preserved', async () => {
  const s = await setup()
  const res = await request(s, '/t/alice/api/items?q=1', {
    cookies: [s.cookieFor(1), dshCookie(s.authority)],
  })
  expect(res.status).toBe(200)
  expect(s.upstream.requests).toHaveLength(1)
  const seen = s.upstream.requests[0]!
  expect(seen.method).toBe('GET')
  expect(seen.url).toBe('/api/items?q=1')
  // 保留 Host 是 dsh 的 Host/Origin 围栏与 Cookie 名稳定的前提。
  expect(seen.headers.host).toBe(s.authority)
  expect(seen.headers.cookie).toBe(dshCookie(s.authority))
  expect(s.runtime.launchTokenCalls).toBe(0)
})

test('hijacked tenant traffic is recorded in the usage ledger after the response', async () => {
  const s = await setup()
  const res = await request(s, '/t/alice/api/items?q=1', {
    cookies: [s.cookieFor(1), dshCookie(s.authority)],
  })
  expect(res.status).toBe(200)
  // onResponse 在 hijack 的管道结束后才触发；给事件循环一个拍子再冲刷。
  await new Promise((resolve) => setTimeout(resolve, 50))
  s.usage.flush()
  const rows = s.db
    .prepare(
      'select user_id, api_key_id, route_class, status_class from usage_http_minute',
    )
    .all() as {
    user_id: number
    api_key_id: number
    route_class: string
    status_class: string
  }[]
  expect(rows).toHaveLength(1)
  expect(rows[0]).toEqual({
    user_id: 1,
    api_key_id: 0,
    route_class: 'tenant',
    status_class: '2xx',
  })
})

test('the workspace root document carries the browser logout button', async () => {
  const s = await setup()
  const res = await request(s, '/t/alice/', { cookies: [s.cookieFor(1), dshCookie(s.authority)] })
  expect(res.status).toBe(200)
  expect(res.headers.get('cache-control')).toBe('no-store')
  const html = await res.text()
  expect(html).toContain('退出登录')
  expect(html).toContain('action="/logout"')
  expect(html).toContain('/secrets')
  expect(html).toContain('我的密钥')
  // 「我的密钥」链接在「退出登录」按钮左侧。
  expect(html.indexOf('我的密钥')).toBeLessThan(html.indexOf('退出登录'))
  expect(html.indexOf('hundred-artisans-logout')).toBeLessThan(html.indexOf('</body>'))
})

test('the root document is fetched uncompressed so it can be injected', async () => {
  const s = await setup()
  const res = await request(s, '/t/alice/', {
    cookies: [s.cookieFor(1), dshCookie(s.authority)],
    headers: { 'accept-encoding': 'gzip, deflate' },
  })
  expect(res.status).toBe(200)
  expect(s.upstream.requests[0]!.headers['accept-encoding']).toBeUndefined()
})

test('sub-resources are proxied untouched', async () => {
  const s = await setup()
  const res = await request(s, '/t/alice/app.js', { cookies: [s.cookieFor(1), dshCookie(s.authority)] })
  expect(res.status).toBe(200)
  const body = await res.text()
  expect(body).not.toContain('hundred-artisans-logout')
})

test('the container never receives gateway cookies or bearer credentials', async () => {
  const s = await setup()
  const res = await request(s, '/t/alice/api/echo', {
    cookies: [s.cookieFor(1), 'ha_csrf=csrfvalue', dshCookie(s.authority)],
    headers: {
      authorization: 'Bearer gateway-secret',
      'proxy-authorization': 'Basic proxy-secret',
    },
  })
  expect(res.status).toBe(200)

  const seen = s.upstream.requests[0]!
  expect(seen.headers.cookie).toBe(dshCookie(s.authority))
  expect(seen.headers.authorization).toBeUndefined()
  expect(seen.headers['proxy-authorization']).toBeUndefined()
  expect(JSON.stringify(seen.headers)).not.toContain('csrfvalue')
  expect(JSON.stringify(seen.headers)).not.toContain('gateway-secret')
})

test('POST bytes (256 KiB) arrive byte-identical and the response body passes through', async () => {
  const s = await setup()
  const payload = Buffer.alloc(256 * 1024)
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251

  const res = await request(s, '/t/alice/upload', {
    method: 'POST',
    cookies: [s.cookieFor(1), dshCookie(s.authority)],
    body: payload,
  })
  expect(res.status).toBe(200)
  expect(s.upstream.requests[0]!.method).toBe('POST')
  expect(s.upstream.requests[0]!.body.equals(payload)).toBe(true)
  expect(Buffer.from(await res.arrayBuffer()).equals(payload)).toBe(true)
})

test('HEAD and OPTIONS pass through', async () => {
  const s = await setup()
  const cookies = [s.cookieFor(1), dshCookie(s.authority)]
  const head = await request(s, '/t/alice/thing', { method: 'HEAD', cookies })
  expect(head.status).toBe(200)
  expect(head.headers.get('x-upstream-method')).toBe('HEAD')

  const options = await request(s, '/t/alice/thing', { method: 'OPTIONS', cookies })
  expect(options.status).toBe(200)
  expect(options.headers.get('x-upstream-method')).toBe('OPTIONS')
})

test('upstream 500 status and body pass through unchanged', async () => {
  const s = await setup()
  const res = await request(s, '/t/alice/boom', { cookies: [s.cookieFor(1), dshCookie(s.authority)] })
  expect(res.status).toBe(500)
  expect(await res.text()).toBe('upstream exploded')
})

test('Location rewrites: single-slash gets the prefix, ./ and absolute URLs do not', async () => {
  const s = await setup()
  const cookies = [s.cookieFor(1), dshCookie(s.authority)]

  const absolutePath = await request(s, '/t/alice/redirect-absolute', { cookies })
  expect(absolutePath.status).toBe(302)
  expect(absolutePath.headers.get('location')).toBe('/t/alice/dash')

  const relative = await request(s, '/t/alice/redirect-relative', { cookies })
  expect(relative.headers.get('location')).toBe('./')

  const external = await request(s, '/t/alice/redirect-external', { cookies })
  expect(external.headers.get('location')).toBe('https://example.com/x')
})

test('Set-Cookie Path=/ is prefixed; other attributes and non-root paths are untouched', async () => {
  const s = await setup()
  const res = await request(s, '/t/alice/cookies', { cookies: [s.cookieFor(1), dshCookie(s.authority)] })
  expect(res.status).toBe(200)
  expect(res.headers.getSetCookie()).toEqual([
    'one=1; Path=/t/alice/; HttpOnly; SameSite=Strict',
    'two=2; Path=/foo; HttpOnly',
    'three=3; HttpOnly; SameSite=Lax',
  ])
})

test('without a dsh cookie the gateway exchanges the token server-side and relays the cookie', async () => {
  const s = await setup()
  const res = await request(s, '/t/alice/', { cookies: [s.cookieFor(1)] })

  expect(res.status).toBe(302)
  expect(res.headers.get('location')).toBe('/t/alice/')
  expect(res.headers.get('cache-control')).toBe('no-store')
  expect(res.headers.get('referrer-policy')).toBe('no-referrer')

  // 令牌只在网关→容器的一次请求里出现，绝不进入浏览器可见的任何响应。
  const serializedHeaders = JSON.stringify([...res.headers])
  expect(serializedHeaders).not.toContain(TOKEN)
  expect(await res.clone().text()).not.toContain(TOKEN)
  expect(serializedHeaders).not.toContain('token=')

  // dsh 会话 Cookie 原样回传，但 Path 改写为租户前缀。
  const cookies = res.headers
    .getSetCookie()
    .filter((cookie) => cookie.startsWith('dsh-auth-'))
  expect(cookies).toHaveLength(1)
  expect(cookies[0]!.startsWith('dsh-auth-')).toBe(true)
  expect(cookies[0]).toContain('Path=/t/alice/')
  expect(cookies[0]).not.toContain('Path=/;')

  // 网关确实带着浏览器 Host 去容器做了令牌交换（这是容器侧请求，不经过浏览器）。
  const exchange = s.upstream.requests.find((req) => req.url.startsWith('/?token='))
  expect(exchange).toBeDefined()
  expect(exchange!.url).toContain(TOKEN)
  expect(exchange!.headers.host).toBe(s.authority)

  const rows = s.db
    .prepare("select kind, actor_id, target, detail_json from audit_events where kind = 'token_issued'")
    .all() as Array<{ kind: string; actor_id: number | null; target: string | null; detail_json: string }>
  expect(rows).toHaveLength(1)
  expect(rows[0]!.actor_id).toBe(1)
  expect(rows[0]!.target).toBe('alice')
  expect(JSON.parse(rows[0]!.detail_json)).toEqual({ userId: 1, username: 'alice' })
  expect(rows[0]!.detail_json).not.toContain(TOKEN)

  const allAudit = s.db.prepare('select detail_json from audit_events').all() as Array<{ detail_json: string }>
  for (const row of allAudit) expect(row.detail_json).not.toContain(TOKEN)

  // 刷新循环（再次无 Cookie 请求）：网关用缓存里的 dsh 会话直接反代，不再交换、不重复审计。
  const second = await request(s, '/t/alice/', { cookies: [s.cookieFor(1)] })
  expect(second.status).toBe(200)
  const exchanges = s.upstream.requests.filter((req) => req.url.startsWith('/?token='))
  expect(exchanges).toHaveLength(1)
  // 浏览器（这里没有 dsh Cookie）没带进来的会话由网关补上。
  const proxiedRoot = s.upstream.requests.find((req) => req.url === '/')
  expect(proxiedRoot).toBeDefined()
  expect(proxiedRoot!.headers.cookie).toBe('dsh-auth-test=v1.payload')
  const after = s.db
    .prepare("select count(*) as count from audit_events where kind = 'token_issued'")
    .get() as { count: number }
  expect(after.count).toBe(1)
})

test('a browser-supplied dsh cookie is reused and cached instead of exchanging a token', async () => {
  const s = await setup()
  const browserCookie = dshCookie(s.authority)

  const res = await request(s, '/t/alice/', { cookies: [s.cookieFor(1), browserCookie] })
  expect(res.status).toBe(200)

  expect(s.upstream.requests.some((req) => req.url.startsWith('/?token='))).toBe(false)
  const proxiedRoot = s.upstream.requests.find((req) => req.url === '/')
  expect(proxiedRoot!.headers.cookie).toBe(browserCookie)

  // 下一次浏览器「丢了」这枚 Cookie：网关仍用缓存继续反代。
  const again = await request(s, '/t/alice/', { cookies: [s.cookieFor(1)] })
  expect(again.status).toBe(200)
  expect(s.upstream.requests.some((req) => req.url.startsWith('/?token='))).toBe(false)
})

test('an upstream 401 on the workspace root self-heals once with a clear-cookie redirect', async () => {
  const s = await setup()
  s.upstream.rootStatus.status = 401
  const browserCookie = dshCookie(s.authority)

  const res = await request(s, '/t/alice/', { cookies: [s.cookieFor(1), browserCookie] })
  expect(res.status).toBe(302)
  expect(res.headers.get('location')).toBe('/t/alice/?__ha_reauth=1')
  expect(res.headers.get('cache-control')).toBe('no-store')
  const cleared = res.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith(`${browserCookie.split('=')[0]}=`))!
  expect(cleared.toLowerCase()).toContain('max-age=0')

  // 复访：缓存已清、浏览器 Cookie 也建议清除；重新交换令牌 → 302。
  s.upstream.rootStatus.status = 200
  const retry = await request(s, '/t/alice/?__ha_reauth=1', { cookies: [s.cookieFor(1)] })
  expect(retry.status).toBe(302)
  expect(retry.headers.get('location')).toBe('/t/alice/')
  // 自愈标记只给网关看，交换请求的 URL 里没有它。
  const exchange = s.upstream.requests.find((req) => req.url.startsWith('/?token='))
  expect(exchange).toBeDefined()
  expect(exchange!.url).not.toContain('__ha_reauth')

  // 再复访：用刚缓存的新会话直接 200。
  const third = await request(s, '/t/alice/', { cookies: [s.cookieFor(1)] })
  expect(third.status).toBe(200)
})

test('a 401 on a reauth retry is passed through instead of looping', async () => {
  const s = await setup()
  s.upstream.rootStatus.status = 401

  const res = await request(s, '/t/alice/?__ha_reauth=1', {
    cookies: [s.cookieFor(1), dshCookie(s.authority)],
  })
  expect(res.status).toBe(401)
  expect(await res.text()).toContain('dsh web authentication required')
  // 不转发重试标记，不再自己发清 Cookie 的 302。
  expect(res.headers.get('location')).toBeNull()
  expect(s.upstream.requests.find((req) => req.url === '/')).toBeDefined()
})

test('the 302 relays only dsh-prefixed cookies, drops Domain, never relays gateway cookies', async () => {
  const s = await setup()
  const name = dshCookie(s.authority).split('=')[0]!
  s.upstream.exchange.cookies = [
    `${name}=v1; Path=/; Domain=example.com; HttpOnly; SameSite=Strict`,
    'evil=1; Path=/; Domain=example.com',
    'ha_session=hijacked; Path=/',
    'ha_csrf=hijacked; Path=/',
  ]

  const res = await request(s, '/t/alice/', { cookies: [s.cookieFor(1)] })

  expect(res.status).toBe(302)
  // 网关自己的会话 Cookie 由框架续期；这里只关心从上游交换结果转发的 dsh Cookie。
  const all = res.headers.getSetCookie()
  const cookies = all.filter((cookie) => cookie.startsWith(`${name}=`))
  expect(cookies).toHaveLength(1)
  expect(cookies[0]!.startsWith(`${name}=v1`)).toBe(true)
  expect(cookies[0]).toContain('Path=/t/alice/')
  expect(cookies[0]!.toLowerCase()).not.toContain('domain=')
  const serialized = all.join('\n')
  expect(serialized).not.toContain('hijacked')
  expect(serialized).not.toContain('evil=')
})

test('Secure is added to the dsh cookie only when the public base URL is https', async () => {
  const insecure = await setup()
  const name = dshCookie(insecure.authority).split('=')[0]!
  insecure.upstream.exchange.cookies = [`${name}=v1; Path=/; HttpOnly; SameSite=Strict`]
  const plain = await request(insecure, '/t/alice/', { cookies: [insecure.cookieFor(1)] })
  expect(plain.status).toBe(302)
  const plainDsh = plain.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`))!
  expect(plainDsh.toLowerCase()).not.toMatch(/;\s*secure\b/)

  const secure = await setup({ secureCookies: true })
  const secureName = dshCookie(secure.authority).split('=')[0]!
  secure.upstream.exchange.cookies = [`${secureName}=v1; Path=/; HttpOnly; SameSite=Strict`]
  const secured = await request(secure, '/t/alice/', { cookies: [secure.cookieFor(1)] })
  expect(secured.status).toBe(302)
  const cookie = secured.headers
    .getSetCookie()
    .find((entry) => entry.startsWith(`${secureName}=`))!
  expect(cookie).toBeDefined()
  expect(cookie).toContain('Path=/t/alice/')
  expect(cookie.toLowerCase()).toMatch(/;\s*secure\b/)
  // 只补一次，不重复。
  expect((cookie.match(/;\s*secure\b/gi) ?? []).length).toBe(1)
})

test('a failed token exchange serves the starting page (no redirect, no token)', async () => {
  const s = await setup()
  s.upstream.exchange.status = 500
  const res = await request(s, '/t/alice/', { cookies: [s.cookieFor(1)] })
  expect(res.status).toBe(503)
  const body = await res.text()
  expect(body).toContain('data-tenant-state="starting"')
  expect(body).not.toContain(TOKEN)
  expect(JSON.stringify([...res.headers])).not.toContain(TOKEN)
  // 交换失败 → 强制修复网络接入 → 丢弃缓存重读一次日志 → 再交换一次；第二次仍失败才 503。
  expect(s.runtime.launchTokenCalls).toBe(2)
  expect(s.runtime.launchTokenRefreshCalls).toBe(1)
  expect(s.runtime.ensureAttachedForceCalls).toBe(1)
})

test('a failed token exchange retries once after refreshing the cached token', async () => {
  const s = await setup()
  s.upstream.exchange.status = 500
  // 模拟「重读日志拿到新令牌后交换成功」。
  s.runtime.onRefresh = () => {
    s.upstream.exchange.status = 303
  }

  const res = await request(s, '/t/alice/', { cookies: [s.cookieFor(1)] })

  expect(res.status).toBe(302)
  expect(res.headers.get('location')).toBe('/t/alice/')
  expect(s.runtime.launchTokenCalls).toBe(2)
  expect(s.runtime.launchTokenRefreshCalls).toBe(1)
  expect(s.runtime.ensureAttachedForceCalls).toBe(1)
  // 两次交换都不能把令牌暴露给浏览器。
  expect(JSON.stringify([...res.headers])).not.toContain(TOKEN)
})

test('repairs a failed exchange at most once per NO_TOKEN_RETRY_MS window', async () => {
  let clockMs = Date.parse('2026-01-01T00:00:00.000Z')
  const s = await setup({ now: () => new Date(clockMs) })
  s.upstream.exchange.status = 500

  const first = await request(s, '/t/alice/', { cookies: [s.cookieFor(1)] })
  expect(first.status).toBe(503)
  expect(s.runtime.ensureAttachedForceCalls).toBe(1)
  expect(s.runtime.launchTokenRefreshCalls).toBe(1)

  // 启动页每 2 秒自动刷新：窗口内的第二次请求直接 503，不再触碰 Docker。
  clockMs += NO_TOKEN_RETRY_MS - 1
  const second = await request(s, '/t/alice/', { cookies: [s.cookieFor(1)] })
  expect(second.status).toBe(503)
  expect(s.runtime.ensureAttachedForceCalls).toBe(1)
  expect(s.runtime.launchTokenRefreshCalls).toBe(1)
})

test('allows the repair again after the NO_TOKEN_RETRY_MS window', async () => {
  let clockMs = Date.parse('2026-01-01T00:00:00.000Z')
  const s = await setup({ now: () => new Date(clockMs) })
  s.upstream.exchange.status = 500

  expect((await request(s, '/t/alice/', { cookies: [s.cookieFor(1)] })).status).toBe(503)
  expect(s.runtime.ensureAttachedForceCalls).toBe(1)
  expect(s.runtime.launchTokenRefreshCalls).toBe(1)

  clockMs += NO_TOKEN_RETRY_MS
  expect((await request(s, '/t/alice/', { cookies: [s.cookieFor(1)] })).status).toBe(503)
  expect(s.runtime.ensureAttachedForceCalls).toBe(2)
  expect(s.runtime.launchTokenRefreshCalls).toBe(2)
})

test('a missing launch token serves the starting page instead of redirecting', async () => {
  const s = await setup()
  s.runtime.launchTokenValue = null
  const res = await request(s, '/t/alice/', { cookies: [s.cookieFor(1)] })

  expect(res.status).toBe(503)
  expect(res.headers.get('content-type')).toContain('text/html')
  const body = await res.text()
  expect(body).toContain('正在启动你的工作区，请稍候…（首次启动约需 10–30 秒）')
  expect(body).toContain('href="/home"')
  expect(body).toContain('返回我的首页')
  expect(body).toContain('<meta http-equiv="refresh" content="2">')
  expect(body).toContain('data-tenant-state="starting"')
  expect(res.headers.get('cache-control')).toBe('no-store')
  expect(res.headers.get('location')).toBeNull()
})

test('an unusable container (empty IP / not running) serves the 503 page without internals', async () => {
  const s = await setup()
  s.runtime.handle = { ...s.runtime.handle, ipAddress: '' }
  const res = await request(s, '/t/alice/', { cookies: [s.cookieFor(1), dshCookie(s.authority)] })

  expect(res.status).toBe(503)
  const body = await res.text()
  expect(body).toContain('data-tenant-state="starting"')
  expect(body).not.toContain('127.0.0.1')
  expect(s.upstream.requests).toHaveLength(0)
})

test('an upstream mid-stream abort does not hang the client', async () => {
  const s = await setup()
  const attempt = (async (): Promise<string> => {
    try {
      const res = await request(s, '/t/alice/abort', {
        cookies: [s.cookieFor(1), dshCookie(s.authority)],
      })
      const bytes = Buffer.from(await res.arrayBuffer())
      // 上游只写了 100 字节却声明 10 KiB：不能让客户端误以为收到了完整响应。
      return bytes.length >= 10_000 ? 'complete' : 'truncated'
    } catch {
      return 'errored'
    }
  })()
  const timeout = new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 2_000))

  const outcome = await Promise.race([attempt, timeout])
  expect(outcome).not.toBe('timeout')
  expect(outcome).not.toBe('complete')
})

test('an Upgrade on the plain HTTP path is rejected explicitly (Task 7 handles real upgrades)', async () => {
  const s = await setup()
  const status = await new Promise<number>((resolve, reject) => {
    const url = new URL(`${s.base}/t/alice/`)
    const req = http.request(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        headers: {
          cookie: s.cookieFor(1),
          connection: 'Upgrade',
          upgrade: 'websocket',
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
  expect(status).toBe(426)
  expect(s.upstream.requests).toHaveLength(0)
})

test('other known states show the preparing copy and unknown states fall back to error', async () => {
  const s = await setup()
  s.runtime.handle = { ...s.runtime.handle, state: 'stopped' }
  let res = await request(s, '/t/alice/', { cookies: [s.cookieFor(1)] })
  expect(res.status).toBe(503)
  let body = await res.text()
  expect(body).toContain('data-tenant-state="stopped"')
  expect(body).toContain('正在准备你的工作区，请稍候…')
  expect(body).toContain('href="/home"')

  s.runtime.handle = { ...s.runtime.handle, state: 'bogus' as TenantState }
  res = await request(s, '/t/alice/', { cookies: [s.cookieFor(1)] })
  expect(res.status).toBe(503)
  body = await res.text()
  expect(body).toContain('data-tenant-state="error"')
  expect(body).toContain('工作区启动未成功，请稍后重试；多次失败请联系管理员')
  expect(body).not.toContain('bogus')
})

test('ensure failures map to a generic error page (timeout reads as starting)', async () => {
  const s = await setup()
  s.runtime.ensureError = new Error('cannot reach 10.9.8.7 token=leaked')
  let res = await request(s, '/t/alice/', { cookies: [s.cookieFor(1), dshCookie(s.authority)] })
  expect(res.status).toBe(503)
  let body = await res.text()
  expect(body).toContain('data-tenant-state="error"')
  expect(body).toContain('工作区启动未成功，请稍后重试；多次失败请联系管理员')
  expect(body).toContain('href="/home"')
  expect(body).not.toContain('10.9.8.7')
  expect(body).not.toContain('leaked')

  s.runtime.ensureError = new TenantStartTimeoutError('timed out')
  res = await request(s, '/t/alice/', { cookies: [s.cookieFor(1), dshCookie(s.authority)] })
  expect(res.status).toBe(503)
  body = await res.text()
  expect(body).toContain('data-tenant-state="starting"')
  expect(body).toContain('正在启动你的工作区，请稍候…（首次启动约需 10–30 秒）')
})
