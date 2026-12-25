/**
 * 租户入口（`/t/<username>/…`）HTTP 反向代理。
 *
 * 必须注册为 **onRequest** 钩子而不是普通路由：
 * - Fastify 在 onRequest 之后才解析请求体，普通路由拿到 dsh 的 POST 时 body 已经被消费；
 * - `reply.hijack()` 之后由 `http-proxy` 直接接管原始流，因此不注册 `/t/*` 路由。
 *
 * 代价是全局 preHandler（会话鉴权 / 改密限制 / CSRF）不会运行，本模块自行复刻其语义：
 * 无会话 401、`request.user.username !== :username` 403（管理员同样 403）、
 * `mustChangePassword` 403；CSRF 只属于管理端 API，**不**应用于 /t/。
 *
 * 反代不变量（见 docs/runtime/dsh-probe-findings.md）：
 * - 保留浏览器 Host（`changeOrigin: false`，不设 xfwd）：dsh 的 Host/Origin 围栏与
 *   `dsh-auth-<sha256(authority)>` Cookie 名都依赖它；
 * - 剥掉 `/t/<username>` 前缀；
 * - 上游 `Set-Cookie` 的 `Path=/` 改写为 `Path=/t/<username>/`，其余属性原样；
 * - 上游 `Location` 的单斜杠绝对路径加前缀，`./` 与绝对 URL 不动；
 * - 裸入口 `/t/<username>` → 308 到带尾斜杠（保住 `<base href="./">` 与 308 的方法/请求体）；
 * - 容器不可用 → 503 中文启动页（`meta refresh` + `data-tenant-state`），不泄露 IP/错误/日志；
 * - 启动令牌只出现在 302 的 Location 里，审计只记 `token_issued`（detail 仅 userId/username）。
 */

import { createHash } from 'node:crypto'
import http, { ServerResponse, type ClientRequest, type IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Socket } from 'node:net'
import type { Database } from 'better-sqlite3'
import httpProxy from 'http-proxy'
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { AuditLog } from '../audit.js'
import type { SessionStore } from '../auth/sessions.js'
import { formatHost, NO_TOKEN_RETRY_MS } from '../runtime/docker-runtime.js'
import type { TenantService } from '../runtime/tenant-service.js'
import type { TenantState } from '../runtime/types.js'
import { isValidUsername } from '../username.js'
import { readCookie, CSRF_COOKIE } from './csrf.js'
import { SESSION_COOKIE } from './routes.auth.js'

export interface TenantProxyDeps {
  tenants: TenantService
  audit: AuditLog
  /** dsh 在租户容器内监听的端口。 */
  tenantPort: number
  /** 当前毫秒时间；测试可注入以控制修复节流窗口。默认 Date.now。 */
  now?: () => number
  /**
   * 公开基址（TENANT_PUBLIC_BASE_URL）是 https 时为 true：回传的 dsh 会话 Cookie
   * 追加 `Secure`。TLS 由前置代理终止，网关本身仍监听 http。
   */
  secureCookies?: boolean
  /**
   * Absolute login URL (admin UI `/login`) used to send anonymous browser
   * navigations to the unified login page. When absent, anonymous requests
   * keep getting the plain 401 JSON.
   */
  loginUrl?: string
}

interface TenantContext {
  userId: number
  username: string
  /** Root document of the workspace: inject the browser logout affordance. */
  injectLogoutBar: boolean
  /** 容器实例键（容器 id，回退用户 id）；dsh 会话缓存的键。 */
  containerKey: string
  /** dsh 会话 Cookie 名（由权威 host 派生），失效自愈时用来清除浏览器 Cookie。 */
  dshCookieName: string
  /** 前缀之后的路径（含查询串），失效自愈时原样重定向回来。 */
  upstreamPath: string
  /** 本次请求是否已经是一次失效重试（防止「清 Cookie → 401」形成循环）。 */
  reauthRetry: boolean
}

const TENANT_PATH_RE = /^\/t\/([^/]+)(\/.*)?$/
/**
 * dsh 的租户界面没有退出入口。网关在它自己的根页面里注入一个普通表单按钮：
 * 提交到 `/logout`（网关清会话并 302 回 /login），不依赖页面注入脚本，CSP 也不会拦。
 */
const LOGOUT_BAR_HTML = `<div id="hundred-artisans-logout" style="position:fixed;right:16px;bottom:16px;z-index:2147483647;display:flex;align-items:center;gap:8px;font-family:system-ui,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif"><a href="/secrets" target="_blank" rel="noopener" style="padding:8px 14px;border:1px solid #e5e9f0;border-radius:8px;background:#fff;color:#1a232c;font-size:13px;text-decoration:none;box-shadow:0 2px 8px rgb(26 35 44 / 8%)">我的密钥</a><form method="post" action="/logout" style="margin:0"><button type="submit" style="padding:8px 14px;border:1px solid #e5e9f0;border-radius:8px;background:#fff;color:#1a232c;font-size:13px;cursor:pointer;box-shadow:0 2px 8px rgb(26 35 44 / 8%)">退出登录</button></form></div>`

/** Hard cap for buffering the root document to inject into (defensive). */
const MAX_INJECT_BYTES = 1024 * 1024

function exceedsByteCap(raw: string | string[] | undefined): boolean {
  if (typeof raw !== 'string') return false
  const declared = Number(raw)
  return Number.isFinite(declared) && declared > MAX_INJECT_BYTES
}

