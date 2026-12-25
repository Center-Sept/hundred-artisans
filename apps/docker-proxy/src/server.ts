import { createHash, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import { isAllowed } from './allowlist.js'
import {
  validateArchivePath,
  validateCreateBody,
  validateNetworkCreateBody,
  validateNetworkRequestBody,
  validateVolumeCreateBody,
} from './validation.js'

export interface ProxyConfig {
  /** Docker daemon 的 unix socket 路径。 */
  readonly socketPath: string
  /** 网关持有的共享令牌；请求头 `x-docker-proxy-token` 必须与其一致。 */
  readonly token: string
  readonly port: number
  /** 监听地址，默认由 index.ts 取 127.0.0.1。 */
  readonly host: string
  /** 允许接入租户网络的网关容器名，默认 `hundred-artisans-gateway`。 */
  readonly gatewayContainer?: string
  /**
   * 唯一放行的共享知识库只读挂载（`<宿主路径>:/home/artisan/knowledge:ro`）。
   * 由运维经 `DOCKER_PROXY_KNOWLEDGE_MOUNT` 配置；未配置时任何宿主路径挂载都被拒绝。
   */
  readonly knowledgeBind?: string
  /** 上游空闲超时（毫秒），默认 30 秒。 */
  readonly upstreamTimeoutMs?: number
}

/**
 * 规范化后的请求目标。
 *
 * `pathname` 已剥离 `/v1.4x` 版本前缀；白名单校验、写请求体校验分发、实际转发都只使用这一个值，
 * 绝不再从 `req.url` 重新派生。
 */
export interface RequestTarget {
  readonly pathname: string
  readonly search: string
}

const TOKEN_HEADER = 'x-docker-proxy-token'
const DEFAULT_GATEWAY_CONTAINER = 'hundred-artisans-gateway'
const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000
const MAX_BODY_BYTES = 1024 * 1024

/** 逐跳首部（RFC 7230 §6.1）：不跨代理转发，交给各自的连接处理。 */
const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/**
 * 原始请求目标里不允许出现的形态：反斜杠、控制字符，以及编码后的点/斜杠/反斜杠/NUL/控制字符。
 * 这些字符会让 URL 解析结果与实际转发的字节产生差异（校验/转发差异攻击）。
 *
 * 注意：该检查作用于整个请求目标，**包括查询串**（因此查询值里也不能出现 `%2f`、`..` 等形态）。
 * 当前所有白名单接口都不需要这类查询值。
 */
const FORBIDDEN_TARGET = /\\|[\u0000-\u001f\u007f]|%(?:2e|2f|5c|00|0[0-9a-f]|1[0-9a-f]|7f)/i

/** Docker Engine 的 API 版本前缀；只在 parseRequestTarget 里剥离一次。 */
const API_VERSION_PREFIX = /^\/v1\.[0-9]{1,2}(?=\/)/

/** 需要走写请求体校验分支的 HTTP 方法。 */
const WRITE_METHODS: ReadonlySet<string> = new Set(['POST', 'DELETE', 'PUT', 'PATCH'])

/** 容器 archive 路由；容器名范围已由 allowlist 收紧，这里只识别接口。 */
const ARCHIVE_ROUTE = /^\/containers\/[^/]+\/archive$/

/**
 * 用校验通过的 `path` 重建转发目标，绝不转发原始查询串。
 *
 * `validateArchivePath` 检查的是解码后的值；转发重新编码后唯一的 `path` 参数，
 * 保证「校验的那份」和「转发的那份」是同一个值（Docker 侧会正常解码）。
 */
function archiveTarget(target: RequestTarget, path: string): RequestTarget {
  return { pathname: target.pathname, search: `?path=${encodeURIComponent(path)}` }
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/**
 * 常量时间比较令牌。两侧都先哈希成定长摘要，因此长度不同也走同样的比较路径，
 * 不会通过耗时泄露令牌长度或前缀。
 */
export function tokenMatches(provided: string, expected: string): boolean {
  return timingSafeEqual(sha256(provided), sha256(expected))
}

/**
 * 解析并规范化请求目标。
 *
 * 只接受 origin-form（单个 `/` 开头）；拒绝 `//host`、反斜杠、控制字符、编码后的分隔符/点、
 * 任何 `..` 段和 fragment。返回的 `pathname + search` 就是校验与转发共用的唯一目标。
 */
export function parseRequestTarget(rawUrl: string): RequestTarget | null {
  if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) return null
  if (FORBIDDEN_TARGET.test(rawUrl)) return null

  const queryIndex = rawUrl.indexOf('?')
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex)
  if (rawPath.includes('..')) return null

  let url: URL
  try {
    url = new URL(rawUrl, 'http://docker-proxy.invalid')
  } catch {
    return null
  }

  if (url.hash !== '') return null

  // 唯一一次剥离版本前缀；之后所有判断与转发都用这个规范路径（无前缀的路径同样是合法 Docker API）。
  const pathname = url.pathname.replace(API_VERSION_PREFIX, '')
  if (!pathname.startsWith('/') || pathname.startsWith('//') || pathname.includes('..')) return null

  return { pathname, search: url.search }
}

