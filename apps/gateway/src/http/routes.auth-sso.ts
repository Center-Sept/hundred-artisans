import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { issueCsrfToken, readCookie } from './csrf.js'
import { setSessionCookie } from '../auth/session-cookie.js'
import type { SlidingWindowLimiter } from '../limits/window.js'
import { SsoError, type SsoErrorCode, type SsoService } from '../sso/service.js'

/**
 * 公开 SSO 路由（无会话、无 CSRF）：
 *
 * - GET /api/auth/sso/providers          登录页用，列出启用的身份源
 * - GET /api/auth/sso/:slug/start        302 到 IdP，写 HttpOnly state cookie
 * - GET /api/auth/sso/:slug/callback     校验 state、换码、建会话、302 落地
 *
 * 失败一律 302 回登录页并带固定 `sso_error` 码，绝不把 IdP 返回的错误文本、
 * code/token/state 展示给浏览器。start/callback 额外按 IP 限流，避免匿名
 * 端点被用来放大出站请求。
 */

export const SSO_STATE_COOKIE = 'ha_sso_state'
const SSO_STATE_COOKIE_PATH = '/api/auth/sso'
const REDIRECT_MAX_LENGTH = 512
const HOST_PATTERN = /^[A-Za-z0-9.:[\]-]+$/

export interface AuthSsoRouteDeps {
  service: SsoService
  limiter: SlidingWindowLimiter
  cookieSecure: boolean
  sessionTtlSeconds: number
  /** 网关公开基址（TENANT_PUBLIC_BASE_URL）；为空时用请求的协议 + Host。 */
  publicBaseUrl?: string
}

interface StartQuery {
  redirect?: string
}

interface CallbackQuery {
  code?: string
  state?: string
  error?: string
  error_description?: string
}

/** 只接受站内绝对路径；`//host`、`..` 段与 CRLF 一律丢弃（开放重定向/穿越防护）。 */
export function sanitizeRedirect(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw === '' || raw.length > REDIRECT_MAX_LENGTH) return null
  if (!raw.startsWith('/') || raw.startsWith('//')) return null
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return null
  // 查询串已百分号解码一次；再解一层并拒绝任何 `..` 路径段，
  // 防 `%2e%2e` 与编码斜杠组成的穿越。
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return null
  }
  if (/[\u0000-\u001f\u007f\\]/.test(decoded)) return null
  if (decoded.split(/[/?#]/).some((segment) => segment === '..')) return null
  return raw
}

function firstString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function publicBase(deps: AuthSsoRouteDeps): string {
  return (deps.publicBaseUrl ?? '').replace(/\/+$/, '')
}

/**
 * redirect_uri 必须与实际访问的公开地址一致（IdP 侧注册值）。部署配了
 * TENANT_PUBLIC_BASE_URL 时以它为准，避免 Host 头影响回调地址。
 */
function callbackUrl(
  request: FastifyRequest,
  deps: AuthSsoRouteDeps,
  slug: string,
): string | null {
  const base = publicBase(deps)
  const host =
    base !== ''
      ? base
      : (() => {
          const header = request.headers.host
          if (typeof header !== 'string' || !HOST_PATTERN.test(header)) return null
          return `${request.protocol}://${header}`
        })()
  if (host === null) return null
  return `${host}/api/auth/sso/${encodeURIComponent(slug)}/callback`
}

function loginErrorUrl(
  deps: AuthSsoRouteDeps,
  error: SsoErrorCode,
  redirectPath: string | null,
): string {
  const params = new URLSearchParams({ sso_error: error })
  if (redirectPath !== null) params.set('redirect', redirectPath)
  return `${publicBase(deps)}/login?${params.toString()}`
}

function redirect(reply: FastifyReply, location: string): FastifyReply {
  return reply.code(302).header('location', location).header('cache-control', 'no-store').send()
}

/** 命中则返回 true；被拒时写 429 + Retry-After 并返回 false。 */
function allowRequest(
  limiter: SlidingWindowLimiter,
  request: FastifyRequest,
  reply: FastifyReply,
  kind: 'start' | 'callback',
): boolean {
  const decision = limiter.hit(`sso-${kind}|${request.ip}`)
  if (decision.allowed) return true
  reply
    .header('retry-after', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))))
    .code(429)
    .send({ error: 'rate_limited' })
  return false
}

export function registerAuthSsoRoutes(app: FastifyInstance, deps: AuthSsoRouteDeps): void {
  app.get('/api/auth/sso/providers', async (_request, reply) => {
    return reply.send(deps.service.providers())
  })

  app.get<{ Params: { slug: string }; Querystring: StartQuery }>(
    '/api/auth/sso/:slug/start',
    async (request, reply) => {
      if (!allowRequest(deps.limiter, request, reply, 'start')) return
      const slug = request.params.slug
      const redirectPath = sanitizeRedirect(request.query.redirect)
      const redirectUri = callbackUrl(request, deps, slug)
      if (redirectUri === null) {
        return reply.code(400).send({ error: 'invalid_host' })
      }
      try {
        const result = await deps.service.begin({ slug, redirectPath, callbackUrl: redirectUri })
        reply.setCookie(SSO_STATE_COOKIE, result.stateCookie.value, {
          path: SSO_STATE_COOKIE_PATH,
          httpOnly: true,
          sameSite: 'lax',
          secure: deps.cookieSecure,
          maxAge: result.stateCookie.maxAgeSeconds,
        })
        return redirect(reply, result.authorizeUrl)
      } catch (error) {
        if (error instanceof SsoError && error.code === 'sso_provider_not_found') {
          return reply.code(404).send({ error: 'not_found' })
        }
        return redirect(reply, loginErrorUrl(deps, 'sso_unavailable', redirectPath))
      }
    },
  )

  app.get<{ Params: { slug: string }; Querystring: CallbackQuery }>(
    '/api/auth/sso/:slug/callback',
    async (request, reply) => {
      if (!allowRequest(deps.limiter, request, reply, 'callback')) return
      // state cookie 只用一次：无论成功失败都清掉。
      reply.clearCookie(SSO_STATE_COOKIE, { path: SSO_STATE_COOKIE_PATH })

      const slug = request.params.slug
      const query = request.query
      if (firstString(query.error) !== undefined) {
        return redirect(reply, loginErrorUrl(deps, 'sso_denied', null))
      }
      const redirectUri = callbackUrl(request, deps, slug)
      if (redirectUri === null) {
        return reply.code(400).send({ error: 'invalid_host' })
      }

      const result = await deps.service.complete({
        slug,
        code: firstString(query.code),
        state: firstString(query.state),
        stateCookie: readCookie(request.headers.cookie, SSO_STATE_COOKIE),
        callbackUrl: redirectUri,
        ip: request.ip,
        userAgent: typeof request.headers['user-agent'] === 'string'
          ? request.headers['user-agent']
          : undefined,
      })

      if (result.kind === 'error') {
        return redirect(reply, loginErrorUrl(deps, result.error, result.redirectPath))
      }

      setSessionCookie(reply, result.token, {
        cookieSecure: deps.cookieSecure,
        sessionTtlSeconds: deps.sessionTtlSeconds,
      })
      issueCsrfToken(reply, {
        secure: deps.cookieSecure,
        maxAgeSeconds: deps.sessionTtlSeconds,
      })
      return redirect(reply, result.landingPath)
    },
  )
}
