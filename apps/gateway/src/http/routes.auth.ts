import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Database } from 'better-sqlite3'
import type { UserStatus, UserSummary } from '@hundred-artisans/shared'
import type { SessionStore } from '../auth/sessions.js'
import type { LoginRateLimiter } from '../auth/rate-limit.js'
import type { MetricsRegistry } from '../metrics.js'
import type { AuditLog } from '../audit.js'
import type { MfaRequirement } from '../config.js'
import {
  MfaAlreadyEnabledError,
  MfaInvalidCodeError,
  MfaNotPendingError,
  type MfaStore,
} from '../auth/mfa.js'
import {
  PasswordPolicyError,
  assertPasswordPolicy,
  hashPassword,
  verifyPassword,
} from '../auth/password.js'
import { CSRF_COOKIE, csrfPreHandler, issueCsrfToken, readCookie } from './csrf.js'
import type { ConcurrencyGate } from '../limits/gate.js'
import { withGate } from '../limits/http.js'
import { SESSION_COOKIE, setSessionCookie } from '../auth/session-cookie.js'

// 兼容既有导入（app.ts / tenant-proxy / 测试）：cookie 名与写入函数已抽到
// auth/session-cookie.ts，SSO 回调与密码登录共用同一组 flags。
export { SESSION_COOKIE }

/**
 * Fixed argon2 hash used to burn the same verification time for unknown
 * usernames as for known ones, so login latency does not reveal whether an
 * account exists. Generated once at module load.
 */
const DUMMY_PASSWORD_HASH = hashPassword('hundred-artisans-dummy-password-')

export interface AuthRouteDeps {
  db: Database
  sessions: SessionStore
  rateLimiter: LoginRateLimiter
  /** 登录口令校验并发闸门：满员时返回 503 + Retry-After（防 argon2 CPU 被打满）。 */
  loginGate?: ConcurrencyGate
  metrics?: MetricsRegistry
  now: () => Date
  cookieSecure: boolean
  sessionTtlSeconds: number
  /** TOTP MFA store; omitted only by tests that do not exercise MFA. */
  mfa?: MfaStore
  audit?: AuditLog
  /** Deployment-wide MFA requirement; defaults to off. */
  mfaRequired?: MfaRequirement
}

interface UserRow {
  id: number
  username: string
  display_name: string
  role_id: number
  status: UserStatus
  must_change_password: number
  password_hash: string
  role_kind: string | null
}

/**
 * Auth reads the role kind alongside the user row so the login page can pick
 * the landing page (admin console vs. the user's own workspace) without an
 * extra request.
 */
const USER_SELECT = `select u.id, u.username, u.display_name, u.role_id, u.status,
       u.must_change_password, u.password_hash, r.kind as role_kind
  from users u left join roles r on r.id = u.role_id`

function toSummary(row: UserRow): UserSummary {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    roleId: row.role_id,
    status: row.status,
    mustChangePassword: row.must_change_password === 1,
    isAdmin: row.role_kind === 'admin',
  }
}

type LoginResult =
  | 'success'
  | 'invalid'
  | 'disabled'
  | 'rate_limited'
  | 'mfa_required'
  | 'mfa_failed'