function sendJson(res: ServerResponse, status: number, message: string): void {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify({ message })
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * 复制可转发的首部：
 * - 去掉代理令牌本身、逐跳首部，以及 `Connection` 头里点名的首部；
 * - 去掉 `authorization`、`cookie` 和所有 `proxy-*`，这些凭据没有理由进入 Docker socket。
 */
function forwardableHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const nominated = new Set<string>()
  const connection = headers.connection
  const connectionValues = Array.isArray(connection) ? connection : connection === undefined ? [] : [connection]
  for (const value of connectionValues) {
    for (const token of value.split(',')) {
      const trimmed = token.trim().toLowerCase()
      if (trimmed !== '') nominated.add(trimmed)
    }
  }

  const out: OutgoingHttpHeaders = {}
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase()
    if (lower === TOKEN_HEADER) continue
    if (HOP_BY_HOP_HEADERS.has(lower) || nominated.has(lower)) continue
    if (lower === 'authorization' || lower === 'cookie') continue
    if (lower.startsWith('proxy-')) continue
    out[name] = value
  }
  return out
}

/** 只记录错误码，绝不记录请求头、令牌或响应内容。 */
function logUpstreamError(err: unknown): void {
  const code =
    typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : 'unknown'
  process.stderr.write(`docker-proxy: upstream error ${code}\n`)
}

/**
 * 读取请求体（仅用于需要校验的写接口），超过上限返回 null。
 *
 * 超限后调用 `req.resume()` 继续排空客户端请求体（避免连接卡住），响应为 413。
 * 注意：没有单独设置客户端请求体截止时间，依赖 Node HTTP server 自身的 requestTimeout；
 * 慢速上传会占用连接直到超时。
 */
function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const settle = (value: string | null): void => {
      if (settled) return
      settled = true
      resolve(value)
    }

    req.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        settle(null)
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      settle(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', () => {
      settle(null)
    })
  })
}

/** 解析 `content-length`；缺失、重复或非十进制整数返回 null（archive 上传据此 fail-closed）。 */
function parseContentLength(value: string | string[] | undefined): number | null {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

/**
 * 转发到 Docker socket。
 *
 * @param body 传入时使用重新序列化后的请求体（写接口校验后）；否则流式转发原始请求体。
 * @param contentType 传入时覆盖转发首部的 `content-type`（archive 固定为 `application/x-tar`）。
 */
function proxyToUpstream(
  config: ProxyConfig,
  req: IncomingMessage,
  res: ServerResponse,
  target: RequestTarget,
  body?: string,
  contentType?: string,
): void {
  const headers = forwardableHeaders(req.headers)
  if (contentType !== undefined) {
    headers['content-type'] = contentType
    // 字节原样转发：客户端声明的编码/语言不再成立，不能带给上游。
    delete headers['content-encoding']
    delete headers['content-language']
  }
  if (body !== undefined) {
    // 请求体已被重新序列化，原编码/语言首部不再成立，必须去掉。
    headers['content-type'] = 'application/json'
    headers['content-length'] = Buffer.byteLength(body)
    delete headers['transfer-encoding']
    delete headers['content-encoding']
    delete headers['content-language']
  }

  let upstream: http.ClientRequest
  try {
    upstream = http.request(
      {
        socketPath: config.socketPath,
        method: req.method,
        // 转发校验过的同一份 pathname + search，绝不使用原始 req.url。
        path: target.pathname + target.search,
        headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, forwardableHeaders(upstreamRes.headers))
        upstreamRes.on('error', () => {
          res.destroy()
        })
        upstreamRes.pipe(res)
      },
    )
  } catch (err) {
    logUpstreamError(err)
    sendJson(res, 502, 'bad gateway')
    return
  }

  upstream.setTimeout(config.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS, () => {
    const timeoutError: NodeJS.ErrnoException = new Error('upstream timeout')
    timeoutError.code = 'ETIMEDOUT'
    upstream.destroy(timeoutError)
  })

  upstream.on('error', (err) => {
    logUpstreamError(err)
    if (res.headersSent) {
      res.destroy()
      return
    }
    sendJson(res, 502, 'bad gateway')
  })

  // 客户端提前断开时中止上游请求，避免上游继续写一个已关闭的连接。
  res.on('close', () => {
    if (!res.writableEnded) upstream.destroy()
  })
  req.on('error', () => {
    upstream.destroy()
  })

  if (body !== undefined) upstream.end(body)
  else req.pipe(upstream)
}

type WriteKind =
  | 'container-create'
  | 'network-create'
  | 'volume-create'
  | 'network-connect'
  | 'archive'
  | 'lifecycle'

/**
 * 写方法的校验分支分类。返回 null 表示「白名单里有、但没有校验分支的写请求」，
 * 调用方必须 fail-closed 拒绝，避免将来新增写接口时漏掉请求体校验。
 */