/** Inserts {@link LOGOUT_BAR_HTML} before the last `</body>`, or appends it. */
export function injectLogoutBar(body: string): string {
  const index = body.toLowerCase().lastIndexOf('</body>')
  if (index === -1) return body + LOGOUT_BAR_HTML
  return body.slice(0, index) + LOGOUT_BAR_HTML + body.slice(index)
}
/** dsh 自签会话 Cookie 的名字前缀；网关只放行这一类 Cookie。 */
export const DSH_COOKIE_PREFIX = 'dsh-auth-'
const SET_COOKIE_ROOT_PATH_RE = /(;\s*path\s*=\s*)\/(?=\s*(?:;|$))/i
const DOMAIN_ATTRIBUTE_RE = /;\s*domain=[^;]*/gi
const SECURE_ATTRIBUTE_RE = /(^|;)\s*secure\b/i
const STARTING_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="2">
<title>正在启动</title>
</head>
<body data-tenant-state="__STATE__">
<p>__MESSAGE__</p>
<p><a href="/home">返回我的首页</a></p>
</body>
</html>
`

const KNOWN_STATES: ReadonlySet<TenantState> = new Set([
  'absent',
  'created',
  'starting',
  'running',
  'stopped',
  'error',
])

/** 503 页按状态给出的用户文案；不包含任何容器/IP/上游错误细节。 */
const STATE_MESSAGES: Readonly<Record<TenantState, string>> = {
  absent: '正在准备你的工作区，请稍候…',
  created: '正在准备你的工作区，请稍候…',
  starting: '正在启动你的工作区，请稍候…（首次启动约需 10–30 秒）',
  running: '正在准备你的工作区，请稍候…',
  stopped: '正在准备你的工作区，请稍候…',
  error: '工作区启动未成功，请稍后重试；多次失败请联系管理员',
}

/** 审计/修复节流表的上限：容器删除后条目不能无限累积（按插入时间淘汰最旧的）。 */
const TIMED_MAP_MAX_ENTRIES = 4096
/** `token_issued` 去重条目的保留时间：超过后即使容器还在，也允许重新记一次（表有上限）。 */
const AUDITED_CONTAINER_TTL_MS = 24 * 60 * 60 * 1000

/** 清掉过期条目；仍超出上限时按插入顺序（即时间顺序）淘汰最旧的。 */
function pruneTimedMap(map: Map<string, number>, now: number, maxAgeMs: number): void {
  for (const [key, at] of map) {
    if (now - at >= maxAgeMs) map.delete(key)
  }
  if (map.size <= TIMED_MAP_MAX_ENTRIES) return
  let overflow = map.size - TIMED_MAP_MAX_ENTRIES
  for (const key of map.keys()) {
    if (overflow <= 0) break
    map.delete(key)
    overflow -= 1
  }
}

function startingPage(state: string): string {
  const safe: TenantState = KNOWN_STATES.has(state as TenantState)
    ? (state as TenantState)
    : 'error'
  return STARTING_HTML.replace('__STATE__', safe).replace('__MESSAGE__', STATE_MESSAGES[safe])
}

/**
 * dsh 会话 Cookie 名：`dsh-auth-<base64url(sha256(authority))>`。
 * authority 是浏览器送来的原始 Host（小写 host:port），代理由此保留 Host。
 *
 * 已知缺口（L3）：本公式只与 Task 1 探针“不同 authority 得到不同 Cookie 名”的观察一致，
 * 尚未与真实容器的 dsh 实现逐字节对过；Task 11/12 用真实容器验收时复核。
 */
export function dshCookieName(host: string): string {
  const authority = host.trim().toLowerCase()
  return `${DSH_COOKIE_PREFIX}${createHash('sha256').update(authority, 'utf8').digest('base64url')}`
}

/**
 * 网关侧缓存的 dsh 会话 Cookie，按「用户 + 容器实例」保存。
 *
 * 令牌交换成功后网关自己记住这枚 Cookie，并在每次反代时带给容器。浏览器是否保存
 * 该 Cookie 不再决定能否进入工作区：部分浏览器/隐私设置会在 302 之后丢掉它，表现为
 * 「交换 → 302 → 没有 Cookie → 再交换」的死循环（服务端日志是一串相同的 302）。
 * 浏览器带了 Cookie 时也纳入缓存，这样后续即使浏览器丢弃它，网关仍能继续工作。
 */
interface CachedDshSession {
  cookie: string
  at: number
}

const DSH_SESSION_TTL_MS = 12 * 60 * 60 * 1000
const DSH_SESSION_MAX_ENTRIES = 4096
const dshSessionCache = new Map<string, CachedDshSession>()

/** 失效自愈的重试标记；只出现在浏览器地址栏，不会转发给容器。 */
const REAUTH_QUERY = '__ha_reauth'

function dshSessionKey(userId: number, containerKey: string): string {
  return `${userId}::${containerKey}`
}

function getCachedDshCookie(userId: number, containerKey: string): string | undefined {
  const key = dshSessionKey(userId, containerKey)
  const hit = dshSessionCache.get(key)
  if (hit === undefined) return undefined
  if (Date.now() - hit.at >= DSH_SESSION_TTL_MS) {
    dshSessionCache.delete(key)
    return undefined
  }
  return hit.cookie
}

function cacheDshCookie(userId: number, containerKey: string, cookie: string): void {
  if (dshSessionCache.size >= DSH_SESSION_MAX_ENTRIES) {
    const oldest = dshSessionCache.keys().next().value
    if (oldest !== undefined) dshSessionCache.delete(oldest)
  }
  dshSessionCache.set(dshSessionKey(userId, containerKey), { cookie, at: Date.now() })
}

function dropCachedDshCookie(userId: number, containerKey: string): void {
  dshSessionCache.delete(dshSessionKey(userId, containerKey))
}

/**
 * 清空进程级 dsh 会话缓存。生产不使用（进程生命周期内缓存本就该保留）；
 * 测试用它隔离用例，避免上一个用例缓存的 Cookie 泄漏到下一个。
 */
export function resetDshSessionCache(): void {
  dshSessionCache.clear()
}

function containerKeyOf(handle: { containerId: string }, userId: number): string {
  return handle.containerId !== '' ? handle.containerId : `user:${userId}`
}

function hasReauthFlag(search: string): boolean {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  return params.get(REAUTH_QUERY) === '1'
}

function stripReauthFlag(url: string): string {
  const queryIndex = url.indexOf('?')
  if (queryIndex === -1) return url
  const params = new URLSearchParams(url.slice(queryIndex + 1))
  if (!params.has(REAUTH_QUERY)) return url
  params.delete(REAUTH_QUERY)
  const query = params.toString()
  return query === '' ? url.slice(0, queryIndex) : `${url.slice(0, queryIndex)}?${query}`
}

/** Set-Cookie 的名字（`=` 之前）；不是合法的 name=value 时返回 null。 */
function cookieName(cookie: string): string | null {
  const index = cookie.indexOf('=')
  if (index <= 0) return null
  return cookie.slice(0, index).trim()
}

function isDshCookie(cookie: string): boolean {
  return cookieName(cookie)?.startsWith(DSH_COOKIE_PREFIX) === true
}

export interface SetCookieOptions {
  /**
   * 公开基址是 https 时给 dsh 会话 Cookie 追加 `Secure`（TLS 在前置代理终止）。
   * 本地 http 冒烟保持不加。
   */
  secure?: boolean
}

/** 只把 `Path=/` 改成前缀路径；其它 Cookie 属性原样保留（https 部署下补 `Secure`）。 */
export function rewriteSetCookie(
  cookie: string,
  username: string,
  options: SetCookieOptions = {},
): string {
  let out = cookie.replace(SET_COOKIE_ROOT_PATH_RE, `$1/t/${username}/`)
  if (options.secure === true && isDshCookie(out) && !SECURE_ATTRIBUTE_RE.test(out)) {
    out += '; Secure'
  }
  return out
}

/**
 * 只放行 dsh 自己的会话 Cookie，供启动令牌交换（302）回传浏览器：
 * - 名字必须以 dsh 前缀开头（非 dsh Cookie 一律丢弃）；
 * - 绝不转发网关自己的会话/CSRF Cookie；
 * - 去掉 `Domain=`（dsh 不设 Domain，保留它会把作用域放大到整个站点）；
 * - `Path=/` 改写为 `/t/<username>/`；https 部署补 `Secure`。
 */
export function sanitizeExchangeCookie(
  cookie: string,
  username: string,
  options: SetCookieOptions = {},
): string | null {
  const name = cookieName(cookie)
  if (name === null || !name.startsWith(DSH_COOKIE_PREFIX)) return null
  if (name === SESSION_COOKIE || name === CSRF_COOKIE) return null
  return rewriteSetCookie(cookie.replace(DOMAIN_ATTRIBUTE_RE, ''), username, options)
}

/**
 * 上游重定向：绝对 URL（含协议相对 `//`）与相对 `./` 原样；单斜杠绝对路径加前缀。
 */
