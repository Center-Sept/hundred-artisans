/**
 * LDAP 登录编排：目录密码校验 → 本地账号解析/自动建号 → TOTP 两步 → 会话发放。
 *
 * 与 SsoService 的分工一致：HTTP 层只负责 cookie 与状态码，本模块不接触
 * Fastify；错误一律收敛成固定码，目录诊断文本、密码、DN、过滤器值不进入
 * 响应、审计与日志。
 *
 * 安全顺序（顺序本身就是防护）：
 * 1. 每 IP 粗限流 → 每「用户+IP」失败限流（绑定前记账，防 AD 账号被锁）。
 * 2. 身份源存在/启用/类型正确 → 解密绑定密码（缺主密钥 fail closed）。
 * 3. 空密码本地拒绝，绝不发出未认证绑定（RFC 4513 会当成匿名成功）。
 * 4. 目录确认密码后立即清失败计数——即使本地账号未关联/停用。
 * 5. 已启用 TOTP 的账号必须走第二步验码；挑战绑定 method/provider，
 *    不能与本地登录的挑战互相兑换。
 */

import type { Database } from 'better-sqlite3'
import type { UserSummary } from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import type { MetricsRegistry } from '../metrics.js'
import type { SessionStore } from '../auth/sessions.js'
import type { MfaStore } from '../auth/mfa.js'
import type { LoginRateLimiter } from '../auth/rate-limit.js'
import type { SlidingWindowLimiter } from '../limits/window.js'
import type { MfaRequirement } from '../config.js'
import type { ProjectStore } from '../projects/store.js'
import type { IdentityProviderStore } from './store.js'
import {
  ExternalAccountService,
  normalizeUsernameBase,
  type ProvisionedUser,
  type UserRow,
} from './account.js'
import {
  LdapError,
  type LdapErrorCode,
  type LdapProviderConfig,
  type LdapUserRecord,
} from './ldap/client.js'

export type LdapLoginErrorCode =
  | 'invalid_request'
  | 'not_found'
  | 'ldap_unavailable'
  | 'invalid_credentials'
  | 'sso_account_not_linked'
  | 'sso_account_disabled'
  | 'invalid_code'
  | 'mfa_unavailable'
  | 'ldap_failed'
  | 'too_many_attempts'
  | 'rate_limited'

export interface LdapSessionResult {
  kind: 'session'
  token: string
  enrollmentRequired: boolean
  user: UserSummary
  providerId: number
  identityId: number
  autoProvisioned: boolean
  landingPath: string
}

export interface LdapMfaResult {
  kind: 'mfa'
  challengeToken: string
  expiresAt: string
}

export interface LdapErrorResult {
  kind: 'error'
  status: number
  error: LdapLoginErrorCode
  retryAfterMs?: number
}

export type LdapLoginResult = LdapSessionResult | LdapMfaResult | LdapErrorResult

/** 只依赖 authenticate 的窄接口，测试可注入假目录。 */
export interface LdapAuthenticator {
  authenticate(
    config: LdapProviderConfig,
    username: string,
    credential: string,
  ): Promise<LdapUserRecord>
}

export interface LdapAuthServiceDeps {
  db: Database
  store: IdentityProviderStore
  client: LdapAuthenticator
  sessions: SessionStore
  projects: ProjectStore
  /** 每「身份源+用户名+IP」的失败计数（默认 5 次/15 分钟）。 */
  rateLimiter: LoginRateLimiter
  /** 每 IP 的粗粒度限流（默认 30 次/5 分钟）。 */
  ipLimiter: SlidingWindowLimiter
  now: () => Date
  audit?: AuditLog
  metrics?: MetricsRegistry
  mfa?: MfaStore
  mfaRequired?: MfaRequirement
}

interface SessionInput {
  row: UserRow
  providerId: number
  identityId: number
  autoProvisioned: boolean
  record: Pick<LdapUserRecord, 'email' | 'displayName'>
  ip: string
  userAgent: string | undefined
}

type LoginOutcome =
  | 'success'
  | 'invalid'
  | 'disabled'
  | 'rate_limited'
  | 'mfa_required'
  | 'mfa_failed'

/**
 * 目录层错误 → HTTP 固定码。凭据类按「不泄露账号是否存在」统一 401；
 * 基础设施类一律 503 + 固定码，详情只进审计的 reason。
 */
