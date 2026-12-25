/**
 * 公开 LDAP 登录路由（无会话、无 CSRF）：
 *
 * - POST /api/auth/ldap/login
 *   步骤一 `{ slug, username, password }`
 *   步骤二 `{ slug, challengeToken, code | recoveryCode }`
 *
 * 静态路径（slug 在 body 里）便于在 app.ts 的公开路由/ Cookie 路由集合中
 * 精确登记。两步形状同时出现视为非法请求；所有错误映射成固定码与状态码，
 * 目录侧细节不进入响应。
 */

import type { FastifyInstance } from 'fastify'
import { issueCsrfToken } from './csrf.js'
import { setSessionCookie } from '../auth/session-cookie.js'
import type { ConcurrencyGate } from '../limits/gate.js'
import { withGate } from '../limits/http.js'
import type { LdapAuthService } from '../sso/ldap-service.js'

export interface AuthLdapRouteDeps {
  service: LdapAuthService
  /** 登录口令校验并发闸门：满员返回 503 + Retry-After。 */
  loginGate?: ConcurrencyGate
  cookieSecure: boolean
  sessionTtlSeconds: number
}

function invalidRequest(): { error: 'invalid_request' } {
  return { error: 'invalid_request' }
}

export function registerAuthLdapRoutes(app: FastifyInstance, deps: AuthLdapRouteDeps): void {
  app.post(
    '/api/auth/ldap/login',
    withGate(deps.loginGate, 2, async (request, reply) => {
      const body = request.body as Record<string, unknown> | undefined
      const slug = typeof body?.slug === 'string' ? body.slug : undefined
      if (slug === undefined || slug === '') {
        return reply.code(400).send(invalidRequest())
      }

      const challengeToken =
        typeof body?.challengeToken === 'string' && body.challengeToken !== ''
          ? body.challengeToken
          : undefined
      const hasStepOneFields =
        (body?.username !== undefined && body.username !== null) ||
        (body?.password !== undefined && body.password !== null)
      if (challengeToken !== undefined && hasStepOneFields) {
        // 两步的字段同时出现：不猜调用方意图，直接拒绝。
        return reply.code(400).send(invalidRequest())
      }

      const userAgent =
        typeof request.headers['user-agent'] === 'string'
          ? request.headers['user-agent']
          : undefined

      let result
      if (challengeToken !== undefined) {
        const code =
          typeof body?.code === 'string' && body.code !== '' ? body.code : undefined
        const recoveryCode =
          typeof body?.recoveryCode === 'string' && body.recoveryCode !== ''
            ? body.recoveryCode
            : undefined
        if (code === undefined && recoveryCode === undefined) {
          return reply.code(400).send(invalidRequest())
        }
        result = await deps.service.verify({
          slug,
          challengeToken,
          ...(code === undefined ? {} : { code }),
          ...(recoveryCode === undefined ? {} : { recoveryCode }),
          ip: request.ip,
          ...(userAgent === undefined ? {} : { userAgent }),
        })
      } else {
        const username =
          typeof body?.username === 'string' && body.username !== ''
            ? body.username
            : undefined
        const password =
          typeof body?.password === 'string' ? body.password : undefined
        if (username === undefined || password === undefined) {
          return reply.code(400).send(invalidRequest())
        }
        result = await deps.service.authenticate({
          slug,
          username,
          password,
          ip: request.ip,
          ...(userAgent === undefined ? {} : { userAgent }),
        })
      }

      if (result.kind === 'error') {
        if (result.retryAfterMs !== undefined) {
          void reply.header(
            'retry-after',
            String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))),
          )
        }
        return reply.code(result.status).send({
          error: result.error,
          ...(result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs }),
        })
      }

      if (result.kind === 'mfa') {
        return reply.code(200).send({
          mfaRequired: true,
          challengeToken: result.challengeToken,
          expiresAt: result.expiresAt,
        })
      }

      setSessionCookie(reply, result.token, deps)
      // 登录本身不校验 CSRF，但必须下发 token，后续管理写入才能通过双提交。
      issueCsrfToken(reply, {
        secure: deps.cookieSecure,
        maxAgeSeconds: deps.sessionTtlSeconds,
      })
      if (result.enrollmentRequired) {
        return {
          user: { ...result.user, mfaEnrollmentRequired: true },
          landingPath: result.landingPath,
        }
      }
      return { user: result.user, landingPath: result.landingPath }
    }),
  )
}