export function rewriteLocation(location: string, username: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(location) || location.startsWith('//')) return location
  if (location.startsWith('/')) return `/t/${username}${location}`
  return location
}

function isUsable(handleState: string, ipAddress: string): boolean {
  return handleState === 'running' && ipAddress !== ''
}

/** 收到 ensure 的错误时给用户看的状态：超时视为仍在启动，其余按错误。 */
function stateForEnsureError(err: unknown): TenantState {
  const code = (err as { code?: unknown } | null)?.code
  return code === 'tenant_start_timeout' ? 'starting' : 'error'
}

/**
 * 容器是用户可控代码：只放行 dsh 自己的会话 Cookie，网关 bearer 凭据
 * （`ha_session` / `ha_csrf`）不得跨越信任边界；同时去掉 HTTP 认证头。
 */
export function stripGatewayCredentials(headers: IncomingMessage['headers']): void {
  const cookie = headers.cookie
  if (cookie !== undefined) {
    const kept = cookie
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.startsWith(DSH_COOKIE_PREFIX))
    if (kept.length === 0) delete headers.cookie
    else headers.cookie = kept.join('; ')
  }
  delete headers.authorization
  delete headers['proxy-authorization']
}

/** 网关→容器的令牌交换超时；容器刚拉起，给比普通请求更短的等待即可。 */
const TOKEN_EXCHANGE_TIMEOUT_MS = 5_000

interface TokenExchangeResult {
  setCookies: string[]
}

/**
 * 在网关侧完成启动令牌交换：带浏览器原始 Host 请求容器根路径 `/?token=…`，
 * 拿回 `303` + `Set-Cookie`。令牌只存在于网关→容器的这次请求里，**绝不**进入浏览器 URL。
 * 失败（非 3xx、没有 dsh Cookie、网络错误）返回 null。
 */
function exchangeLaunchToken(
  ipAddress: string,
  port: number,
  authority: string,
  token: string,
): Promise<TokenExchangeResult | null> {
  return new Promise((resolve) => {
    const request = http.request(
      {
        host: ipAddress,
        port,
        method: 'GET',
        path: `/?token=${encodeURIComponent(token)}`,
        // 与反代一致：保留浏览器 authority，dsh 的 Host/Origin 围栏与 Cookie 名都依赖它。
        headers: { host: authority, accept: '*/*' },
        timeout: TOKEN_EXCHANGE_TIMEOUT_MS,
      },
      (response) => {
        response.resume()
        const setCookie = response.headers['set-cookie']
        const cookies = Array.isArray(setCookie) ? setCookie : setCookie === undefined ? [] : [setCookie]
        const status = response.statusCode ?? 0
        response.on('end', () => {
          const hasDshCookie = cookies.some((cookie) => cookie.startsWith(DSH_COOKIE_PREFIX))
          resolve(status >= 300 && status < 400 && hasDshCookie ? { setCookies: cookies } : null)
        })
        response.on('error', () => resolve(null))
      },
    )
    request.on('timeout', () => {
      request.destroy()
      resolve(null)
    })
    request.on('error', () => resolve(null))
    request.end()
  })
}