const INVALID_CREDENTIAL_REASONS: Partial<Record<LdapErrorCode, string>> = {
  ldap_empty_credential: 'empty_password',
  ldap_invalid_credentials: 'invalid_credentials',
  ldap_user_not_found: 'not_found',
  ldap_ambiguous: 'ambiguous',
}

function truncateTarget(username: string | undefined): string | undefined {
  if (username === undefined || username === '') return undefined
  return username.slice(0, 64)
}

export class LdapAuthService {
  readonly #store: IdentityProviderStore
  readonly #client: LdapAuthenticator
  readonly #sessions: SessionStore
  readonly #accounts: ExternalAccountService
  readonly #rateLimiter: LoginRateLimiter
  readonly #ipLimiter: SlidingWindowLimiter
  readonly #now: () => Date
  readonly #audit: AuditLog | undefined
  readonly #metrics: MetricsRegistry | undefined
  readonly #mfa: MfaStore | undefined

  constructor(deps: LdapAuthServiceDeps) {
    this.#store = deps.store
    this.#client = deps.client
    this.#sessions = deps.sessions
    this.#rateLimiter = deps.rateLimiter
    this.#ipLimiter = deps.ipLimiter
    this.#now = deps.now
    this.#audit = deps.audit
    this.#metrics = deps.metrics
    this.#mfa = deps.mfa
    this.#accounts = new ExternalAccountService({
      db: deps.db,
      store: deps.store,
      projects: deps.projects,
      audit: deps.audit,
      now: deps.now,
      mfaRequired: deps.mfaRequired,
    })
  }

  /** 第一步：用户名 + 目录密码。 */
  async authenticate(input: {
    slug: string
    username: string
    password: string
    ip: string
    userAgent?: string
  }): Promise<LdapLoginResult> {
    const ipDecision = this.#ipLimiter.hit(`ldap-login|${input.ip}`)
    if (!ipDecision.allowed) {
      this.#recordLogin('rate_limited')
      this.#auditFailure('rate_limited', { providerId: null })
      return {
        kind: 'error',
        status: 429,
        error: 'rate_limited',
        retryAfterMs: ipDecision.retryAfterMs,
      }
    }

    // 绑定前记账：并发请求无法都「刚好低于上限」，也避免把目录账号试到锁定。
    const rateKey = `ldap|${input.slug}|${input.username.trim().toLowerCase()}|${input.ip}`
    const rate = this.#rateLimiter.attempt(rateKey)
    if (!rate.allowed) {
      this.#recordLogin('rate_limited')
      this.#auditFailure('rate_limited', {
        target: truncateTarget(input.username),
        providerId: null,
      })
      return {
        kind: 'error',
        status: 429,
        error: 'too_many_attempts',
        retryAfterMs: rate.retryAfterMs,
      }
    }

    const provider = this.#store.getBySlug(input.slug)
    if (provider === undefined || !provider.enabled || provider.type !== 'ldap') {
      this.#recordLogin('invalid')
      this.#auditFailure('provider_not_found', {
        target: truncateTarget(input.username),
        providerId: null,
      })
      return { kind: 'error', status: 404, error: 'not_found' }
    }
    const providerId = provider.id

    let config: LdapProviderConfig | undefined
    try {
      config = this.#store.ldapConfig(providerId)
    } catch {
      // 缺主密钥、绑定密码密文损坏：fail closed，绝不回退匿名绑定。
      this.#recordLogin('invalid')
      this.#auditFailure('ldap_unavailable', {
        target: truncateTarget(input.username),
        providerId,
      })
      return { kind: 'error', status: 503, error: 'ldap_unavailable' }
    }
    if (config === undefined) {
      this.#recordLogin('invalid')
      this.#auditFailure('ldap_unavailable', {
        target: truncateTarget(input.username),
        providerId,
      })
      return { kind: 'error', status: 503, error: 'ldap_unavailable' }
    }

    if (input.password === '') {
      this.#recordLogin('invalid')
      this.#auditFailure('empty_password', {
        target: truncateTarget(input.username),
        providerId,
      })
      return { kind: 'error', status: 401, error: 'invalid_credentials' }
    }

    let record: LdapUserRecord
    try {
      record = await this.#client.authenticate(config, input.username, input.password)
    } catch (error) {
      if (error instanceof LdapError) {
        const reason = INVALID_CREDENTIAL_REASONS[error.code]
        this.#recordLogin('invalid')
        this.#auditFailure(reason ?? error.code, {
          target: truncateTarget(input.username),
          providerId,
          ...(error.resultCode === undefined ? {} : { resultCode: error.resultCode }),
        })
        return reason === undefined
          ? { kind: 'error', status: 503, error: 'ldap_unavailable' }
          : { kind: 'error', status: 401, error: 'invalid_credentials' }
      }
      this.#recordLogin('invalid')
      this.#auditFailure('ldap_failed', {
        target: truncateTarget(input.username),
        providerId,
      })
      return { kind: 'error', status: 503, error: 'ldap_unavailable' }
    }

    // 目录已确认密码：即使本地账号未关联/停用，这次尝试也不再累计失败。
    this.#rateLimiter.reset(rateKey)

    let resolved: ProvisionedUser | null
    try {
      resolved = await this.#accounts.resolve({
        provider: {
          id: providerId,
          type: 'ldap',
          autoProvision: provider.autoProvision,
          defaultRoleId: provider.defaultRoleId,
        },
        via: 'ldap',
        subject: record.subject,
        usernameBase: normalizeUsernameBase(record.username, record.email),
        email: record.email,
        displayName: record.displayName,
      })
    } catch {
      this.#recordLogin('invalid')
      this.#auditFailure('provision_failed', {
        target: truncateTarget(input.username),
        providerId,
      })
      return { kind: 'error', status: 500, error: 'ldap_failed' }
    }
    if (resolved === null) {
      this.#recordLogin('invalid')
      this.#auditFailure('account_not_linked', {
        target: truncateTarget(input.username),
        providerId,
      })
      return { kind: 'error', status: 403, error: 'sso_account_not_linked' }
    }

    const row = this.#accounts.loadUser(resolved.userId)
    if (row === undefined) {
      this.#recordLogin('invalid')
      this.#auditFailure('user_missing', {
        target: truncateTarget(input.username),
        providerId,
      })
      return { kind: 'error', status: 500, error: 'ldap_failed' }
    }
    if (row.status !== 'active') {
      this.#recordLogin('disabled')
      this.#auditFailure('disabled', { target: truncateTarget(input.username), providerId })
      return { kind: 'error', status: 403, error: 'sso_account_disabled' }
    }

    if (this.#mfa !== undefined && this.#mfa.available && this.#mfa.isEnabled(row.id)) {
      const challenge = this.#mfa.createChallenge(row.id, input.ip, {
        method: 'ldap',
        providerId,
      })
      this.#recordLogin('mfa_required')
      return {
        kind: 'mfa',
        challengeToken: challenge.token,
        expiresAt: challenge.expiresAt,
      }
    }

    return this.#issueSession({
      row,
      providerId,
      identityId: resolved.identity.id,
      autoProvisioned: resolved.created,
      record,
      ip: input.ip,
      userAgent: input.userAgent,
    })
  }

  /**
   * 第二步：用 LDAP 入口签发的挑战兑换会话。挑战绑定 method='ldap' 与
   * 身份源 id，本地密码登录签发的挑战不能在这里使用，反之亦然。
   */
  async verify(input: {
    slug: string
    challengeToken: string
    code?: string
    recoveryCode?: string
    ip: string
    userAgent?: string
  }): Promise<LdapLoginResult> {
    const provider = this.#store.getBySlug(input.slug)
    if (provider === undefined || !provider.enabled || provider.type !== 'ldap') {
      this.#recordLogin('invalid')
      this.#auditFailure('provider_not_found', { providerId: null })
      return { kind: 'error', status: 404, error: 'not_found' }
    }

    const mfa = this.#mfa
    if (mfa === undefined || !mfa.available) {
      this.#auditFailure('mfa_unavailable', { providerId: provider.id })
      return { kind: 'error', status: 503, error: 'mfa_unavailable' }
    }

    const usedRecoveryCode = input.code === undefined
    const result = mfa.attemptChallenge(
      input.challengeToken,
      input.ip,
      (userId) =>
        input.code !== undefined
          ? mfa.verifyLoginCode(userId, input.code)
          : mfa.verifyRecoveryCode(userId, input.recoveryCode ?? ''),
      { method: 'ldap', providerId: provider.id },
    )
    if (!result.ok || result.userId === undefined) {
      this.#recordLogin('mfa_failed')
      this.#auditFailure('mfa_invalid', {
        providerId: provider.id,
        extra: { mfa: usedRecoveryCode ? 'recovery_code' : 'totp' },
      })
      return { kind: 'error', status: 401, error: 'invalid_code' }
    }

    const row = this.#accounts.loadUser(result.userId)
    if (row === undefined) {
      this.#auditFailure('user_missing', { providerId: provider.id })
      return { kind: 'error', status: 500, error: 'ldap_failed' }
    }
    if (row.status !== 'active') {
      this.#recordLogin('disabled')
      this.#auditFailure('disabled', { target: row.username, providerId: provider.id })
      return { kind: 'error', status: 403, error: 'sso_account_disabled' }
    }

    const identity = this.#store.findIdentityForUser(provider.id, row.id)
    if (identity === undefined) {
      this.#auditFailure('user_missing', { target: row.username, providerId: provider.id })
      return { kind: 'error', status: 500, error: 'ldap_failed' }
    }

    const nowIso = this.#now().toISOString()
    const token = this.#sessions.create(row.id, {
      ip: input.ip,
      userAgent: input.userAgent,
    })
    this.#accounts.markLogin(row.id, nowIso)
    this.#recordLogin('success')
    this.#audit?.record({
      kind: 'auth.login',
      actorId: row.id,
      target: row.username,
      detail: {
        method: 'ldap',
        providerId: provider.id,
        identityId: identity.id,
        autoProvisioned: false,
        mfa: usedRecoveryCode ? 'recovery_code' : 'totp',
      },
    })
    return {
      kind: 'session',
      token,
      enrollmentRequired: false,
      user: this.#accounts.toUserSummary(row),
      providerId: provider.id,
      identityId: identity.id,
      autoProvisioned: false,
      landingPath: this.#accounts.landingPath(row, null, false),
    }
  }

  #issueSession(input: SessionInput): LdapSessionResult {
    const nowIso = this.#now().toISOString()
    this.#store.touchIdentity(input.identityId, {
      email: input.record.email,
      displayName: input.record.displayName,
      nowIso,
    })

    const enrollmentRequired =
      this.#accounts.mfaRequirementFor(input.row) && this.#mfa?.available === true
    const token = this.#sessions.create(
      input.row.id,
      { ip: input.ip, userAgent: input.userAgent },
      { mfaPending: enrollmentRequired },
    )
    this.#accounts.markLogin(input.row.id, nowIso)
    this.#recordLogin('success')
    this.#audit?.record({
      kind: 'auth.login',
      actorId: input.row.id,
      target: input.row.username,
      detail: {
        method: 'ldap',
        providerId: input.providerId,
        identityId: input.identityId,
        autoProvisioned: input.autoProvisioned,
        mfa: enrollmentRequired ? 'enrollment_pending' : 'none',
      },
    })

    return {
      kind: 'session',
      token,
      enrollmentRequired,
      user: this.#accounts.toUserSummary(input.row),
      providerId: input.providerId,
      identityId: input.identityId,
      autoProvisioned: input.autoProvisioned,
      landingPath: this.#accounts.landingPath(input.row, null, enrollmentRequired),
    }
  }

  #recordLogin(result: LoginOutcome): void {
    this.#metrics?.inc('ha_login_attempts_total', 'Login attempts by result', { result })
  }

  /** 审计只允许固定码与截断后的尝试用户名；不含密码、DN、过滤值、诊断文本。 */
  #auditFailure(
    reason: string,
    options: {
      target?: string | undefined
      providerId: number | null
      resultCode?: number
      extra?: Record<string, unknown>
    },
  ): void {
    this.#audit?.record({
      kind: 'auth.login.failed',
      actorId: null,
      target: options.target,
      detail: {
        method: 'ldap',
        providerId: options.providerId,
        reason,
        ...(options.resultCode === undefined ? {} : { resultCode: options.resultCode }),
        ...options.extra,
      },
    })
  }
}