/** Registers /api/auth/*: login (incl. MFA), logout, me, password, sessions, MFA management. */
export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): void {
  const { db, sessions, rateLimiter, now } = deps
  const mfaRequirement = deps.mfaRequired ?? 'off'

  function recordLogin(result: LoginResult): void {
    deps.metrics?.inc('ha_login_attempts_total', 'Login attempts by result', { result })
  }

  function auditAuth(
    kind: string,
    actorId: number | null,
    target: string | undefined,
    detail: Record<string, unknown>,
  ): void {
    // detail never carries passwords, TOTP secrets or codes.
    deps.audit?.record({ kind, actorId, target, detail })
  }

  /** Whether the deployment requires MFA for this account's role. */
  function mfaRequirementFor(row: UserRow): boolean {
    if (mfaRequirement === 'all') return true
    return mfaRequirement === 'admins' && row.role_kind === 'admin'
  }

  function mfaEnabledFor(userId: number): boolean {
    return deps.mfa !== undefined && deps.mfa.available && deps.mfa.isEnabled(userId)
  }

  /** Same-origin guard for browser form posts (Origin, then Sec-Fetch-Site). */
  function sameOrigin(request: FastifyRequest): boolean {
    const origin = request.headers.origin
    if (typeof origin === 'string') {
      try {
        return new URL(origin).host === (request.headers.host ?? '')
      } catch {
        return false
      }
    }
    const site = request.headers['sec-fetch-site']
    if (typeof site === 'string') return site !== 'cross-site'
    return true
  }

  function revokeSession(request: FastifyRequest): void {
    const token = readCookie(request.headers.cookie, SESSION_COOKIE)
    if (token !== undefined && token !== '') {
      sessions.revoke(token)
    }
  }

  function sessionToken(request: FastifyRequest): string | undefined {
    return readCookie(request.headers.cookie, SESSION_COOKIE)
  }

  app.post(
    '/api/auth/login',
    withGate(deps.loginGate, 2, async (request, reply) => {
    const body = request.body as { username?: unknown; password?: unknown } | undefined
    const username = typeof body?.username === 'string' ? body.username : undefined
    const password = typeof body?.password === 'string' ? body.password : undefined
    if (username === undefined || password === undefined) {
      recordLogin('invalid')
      auditAuth('auth.login.failed', null, undefined, { reason: 'invalid_request' })
      return reply.code(401).send({ error: 'invalid_credentials' })
    }

    // Throttle per username+IP before doing any password work so a locked key
    // cannot be used to keep burning argon2 cycles. `attempt` records the
    // failure synchronously, so parallel requests cannot all slip under the
    // limit while the first one is still awaiting verification. Username
    // casing/whitespace is normalized so variants cannot mint fresh keys.
    const rateKey = `${username.trim().toLowerCase()}|${request.ip}`
    const rate = rateLimiter.attempt(rateKey)
    if (!rate.allowed) {
      recordLogin('rate_limited')
      auditAuth('auth.login.failed', null, username, { reason: 'rate_limited' })
      return reply
        .header('retry-after', String(Math.max(1, Math.ceil(rate.retryAfterMs / 1000))))
        .code(429)
        .send({ error: 'too_many_attempts', retryAfterMs: rate.retryAfterMs })
    }

    const row = db
      .prepare(`${USER_SELECT} where u.username = ?`)
      .get(username) as UserRow | undefined

    // Always verify a hash, including for unknown users, so response latency
    // does not reveal whether the username exists. A malformed stored hash
    // makes verifyPassword throw; treat that exactly like a wrong password.
    const hash = row?.password_hash ?? (await DUMMY_PASSWORD_HASH)
    let valid = false
    try {
      valid = await verifyPassword(hash, password)
    } catch {
      valid = false
    }
    if (row === undefined || !valid) {
      recordLogin('invalid')
      auditAuth('auth.login.failed', null, username, { reason: 'invalid_credentials' })
      return reply.code(401).send({ error: 'invalid_credentials' })
    }

    // A correct password proves the credentials, so a disabled account is not
    // counted as a failed attempt here.
    rateLimiter.reset(rateKey)

    // Only after the password checks out may the caller learn the account is disabled.
    if (row.status === 'disabled') {
      recordLogin('disabled')
      auditAuth('auth.login.failed', row.id, row.username, { reason: 'disabled' })
      return reply.code(403).send({ error: 'disabled' })
    }

    // A confirmed TOTP factor short-circuits the login: the password alone only
    // earns a five-minute, single-use challenge; no session exists yet.
    if (mfaEnabledFor(row.id)) {
      const challenge = deps.mfa!.createChallenge(row.id, request.ip)
      recordLogin('mfa_required')
      return reply.code(200).send({
        mfaRequired: true,
        challengeToken: challenge.token,
        expiresAt: challenge.expiresAt,
      })
    }

    // The deployment requires MFA but this account has not enrolled: the
    // session it receives can only reach the MFA-enrollment endpoints.
    const enrollmentRequired = mfaRequirementFor(row) && deps.mfa?.available === true
    const token = sessions.create(
      row.id,
      { ip: request.ip, userAgent: request.headers['user-agent'] },
      { mfaPending: enrollmentRequired },
    )
    db.prepare('update users set last_login_at = ? where id = ?').run(now().toISOString(), row.id)
    setSessionCookie(reply, token, deps)
    // Login never checks CSRF, but must hand the client a token so later
    // admin writes can satisfy the double-submit guard.
    issueCsrfToken(reply, {
      secure: deps.cookieSecure,
      maxAgeSeconds: deps.sessionTtlSeconds,
    })
    recordLogin('success')
    auditAuth('auth.login', row.id, row.username, {
      mfa: enrollmentRequired ? 'enrollment_pending' : 'none',
    })
    if (enrollmentRequired) {
      return { user: { ...toSummary(row), mfaEnrollmentRequired: true } }
    }
    return { user: toSummary(row) }
    }),
  )

  /**
   * Second login step: exchanges the challenge for a session after a valid TOTP
   * code or one unused recovery code. Public route (no session cookie yet).
   */
  app.post('/api/auth/mfa/verify', async (request, reply) => {
    const mfa = deps.mfa
    if (mfa === undefined || !mfa.available) {
      return reply.code(503).send({ error: 'mfa_unavailable' })
    }

    const body = request.body as
      | { challengeToken?: unknown; code?: unknown; recoveryCode?: unknown }
      | undefined
    const challengeToken =
      typeof body?.challengeToken === 'string' ? body.challengeToken : undefined
    const code = typeof body?.code === 'string' ? body.code : undefined
    const recoveryCode =
      typeof body?.recoveryCode === 'string' ? body.recoveryCode : undefined
    if (challengeToken === undefined || (code === undefined && recoveryCode === undefined)) {
      return reply.code(400).send({ error: 'invalid_request' })
    }

    const result = mfa.attemptChallenge(
      challengeToken,
      request.ip,
      (userId) =>
        code !== undefined
          ? mfa.verifyLoginCode(userId, code)
          : mfa.verifyRecoveryCode(userId, recoveryCode!),
      // LDAP 登录签发的挑战不能从这个入口兑换（method/provider 双向绑定）。
      { method: 'password' },
    )
    if (!result.ok || result.userId === undefined) {
      recordLogin('mfa_failed')
      auditAuth('auth.login.failed', null, undefined, {
        reason: 'mfa_invalid',
        method: code !== undefined ? 'totp' : 'recovery_code',
      })
      return reply.code(401).send({ error: 'invalid_code' })
    }

    const row = db
      .prepare(`${USER_SELECT} where u.id = ?`)
      .get(result.userId) as UserRow | undefined
    if (row === undefined || row.status !== 'active') {
      return reply.code(401).send({ error: 'invalid_credentials' })
    }

    const token = sessions.create(row.id, {
      ip: request.ip,
      userAgent: request.headers['user-agent'],
    })
    db.prepare('update users set last_login_at = ? where id = ?').run(now().toISOString(), row.id)
    setSessionCookie(reply, token, deps)
    issueCsrfToken(reply, {
      secure: deps.cookieSecure,
      maxAgeSeconds: deps.sessionTtlSeconds,
    })
    recordLogin('success')
    auditAuth('auth.login', row.id, row.username, {
      mfa: code !== undefined ? 'totp' : 'recovery_code',
    })
    return { user: toSummary(row) }
  })

  app.post('/api/auth/logout', async (request, reply) => {
    revokeSession(request)
    reply.clearCookie(SESSION_COOKIE, { path: '/' })
    reply.clearCookie(CSRF_COOKIE, { path: '/' })
    return reply.code(204).send()
  })

  /**
   * 浏览器导航式退出：租户工作区（dsh 自身界面）没有退出入口，网关在它的页面里
   * 注入一个表单按钮，提交到这里。清会话后 302 回登录页，无需 JS。
   *
   * 只接受 POST 且要求同源：登出也是状态变更，不能被第三方页面用一张图片或链接
   * 触发（cross-site logout）。表单提交的 Origin 由浏览器自动带上。
   */
  app.post('/logout', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!sameOrigin(request)) {
      return reply.code(403).send({ error: 'forbidden' })
    }
    revokeSession(request)
    reply.clearCookie(SESSION_COOKIE, { path: '/' })
    reply.clearCookie(CSRF_COOKIE, { path: '/' })
    return reply
      .code(302)
      .headers({ location: '/login', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
      .send()
  })

  app.get('/api/auth/me', async (request, reply) => {
    if (request.user === null) {
      return reply.code(401).send({ error: 'unauthorized' })
    }
    const row = db
      .prepare(`${USER_SELECT} where u.id = ?`)
      .get(request.user.id) as UserRow | undefined
    if (row === undefined) {
      return reply.code(401).send({ error: 'unauthorized' })
    }
    if (request.user.mfaPending) {
      return { user: { ...toSummary(row), mfaEnrollmentRequired: true } }
    }
    return { user: toSummary(row) }
  })

  app.post('/api/auth/change-password', async (request, reply) => {
    const user = request.user
    if (user === null) {
      return reply.code(401).send({ error: 'unauthorized' })
    }

    const body = request.body as { oldPassword?: unknown; newPassword?: unknown } | undefined
    const oldPassword = typeof body?.oldPassword === 'string' ? body.oldPassword : undefined
    const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : undefined
    if (oldPassword === undefined || newPassword === undefined) {
      return reply.code(400).send({ error: 'invalid_request' })
    }

    const row = db
      .prepare(`${USER_SELECT} where u.id = ?`)
      .get(user.id) as UserRow | undefined
    if (row === undefined) {
      return reply.code(401).send({ error: 'unauthorized' })
    }

    let oldValid = false
    try {
      oldValid = await verifyPassword(row.password_hash, oldPassword)
    } catch {
      oldValid = false
    }
    if (!oldValid) {
      return reply.code(401).send({ error: 'invalid_credentials' })
    }

    try {
      assertPasswordPolicy(newPassword)
    } catch (error) {
      if (error instanceof PasswordPolicyError) {
        return reply.code(400).send({ error: 'password_policy' })
      }
      throw error
    }

    const newHash = await hashPassword(newPassword)
    db.prepare('update users set password_hash = ?, must_change_password = 0 where id = ?').run(
      newHash,
      user.id,
    )

    // Revoke every existing session (including the caller's) and hand the
    // caller a fresh one so other devices are logged out immediately. A pending
    // MFA session stays pending — changing the password must not skip enrollment.
    sessions.revokeAllForUser(user.id)
    const token = sessions.create(
      user.id,
      { ip: request.ip, userAgent: request.headers['user-agent'] },
      { mfaPending: user.mfaPending },
    )
    setSessionCookie(reply, token, deps)

    return {
      user: {
        id: row.id,
        username: row.username,
        displayName: row.display_name,
        roleId: row.role_id,
        status: row.status,
        mustChangePassword: false,
        isAdmin: row.role_kind === 'admin',
        ...(user.mfaPending ? { mfaEnrollmentRequired: true } : {}),
      } satisfies UserSummary,
    }
  })

  // ---------- MFA management (authenticated, CSRF-protected) ----------

  function requireMfaStore(reply: FastifyReply): MfaStore | null {
    const mfa = deps.mfa
    if (mfa === undefined || !mfa.available) {
      reply.code(503).send({ error: 'mfa_unavailable' })
      return null
    }
    return mfa
  }

  app.get('/api/auth/mfa', async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })
    const row = db
      .prepare(`${USER_SELECT} where u.id = ?`)
      .get(user.id) as UserRow | undefined
    if (row === undefined) return reply.code(401).send({ error: 'unauthorized' })

    const mfa = deps.mfa
    const available = mfa !== undefined && mfa.available
    const status = available
      ? mfa!.status(user.id)
      : { enabled: false, confirmedAt: null, recoveryCodesRemaining: 0 }
    return {
      available,
      enabled: status.enabled,
      confirmedAt: status.confirmedAt,
      recoveryCodesRemaining: status.recoveryCodesRemaining,
      required: mfaRequirementFor(row),
    }
  })

  app.post('/api/auth/mfa/enroll', { preHandler: csrfPreHandler }, async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })
    const mfa = requireMfaStore(reply)
    if (mfa === null) return

    try {
      const enrollment = mfa.beginEnrollment(user.id, user.username)
      auditAuth('auth.mfa.enroll', user.id, user.username, {})
      return { secret: enrollment.secret, otpauthUri: enrollment.otpauthUri }
    } catch (error) {
      if (error instanceof MfaAlreadyEnabledError) {
        return reply.code(409).send({ error: 'mfa_already_enabled' })
      }
      throw error
    }
  })

  app.post('/api/auth/mfa/confirm', { preHandler: csrfPreHandler }, async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })
    const mfa = requireMfaStore(reply)
    if (mfa === null) return

    const body = request.body as { code?: unknown } | undefined
    const code = typeof body?.code === 'string' ? body.code : undefined
    if (code === undefined) return reply.code(400).send({ error: 'invalid_request' })

    try {
      const recoveryCodes = mfa.confirmEnrollment(user.id, code)
      // A pending session becomes fully usable the moment enrollment completes.
      if (user.mfaPending) {
        sessions.clearMfaPending(user.sessionId)
      }
      auditAuth('auth.mfa.confirm', user.id, user.username, {
        recoveryCodes: recoveryCodes.length,
      })
      return { recoveryCodes }
    } catch (error) {
      if (error instanceof MfaInvalidCodeError) {
        return reply.code(400).send({ error: 'invalid_code' })
      }
      if (error instanceof MfaNotPendingError) {
        return reply.code(409).send({ error: 'mfa_not_enrolled' })
      }
      throw error
    }
  })

  app.post('/api/auth/mfa/disable', { preHandler: csrfPreHandler }, async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })
    const mfa = requireMfaStore(reply)
    if (mfa === null) return

    const body = request.body as { password?: unknown; code?: unknown } | undefined
    const password = typeof body?.password === 'string' ? body.password : undefined
    const code = typeof body?.code === 'string' ? body.code : undefined
    if (password === undefined || code === undefined) {
      return reply.code(400).send({ error: 'invalid_request' })
    }

    const row = db
      .prepare(`${USER_SELECT} where u.id = ?`)
      .get(user.id) as UserRow | undefined
    if (row === undefined) return reply.code(401).send({ error: 'unauthorized' })

    let valid = false
    try {
      valid = await verifyPassword(row.password_hash, password)
    } catch {
      valid = false
    }
    if (!valid) return reply.code(401).send({ error: 'invalid_credentials' })

    const codeOk = mfa.verifyLoginCode(user.id, code) || mfa.verifyRecoveryCode(user.id, code)
    if (!codeOk) return reply.code(400).send({ error: 'invalid_code' })

    mfa.disable(user.id)
    auditAuth('auth.mfa.disable', user.id, user.username, {})
    return reply.code(204).send()
  })

  // ---------- Session management (authenticated, CSRF-protected writes) ----------

  app.get('/api/auth/sessions', async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })
    return { sessions: sessions.list(user.id, sessionToken(request)) }
  })

  app.delete('/api/auth/sessions/:id', { preHandler: csrfPreHandler }, async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })
    const params = request.params as { id?: string }
    const id = typeof params.id === 'string' ? params.id : ''
    if (!sessions.revokeOne(user.id, id)) {
      return reply.code(404).send({ error: 'session_not_found' })
    }
    auditAuth('auth.session.revoke', user.id, user.username, { scope: 'one', id })
    return reply.code(204).send()
  })

  app.delete('/api/auth/sessions', { preHandler: csrfPreHandler }, async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })
    const token = sessionToken(request)
    if (token === undefined) return reply.code(401).send({ error: 'unauthorized' })
    const revoked = sessions.revokeOthers(user.id, token)
    auditAuth('auth.session.revoke', user.id, user.username, { scope: 'others', revoked })
    return { revoked }
  })
}