interface ParsedTenantPath {
  username: string
  /** 前缀之后的部分；`/t/alice` 为 undefined，`/t/alice/` 为 `/`。 */
  rest: string | undefined
  search: string
}

function parseTenantPath(url: string): ParsedTenantPath | null {
  const queryIndex = url.indexOf('?')
  const pathname = queryIndex === -1 ? url : url.slice(0, queryIndex)
  const search = queryIndex === -1 ? '' : url.slice(queryIndex)
  const match = TENANT_PATH_RE.exec(pathname)
  if (match === null) return null

  let username: string
  try {
    username = decodeURIComponent(match[1] ?? '')
  } catch {
    return null
  }
  // 与管理端创建用户、Docker 驱动共用同一套用户名规则；入口不再接受驱动会拒绝的名字。
  if (!isValidUsername(username)) return null
  return { username, rest: match[2], search }
}

/** 注册租户反代入口（onRequest）。调用方仅在配置了 `TenantService` 时注册。 */
export function registerTenantProxy(app: FastifyInstance, deps: TenantProxyDeps): void {
  const proxy = httpProxy.createProxyServer({
    ws: false,
    changeOrigin: false,
    xfwd: false,
    selfHandleResponse: true,
    // 30 秒：上游到容器的读写都应在交互请求量级完成；超时后走通用 502，
    // 避免半开连接把客户端挂住（与代理本身的慢启动 30s 探测上限一致）。
    timeout: 30_000,
    proxyTimeout: 30_000,
  })

  // 每个请求的上下文（用户名/用户 id）；事件回调只拿到原始 req，用 WeakMap 关联。
  const contexts = new WeakMap<IncomingMessage, TenantContext>()
  /** `token_issued` 每个容器实例最多审计一次（刷新循环不能刷审计表）；值是首次记录时间。 */
  const auditedContainers = new Map<string, number>()
  /**
   * 每个容器（回退用户 id）最近一次「交换失败修复」的时间。
   *
   * 503 启动页每 2 秒自动刷新，浏览器也会重试；修复路径包含 Docker 网络 inspect/connect
   * 与 256 KiB 日志读取，不能每个请求都做。窗口与令牌负缓存一致（NO_TOKEN_RETRY_MS）。
   */
  const lastRepairAt = new Map<string, number>()
  const nowMs = deps.now ?? Date.now

  proxy.on('proxyRes', (proxyRes: IncomingMessage, req: IncomingMessage, res: ServerResponse) => {
    const context = contexts.get(req)
    if (context === undefined) {
      proxyRes.resume()
      res.destroy()
      return
    }

    // 上游对工作区首页返回 401：说明网关带到容器的 dsh 会话已失效（容器重建、
    // Cookie 被浏览器丢弃后旧值过期等）。丢掉缓存、清浏览器 Cookie，重定向一次
    // 让网关重新交换令牌；带重试标记仍 401 时不再循环，直接把上游结果交给用户。
    if (
      proxyRes.statusCode === 401 &&
      !context.reauthRetry &&
      (context.upstreamPath.split('?')[0] ?? '') === '/'
    ) {
      proxyRes.resume()
      dropCachedDshCookie(context.userId, context.containerKey)
      const base = `/t/${context.username}${context.upstreamPath}`
      const location = `${base}${base.includes('?') ? '&' : '?'}${REAUTH_QUERY}=1`
      res.writeHead(302, {
        location,
        'cache-control': 'no-store',
        'set-cookie': `${context.dshCookieName}=; Max-Age=0; Path=/t/${context.username}/; HttpOnly`,
      })
      res.end()
      return
    }

    const headers: Record<string, string | string[] | undefined> = { ...proxyRes.headers }
    const cookieOptions: SetCookieOptions = { secure: deps.secureCookies === true }
    const setCookie = headers['set-cookie']
    if (Array.isArray(setCookie)) {
      headers['set-cookie'] = setCookie.map((cookie) =>
        rewriteSetCookie(cookie, context.username, cookieOptions),
      )
    } else if (typeof setCookie === 'string') {
      headers['set-cookie'] = rewriteSetCookie(setCookie, context.username, cookieOptions)
    }
    const location = headers.location
    if (typeof location === 'string') {
      headers.location = rewriteLocation(location, context.username)
    }

    const status = proxyRes.statusCode ?? 502
    const contentType = headers['content-type']
    const injectLogout =
      context.injectLogoutBar &&
      typeof contentType === 'string' &&
      contentType.toLowerCase().includes('text/html') &&
      headers['content-encoding'] === undefined &&
      // A hostile/oversized "document" must not be buffered whole: fall back to
      // plain streaming (no button) instead.
      !exceedsByteCap(headers['content-length'])

    if (injectLogout) {
      // The root document is small; buffer it so the button lands before </body>.
      const chunks: Buffer[] = []
      let total = 0
      let aborted = false
      proxyRes.on('data', (chunk: Buffer) => {
        if (aborted) return
        total += chunk.length
        if (total > MAX_INJECT_BYTES) {
          // Content-Length lied or was absent: stop buffering and drop the request.
          aborted = true
          chunks.length = 0
          proxyRes.destroy()
          if (!res.writableEnded) res.destroy()
          return
        }
        chunks.push(chunk)
      })
      proxyRes.on('error', () => {
        if (!res.writableEnded) res.destroy()
      })
      proxyRes.on('close', () => {
        if (!aborted && !proxyRes.complete && !res.writableEnded) res.destroy()
      })
      proxyRes.on('end', () => {
        if (aborted || res.writableEnded) return
        const injected = Buffer.from(
          injectLogoutBar(Buffer.concat(chunks).toString('utf8')),
          'utf8',
        )
        const injectedHeaders = { ...headers }
        delete injectedHeaders['transfer-encoding']
        // The injected document must never be reused from the browser cache:
        // a cached copy would predate the logout button (and any future change).
        delete injectedHeaders.etag
        delete injectedHeaders['last-modified']
        delete injectedHeaders.expires
        injectedHeaders['cache-control'] = 'no-store'
        injectedHeaders['content-length'] = String(injected.length)
        res.writeHead(status, injectedHeaders)
        res.end(injected)
        deps.tenants.markActive(context.userId)
      })
      return
    }

    res.writeHead(status, headers)

    // 上游中途断开时，IncomingMessage 不会自动结束下游响应；不显式销毁会让浏览器
    // 一直等到 proxy timeout。error 与“未完整读取就 close”都立即销毁。
    proxyRes.on('error', () => {
      if (!res.writableEnded) res.destroy()
    })
    proxyRes.on('close', () => {
      if (!proxyRes.complete && !res.writableEnded) res.destroy()
    })

    proxyRes.pipe(res)

    // 真正拿到上游响应才算一次成功的反代请求。
    deps.tenants.markActive(context.userId)
  })

  proxy.on('error', (_err: Error, req: IncomingMessage, res: ServerResponse | import('node:net').Socket) => {
    contexts.delete(req)
    if (!(res instanceof ServerResponse)) {
      res.destroy()
      return
    }
    if (res.headersSent) {
      res.destroy()
      return
    }
    // 通用错误页：不输出堆栈、IP 或令牌。
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end('bad gateway')
  })

  app.addHook('onRequest', async (request, reply) => {
    const parsed = parseTenantPath(request.raw.url ?? request.url)
    // 非 /t/ 路径完全不参与本钩子（交给正常路由/全局钩子）。
    if (parsed === null) return

    const user = request.user
    if (user === null) {
      // Browsers opening a workspace link should land on the unified login
      // page, not on a JSON error. Go back to the requested path afterwards.
      const method = request.method
      const acceptsHtml = (request.headers.accept ?? '').includes('text/html')
      if (
        deps.loginUrl !== undefined &&
        acceptsHtml &&
        (method === 'GET' || method === 'HEAD')
      ) {
        const target = request.raw.url ?? request.url
        const separator = deps.loginUrl.includes('?') ? '&' : '?'
        await reply
          .code(302)
          .headers({
            location: `${deps.loginUrl}${separator}redirect=${encodeURIComponent(target)}`,
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
          })
          .send()
        return
      }
      await reply.code(401).send({ error: 'unauthorized' })
      return
    }
    // 管理员也不例外：入口路径里的用户名必须与会话用户一致，且在任何上游调用之前判定。
    if (user.username !== parsed.username) {
      await reply.code(403).send({ error: 'forbidden' })
      return
    }
    if (user.mustChangePassword) {
      await reply.code(403).send({ error: 'password_change_required' })
      return
    }
    // 管理员强制 MFA 且未绑定的会话只能去完成绑定，不能进工作区。
    if (user.mfaPending) {
      await reply.code(403).send({ error: 'mfa_enrollment_required' })
      return
    }

    // 真正的 Upgrade 由 Task 7 在 server 'upgrade' 事件处理；走到这里的 Upgrade
    // 请求（例如代理配置错误）必须显式拒绝，不能悄悄当成普通 HTTP 请求转发。
    if (request.headers.upgrade !== undefined) {
      await reply
        .code(426)
        .header('connection', 'close')
        .header('upgrade', 'websocket')
        .send('upgrade required')
      return
    }

    // 裸入口 → 308 带尾斜杠（保留方法与请求体，保住 `<base href="./">`）。
    if (parsed.rest === undefined) {
      await reply
        .code(308)
        .header('location', `/t/${parsed.username}/${parsed.search}`)
        .send()
      return
    }

    let handle: Awaited<ReturnType<TenantService['ensureForUser']>>
    try {
      handle = await deps.tenants.ensureForUser({ id: user.id, username: user.username })
    } catch (err) {
      await sendStarting(reply, stateForEnsureError(err))
      return
    }

    if (!isUsable(handle.state, handle.ipAddress)) {
      // running 但还没有 IP 也视为仍在启动；其它状态照实上报。
      await sendStarting(reply, handle.state === 'running' ? 'starting' : handle.state)
      return
    }

    // 没有 dsh 会话 Cookie 才走一次启动令牌交换；有 Cookie 直接反代。
    // dsh 以 authority 派生 Cookie 名；统一小写后既用于 Cookie 查找也用于令牌交换的 Host。
    const authority = (request.headers.host ?? '').trim().toLowerCase()
    const cookieName = dshCookieName(authority)
    const containerKey = containerKeyOf(handle, user.id)
    let activeDshCookie = getCachedDshCookie(user.id, containerKey)
    if (activeDshCookie === undefined) {
      const browserCookie = readCookie(request.headers.cookie, cookieName)
      if (browserCookie !== undefined) {
        // 浏览器带了自己的 dsh 会话：先采信并纳入缓存，失效由 401 自愈处理。
        activeDshCookie = `${cookieName}=${browserCookie}`
        cacheDshCookie(user.id, containerKey, activeDshCookie)
      }
    }
    if (activeDshCookie === undefined) {
      let token: string | null
      try {
        token = await deps.tenants.launchToken(user.id, user.username)
      } catch {
        token = null
      }
      if (token === null) {
        await sendStarting(reply, 'starting')
        return
      }

      // 令牌交换在网关侧完成：浏览器只拿到 302 + dsh 会话 Cookie，URL 里没有令牌。
      let exchanged = await exchangeLaunchToken(
        handle.ipAddress,
        deps.tenantPort,
        authority,
        token,
      )
      if (exchanged === null) {
        // 缓存里的令牌可能已被消耗/轮换（同一进程内 dsh 重新签发），而缓存键
        // （容器 id + StartedAt）没变；也可能是网关容器被重建后丢了租户网络接入，
        // 租户仍在 running 走的是「已运行」快路径。先修复接入，再丢掉令牌重读
        // 一次日志、重试一次交换；仍失败才按「正在启动」返回。
        // 令牌绝不出现在响应或日志里。
        //
        // 修复有代价（Docker 网络 inspect/connect + 256 KiB 日志读取），而启动页每 2 秒
        // 自动刷新，所以按容器节流：窗口内只允许一次「接入修复 + 令牌重读 + 单次重试交换」，
        // 窗口内的后续请求直接走 503，不碰 Docker。窗口与 NO_TOKEN_RETRY_MS 一致。
        const containerKey = handle.containerId !== '' ? handle.containerId : `user:${user.id}`
        const now = nowMs()
        const lastRepair = lastRepairAt.get(containerKey)
        if (lastRepair === undefined || now - lastRepair >= NO_TOKEN_RETRY_MS) {
          // 顺手清掉已过窗口的条目，避免容器重建累积；随后记录本次尝试（无论结果）。
          pruneTimedMap(lastRepairAt, now, NO_TOKEN_RETRY_MS)
          lastRepairAt.set(containerKey, now)
          try {
            await deps.tenants.ensureAttachedForUser(user, { force: true })
          } catch {
            // 接入修复失败不单独报错：下面的重试/503 已覆盖。
          }
          let refreshed: string | null = null
          try {
            refreshed = await deps.tenants.launchToken(user.id, user.username, { refresh: true })
          } catch {
            refreshed = null
          }
          if (refreshed !== null) {
            exchanged = await exchangeLaunchToken(
              handle.ipAddress,
              deps.tenantPort,
              authority,
              refreshed,
            )
          }
        }
      }
      if (exchanged === null) {
        await sendStarting(reply, 'starting')
        return
      }

      // 交换成果由网关自己记住：之后即使浏览器没有保存这枚 Cookie，也能直接反代。
      const exchangedCookie = exchanged.setCookies.find((cookie) =>
        cookie.startsWith(DSH_COOKIE_PREFIX),
      )
      if (exchangedCookie !== undefined) {
        cacheDshCookie(user.id, containerKey, exchangedCookie.split(';')[0]!.trim())
      }
      pruneTimedMap(auditedContainers, nowMs(), AUDITED_CONTAINER_TTL_MS)
      if (!auditedContainers.has(containerKey)) {
        auditedContainers.set(containerKey, nowMs())
        deps.audit.record({
          kind: 'token_issued',
          actorId: user.id,
          target: user.username,
          detail: { userId: user.id, username: user.username },
        })
      }

      const cookies = exchanged.setCookies
        .map((cookie) =>
          sanitizeExchangeCookie(cookie, parsed.username, {
            secure: deps.secureCookies === true,
          }),
        )
        .filter((cookie): cookie is string => cookie !== null)
      const headers: Record<string, string | string[]> = {
        location: `/t/${parsed.username}/`,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      }
      if (cookies.length > 0) headers['set-cookie'] = cookies
      await reply.code(302).headers(headers).send()
      return
    }

    // ---- 反代 ----
    const injectLogoutBar = parsed.rest === '/' && request.method === 'GET'
    contexts.set(request.raw, {
      userId: user.id,
      username: user.username,
      injectLogoutBar,
      containerKey,
      dshCookieName: cookieName,
      upstreamPath: `${parsed.rest ?? '/'}${parsed.search}`,
      reauthRetry: hasReauthFlag(parsed.search),
    })
    if (injectLogoutBar) {
      // The browser's Accept-Encoding would make dsh gzip the document, and the
      // injector can only rewrite plain HTML. Ask upstream for identity here;
      // the root document is tiny, so the transfer cost is negligible.
      delete request.raw.headers['accept-encoding']
    }
    // 剥前缀，保留查询串；自愈重试标记只给网关自己看，不转发给容器。
    request.raw.url = stripReauthFlag(`${parsed.rest ?? '/'}${parsed.search}`)
    // 容器是用户可控代码：网关会话/CSRF Cookie 与认证头绝不转发进去。
    stripGatewayCredentials(request.raw.headers)
    // 用网关缓存的 dsh 会话覆盖浏览器 Cookie：浏览器丢不丢这枚 Cookie 都能进。
    request.raw.headers.cookie = activeDshCookie

    reply.hijack()
    try {
      proxy.web(request.raw, reply.raw, {
        target: `http://${formatHost(handle.ipAddress)}:${deps.tenantPort}`,
      })
    } catch {
      contexts.delete(request.raw)
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(502, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        })
        reply.raw.end('bad gateway')
      } else {
        reply.raw.destroy()
      }
    }
  })
}