export function classifyWrite(method: string, pathname: string): WriteKind | null {
  if (method === 'POST') {
    if (pathname === '/containers/create') return 'container-create'
    if (pathname === '/networks/create') return 'network-create'
    if (pathname === '/volumes/create') return 'volume-create'
    if (/^\/networks\/[^/]+\/(?:connect|disconnect)$/.test(pathname)) return 'network-connect'
    // 生命周期操作无请求体需要校验。
    if (/^\/containers\/[^/]+\/(?:start|stop|kill)$/.test(pathname)) return 'lifecycle'
    return null
  }
  if (method === 'PUT') {
    // archive 上传：请求体是 tar 字节流，校验 path 查询参数而非 JSON。
    if (ARCHIVE_ROUTE.test(pathname)) return 'archive'
    return null
  }
  if (method === 'DELETE') {
    if (/^\/containers\/[^/]+$/.test(pathname)) return 'lifecycle'
    if (/^\/networks\/[^/]+$/.test(pathname)) return 'lifecycle'
    if (/^\/volumes\/[^/]+$/.test(pathname)) return 'lifecycle'
    return null
  }
  return null
}

async function handleRequest(config: ProxyConfig, req: IncomingMessage, res: ServerResponse): Promise<void> {
  // 先校验令牌，再校验白名单：未认证的请求连路径判断都不做。
  const provided = req.headers[TOKEN_HEADER]
  if (Array.isArray(provided) || typeof provided !== 'string' || !tokenMatches(provided, config.token)) {
    sendJson(res, 401, 'unauthorized')
    return
  }

  const method = req.method ?? ''
  const target = parseRequestTarget(req.url ?? '')
  if (target === null || !isAllowed(method, target.pathname)) {
    sendJson(res, 403, 'forbidden')
    return
  }

  // GET archive：只允许读取网关需要回填的托管凭据文件，响应字节原样回传。
  if (method === 'GET' && ARCHIVE_ROUTE.test(target.pathname)) {
    const result = validateArchivePath('GET', new URLSearchParams(target.search), null)
    if (!result.ok) {
      sendJson(res, 403, 'forbidden')
      return
    }
    proxyToUpstream(config, req, res, archiveTarget(target, result.path))
    return
  }

  if (WRITE_METHODS.has(method)) {
    const kind = classifyWrite(method, target.pathname)
    if (kind === null) {
      // fail-closed：白名单允许、但没有对应校验分支的写请求不得转发。
      sendJson(res, 403, 'forbidden')
      return
    }

    if (kind === 'lifecycle') {
      proxyToUpstream(config, req, res, target)
      return
    }

    if (kind === 'archive') {
      const contentLength = parseContentLength(req.headers['content-length'])
      const result = validateArchivePath('PUT', new URLSearchParams(target.search), contentLength)
      if (!result.ok) {
        sendJson(res, 403, 'forbidden')
        return
      }
      // tar 字节流原样转发；不读入内存，长度已由 content-length 限制在 1 MiB 内。
      proxyToUpstream(config, req, res, archiveTarget(target, result.path), undefined, 'application/x-tar')
      return
    }

    const rawBody = await readBody(req, MAX_BODY_BYTES)
    if (rawBody === null) {
      sendJson(res, 413, 'payload too large')
      return
    }

    const gatewayContainer = config.gatewayContainer ?? DEFAULT_GATEWAY_CONTAINER
    switch (kind) {
      case 'container-create': {
        const name = new URLSearchParams(target.search).get('name')
        const result = validateCreateBody(
          rawBody,
          name,
          config.knowledgeBind === undefined ? [] : [config.knowledgeBind],
        )
        if (!result.ok) {
          sendJson(res, 403, 'forbidden')
          return
        }
        proxyToUpstream(config, req, res, target, result.body)
        return
      }
      case 'network-create': {
        const result = validateNetworkCreateBody(rawBody)
        if (!result.ok) {
          sendJson(res, 403, 'forbidden')
          return
        }
        proxyToUpstream(config, req, res, target, result.body)
        return
      }
      case 'volume-create': {
        const result = validateVolumeCreateBody(rawBody)
        if (!result.ok) {
          sendJson(res, 403, 'forbidden')
          return
        }
        proxyToUpstream(config, req, res, target, result.body)
        return
      }
      case 'network-connect': {
        const result = validateNetworkRequestBody(rawBody, gatewayContainer)
        if (!result.ok) {
          sendJson(res, 403, 'forbidden')
          return
        }
        proxyToUpstream(config, req, res, target, result.body)
        return
      }
    }
    // classifyWrite 已排除 lifecycle/archive，switch 覆盖其余全部取值；到这里说明分类逻辑被改坏，fail-closed。
    sendJson(res, 403, 'forbidden')
    return
  }

  proxyToUpstream(config, req, res, target)
}

/** 创建代理 HTTP 服务（尚未监听）。监听参数由调用方决定，便于测试用临时端口。 */
export function createProxyServer(config: ProxyConfig): http.Server {
  return http.createServer((req, res) => {
    handleRequest(config, req, res).catch(() => {
      sendJson(res, 500, 'internal error')
    })
  })
}