async function sendStarting(reply: FastifyReply, state: string): Promise<void> {
  await reply
    .code(503)
    .header('cache-control', 'no-store')
    .type('text/html; charset=utf-8')
    .send(startingPage(state))
}

// ---------------------------------------------------------------------------
// WebSocket 升级（Task 7）
//
// Fastify 的 onRequest/preHandler 钩子**不**运行在 HTTP upgrade 上，因此鉴权、改密限制、
// 租户 ensure 与凭据剥离都必须在这里、在任何上游调用之前复刻。匹配规则与 HTTP 入口一致：
// 只有 `/t/<username>(/…)` 参与，其余路径返回 false，交给其它 upgrade 监听器。
// ---------------------------------------------------------------------------

export interface TenantUpgradeDeps {
  tenants: TenantService
  sessions: SessionStore
  db: Database
  /** dsh 在租户容器内监听的端口。 */
  tenantPort: number
  /**
   * 上游握手超时（毫秒），默认 30 秒，与 HTTP 反代一致。
   * http-proxy 的 ws 流没有 proxyTimeout，必须由本模块兜底；测试可注入更短值。
   */
  wsHandshakeTimeoutMs?: number
}

const DEFAULT_WS_HANDSHAKE_TIMEOUT_MS = 30_000

export type TenantUpgradeHandler = (
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
) => Promise<boolean>

/** 每用户当前已升级的 WebSocket 连接数（Task 8 空闲回收据此判断「有人正在用」）。 */
const activeSockets = new Map<number, number>()

/** 导出给 Task 8：用户当前活跃的已代理 WS 连接数；连接关闭后必须回到 0。 */
export function activeSocketCount(userId: number): number {
  return activeSockets.get(userId) ?? 0
}

function incrementSockets(userId: number): void {
  activeSockets.set(userId, (activeSockets.get(userId) ?? 0) + 1)
}

function decrementSockets(userId: number): void {
  const current = activeSockets.get(userId) ?? 0
  if (current <= 1) activeSockets.delete(userId)
  else activeSockets.set(userId, current - 1)
}

/** 在原始 socket 上回一个最小 HTTP 响应再销毁；不输出 HTML/IP/令牌/错误文本。 */
function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (!socket.destroyed && socket.writable) {
    try {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    } catch {
      // 客户端已断开：忽略写失败，下面统一销毁。
    }
  }
  socket.destroy()
}

interface UpgradeUser {
  id: number
  username: string
  mustChangePassword: boolean
}

interface UpgradeUserRow {
  id: number
  username: string
  must_change_password: number
}

/**
 * 与 app.ts 的 onRequest 会话钩子同源：读 `ha_session` → `sessions.validate` →
 * users 查行。无法解析时返回 null（按匿名处理）。
 */
function resolveUpgradeUser(
  headers: IncomingMessage['headers'],
  deps: Pick<TenantUpgradeDeps, 'sessions' | 'db'>,
): UpgradeUser | null {
  const token = readCookie(headers.cookie, SESSION_COOKIE)
  if (token === undefined) return null

  const session = deps.sessions.validate(token)
  if (session === null) return null
  // A session that still owes MFA enrollment is not usable for WebSockets.
  if (session.mfaPending) return null

  const row = deps.db
    .prepare('select id, username, must_change_password from users where id = ?')
    .get(session.userId) as UpgradeUserRow | undefined
  if (row === undefined) return null

  return {
    id: row.id,
    username: row.username,
    mustChangePassword: row.must_change_password === 1,
  }
}

interface WsConnection {
  /** 鉴权通过后才赋值；只有 counted 时才参与计数。 */
  userId: number
  counted: boolean
  upgraded: boolean
  released: boolean
  /** 在飞的上游握手请求；升级完成或中止后置空。用于客户端中止时回收上游连接。 */
  proxyReq: ClientRequest | null
  /** 握手超时定时器；升级完成或中止时清除。 */
  handshakeTimer: NodeJS.Timeout | null
}

/**
 * 构造 `server.on('upgrade')` 处理器。测试可直调返回值（`handleUpgrade`），
 * `index.ts` 把它挂到 `app.server` 上。
 */
export function createTenantUpgradeHandler(deps: TenantUpgradeDeps): TenantUpgradeHandler {
  const wsProxy = httpProxy.createProxyServer({
    ws: true,
    changeOrigin: false,
    xfwd: false,
  })

  /** 客户端 socket → 连接状态；proxy 事件只拿到原始 socket，用 WeakMap 关联。 */
  const connections = new WeakMap<Duplex, WsConnection>()

  /** 中止尚未完成的上游握手；升级完成后的连接由 proxySocket 自己的 close/error 处理。 */
  function abortHandshake(conn: WsConnection): void {
    if (conn.upgraded) return
    if (conn.handshakeTimer !== null) {
      clearTimeout(conn.handshakeTimer)
      conn.handshakeTimer = null
    }
    const proxyReq = conn.proxyReq
    conn.proxyReq = null
    if (proxyReq !== null && !proxyReq.destroyed) {
      const upstreamSocket = proxyReq.socket
      proxyReq.setTimeout(0)
      proxyReq.destroy()
      // 显式销毁上游 socket：全局 agent 默认 keep-alive，单靠 destroy() 可能留下池化连接。
      upstreamSocket?.destroy()
    }
  }

  /** close/error 任一先到都只释放一次；计数只减不加。 */
  function release(conn: WsConnection): void {
    if (conn.released) return
    conn.released = true
    // 客户端在握手完成前离开：不能把上游 ClientRequest/socket 留在那里。
    abortHandshake(conn)
    if (conn.counted) {
      conn.counted = false
      decrementSockets(conn.userId)
    }
  }

  // 上游接受升级后：计入活跃连接并刷新 last_active（开启新的空闲窗口）。
  wsProxy.on('proxyReqWs', (proxyReq, _req: IncomingMessage, socket) => {
    const conn = connections.get(socket)
    if (conn === undefined) return
    conn.proxyReq = proxyReq
    // http-proxy 1.18.1 的 ws 流没有 proxyTimeout：上游接受 TCP 却迟迟不完成握手时，
    // 由本模块在超时后销毁上游请求并给客户端回 502，避免半开连接无限累积。
    const timeoutMs = deps.wsHandshakeTimeoutMs ?? DEFAULT_WS_HANDSHAKE_TIMEOUT_MS
    if (timeoutMs > 0) {
      proxyReq.setTimeout(timeoutMs, () => {
        if (!conn.upgraded) proxyReq.destroy()
      })
      const timer = setTimeout(() => {
        if (conn.upgraded || conn.released) return
        conn.handshakeTimer = null
        const upstreamSocket = proxyReq.socket
        conn.proxyReq = null
        proxyReq.setTimeout(0)
        proxyReq.destroy()
        upstreamSocket?.destroy()
        rejectUpgrade(socket, 502, 'Bad Gateway')
        release(conn)
      }, timeoutMs)
      timer.unref()
      conn.handshakeTimer = timer
    }
    proxyReq.once('upgrade', (_proxyRes, proxySocket) => {
      conn.upgraded = true
      conn.proxyReq = null
      if (conn.handshakeTimer !== null) {
        clearTimeout(conn.handshakeTimer)
        conn.handshakeTimer = null
      }
      proxyReq.setTimeout(0)
      // 客户端在 ensure/握手中途已经断开：不要留下一条活跃连接。
      if (conn.released) {
        proxySocket.destroy()
        return
      }
      if (!conn.counted) {
        conn.counted = true
        incrementSockets(conn.userId)
      }
      deps.tenants.markActive(conn.userId)
      // 上游或客户端任一侧结束都要释放，避免计数泄漏。
      proxySocket.on('close', () => release(conn))
      proxySocket.on('error', () => release(conn))
    })
  })

  wsProxy.on('error', (_err: Error, _req: IncomingMessage, res: ServerResponse | Socket) => {
    if (res instanceof ServerResponse) {
      res.destroy()
      return
    }
    const conn = connections.get(res)
    if (conn === undefined) {
      res.destroy()
      return
    }
    // 上游拒绝/连接失败：未升级就回最小 502；已升级则直接销毁。
    if (!conn.upgraded) {
      rejectUpgrade(res, 502, 'Bad Gateway')
    } else {
      res.destroy()
    }
    release(conn)
  })

  return async function handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<boolean> {
    const parsed = parseTenantPath(request.url ?? '')
    // 非 /t/ 入口完全不参与；让其它 upgrade 监听器有机会处理。
    if (parsed === null) return false

    const conn: WsConnection = {
      userId: -1,
      counted: false,
      upgraded: false,
      released: false,
      proxyReq: null,
      handshakeTimer: null,
    }
    connections.set(socket, conn)
    // 握手期间客户端也可能断开（例如等待 ensure 时关掉页面）；处理 error/close 避免计数泄漏。
    socket.on('error', () => {
      release(conn)
      socket.destroy()
    })
    // 客户端半关闭（FIN）时也要彻底结束：升级后的 socket 不再由 http server 托管，
    // 留下半开连接会让进程/服务器关闭一直等待。
    socket.on('end', () => {
      release(conn)
      socket.destroy()
    })
    socket.on('close', () => release(conn))

    const user = resolveUpgradeUser(request.headers, deps)
    if (user === null) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return true
    }

    conn.userId = user.id
    // 管理员也不例外：入口用户名必须与会话用户一致。
    if (user.username !== parsed.username) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return true
    }
    if (user.mustChangePassword) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return true
    }

    let handle: Awaited<ReturnType<TenantService['ensureForUser']>>
    try {
      handle = await deps.tenants.ensureForUser({ id: user.id, username: user.username })
    } catch {
      rejectUpgrade(socket, 503, 'Service Unavailable')
      return true
    }
    if (!isUsable(handle.state, handle.ipAddress)) {
      rejectUpgrade(socket, 503, 'Service Unavailable')
      return true
    }
    // ensure 期间客户端可能已经断开：不要再发起上游连接。
    if (socket.destroyed) {
      release(conn)
      return true
    }

    // 与 HTTP 反代一致：优先用网关缓存的 dsh 会话；缓存没有时采信浏览器带来的
    // dsh Cookie（并纳入缓存）；两者都没有才交换一次。浏览器是否保存这枚 Cookie
    // 不影响 WebSocket 能否建立。
    const containerKey = containerKeyOf(handle, user.id)
    const authority = (request.headers.host ?? '').trim().toLowerCase()
    const cookieName = dshCookieName(authority)
    let wsSessionCookie = getCachedDshCookie(user.id, containerKey)
    if (wsSessionCookie === undefined) {
      const browserCookie = readCookie(request.headers.cookie, cookieName)
      if (browserCookie !== undefined) {
        wsSessionCookie = `${cookieName}=${browserCookie}`
        cacheDshCookie(user.id, containerKey, wsSessionCookie)
      }
    }
    if (wsSessionCookie === undefined) {
      const token = await deps.tenants.launchToken(user.id, user.username).catch(() => null)
      if (token !== null) {
        const exchanged = await exchangeLaunchToken(
          handle.ipAddress,
          deps.tenantPort,
          authority,
          token,
        )
        const raw = exchanged?.setCookies.find((cookie) => cookie.startsWith(DSH_COOKIE_PREFIX))
        if (raw !== undefined) {
          wsSessionCookie = raw.split(';')[0]!.trim()
          cacheDshCookie(user.id, containerKey, wsSessionCookie)
        }
      }
    }

    // 与 HTTP 反代一致：剥前缀、保留尾部查询串；容器永不看到网关 Cookie/认证头。
    request.url = stripReauthFlag(`${parsed.rest ?? '/'}${parsed.search}`)
    stripGatewayCredentials(request.headers)
    if (wsSessionCookie !== undefined) request.headers.cookie = wsSessionCookie

    try {
      wsProxy.ws(request, socket, head, {
        target: `ws://${formatHost(handle.ipAddress)}:${deps.tenantPort}`,
      })
    } catch {
      rejectUpgrade(socket, 502, 'Bad Gateway')
      release(conn)
    }
    return true
  }
}
