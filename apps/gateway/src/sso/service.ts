import { randomBytes } from 'node:crypto'
import type { Database } from 'better-sqlite3'
import type {
  IdentityProviderSummary,
  OidcIdentityProviderSummary,
  UserSummary,
} from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import type { MetricsRegistry } from '../metrics.js'
import type { SessionStore } from '../auth/sessions.js'
import type { MfaStore } from '../auth/mfa.js'
import type { MfaRequirement } from '../config.js'
import { constantTimeEquals } from '../http/csrf.js'
import type { ProjectStore } from '../projects/store.js'
import { IdentityProviderStore, SSO_LOGIN_STATE_TTL_MS } from './store.js'
import {
  ExternalAccountService,
  normalizeUsernameBase,
  type ProvisionedUser,
} from './account.js'
import {
  buildAuthorizeUrl,
  codeChallengeS256,
  OidcError,
  type OidcClient,
  type OidcMetadata,
} from './oidc.js'
import { JwtError, type IdTokenClaims } from './jwt.js'

/**
 * OIDC 登录编排：发起授权、消费 state、换码 + 验 ID Token、账号解析/自动建号、
 * 会话发放与落地规则。
 *
 * HTTP 层（routes.auth-sso.ts）只负责 cookie 与 302；本模块不接触 Fastify。
 * 失败一律收敛成固定错误码，IdP 响应体、code/token/state/nonce 不进入响应、
 * 审计与日志。
 */

export type SsoErrorCode =
  | 'sso_provider_not_found'
  | 'sso_unavailable'
  | 'sso_invalid_state'
  | 'sso_denied'
  | 'sso_failed'
  | 'sso_account_not_linked'
  | 'sso_account_disabled'
  | 'sso_mfa_required'

export class SsoError extends Error {
  readonly code: SsoErrorCode

  constructor(code: SsoErrorCode, message: string = code) {
    super(message)
    this.name = 'SsoError'
    this.code = code
  }
}

export interface SsoStateCookieValue {
  value: string
  maxAgeSeconds: number
}

export interface SsoBeginResult {
  authorizeUrl: string
  stateCookie: SsoStateCookieValue
}

export interface SsoSessionResult {
  kind: 'session'
  token: string
  enrollmentRequired: boolean
  user: UserSummary
  provider: OidcIdentityProviderSummary
  identityId: number
  autoProvisioned: boolean
  landingPath: string
}

export interface SsoErrorResult {
  kind: 'error'
  error: SsoErrorCode
  redirectPath: string | null
}

export type SsoCompleteResult = SsoSessionResult | SsoErrorResult

export interface SsoServiceDeps {
  db: Database
  store: IdentityProviderStore
  oidc: OidcClient
  sessions: SessionStore
  projects: ProjectStore
  now: () => Date
  audit?: AuditLog
  metrics?: MetricsRegistry
  mfa?: MfaStore
  mfaRequired?: MfaRequirement
}

function stringClaim(claims: IdTokenClaims, key: string): string | null {
  const value = claims[key]
  return typeof value === 'string' && value !== '' ? value : null
}

/** 登录页展示名：name → preferred_username → email。 */
function displayNameOf(claims: IdTokenClaims): string | null {
  return (
    stringClaim(claims, 'name') ??
    stringClaim(claims, 'preferred_username') ??
    stringClaim(claims, 'email')
  )
}

/**
 * 自动建号的用户名：preferred_username 优先，其次 email 本地部分。
 * 归一化与兜底逻辑在 ExternalAccountService，OIDC 的输出保持不变。
 */
export function deriveUsernameBase(claims: IdTokenClaims): string {
  return normalizeUsernameBase(
    stringClaim(claims, 'preferred_username') ?? '',
    stringClaim(claims, 'email'),
  )
}

export class SsoService {
  readonly #store: IdentityProviderStore
  readonly #oidc: OidcClient
  readonly #sessions: SessionStore
  readonly #now: () => Date
  readonly #audit: AuditLog | undefined
  readonly #metrics: MetricsRegistry | undefined
  readonly #mfa: MfaStore | undefined
  readonly #accounts: ExternalAccountService

  constructor(deps: SsoServiceDeps) {
    this.#store = deps.store
    this.#oidc = deps.oidc
    this.#sessions = deps.sessions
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

  /**
   * 登录页用：只列出当前真正可用的启用身份源。OIDC 需要主密钥；
   * LDAP 匿名目录不需要，配置了 bindDn 的才需要。
   */
  providers(): {
    available: boolean
    providers: Array<{ slug: string; name: string; type: 'oidc' | 'ldap' }>
  } {
    const list = this.#store.listEnabled().filter((provider) => this.#store.canUse(provider))
    return {
      available: list.length > 0,
      providers: list.map((provider) => ({
        slug: provider.slug,
        name: provider.name,
        type: provider.type,
      })),
    }
  }

  /**
   * 发起授权：生成 state/verifier/nonce 并把 state 行落库（含服务端保存的
   * redirect），返回 IdP 授权 URL 与待写入浏览器的 HttpOnly state cookie。
   *
   * 只有身份源不存在/停用抛 `sso_provider_not_found`；其余基础设施失败
   * （主密钥缺失、discovery 不可达）抛 `sso_unavailable`，由路由跳回登录页。
   */
  async begin(input: {
    slug: string
    redirectPath: string | null
    callbackUrl: string
  }): Promise<SsoBeginResult> {
    const provider = this.#store.getBySlug(input.slug)
    if (provider === undefined || !provider.enabled || provider.type !== 'oidc') {
      throw new SsoError('sso_provider_not_found')
    }
    if (!this.#store.available) throw new SsoError('sso_unavailable')

    let metadata: OidcMetadata
    try {
      metadata = await this.#oidc.discover(provider.issuer)
    } catch {
      // 不区分 discovery 失败原因：错误码足够固定，细节只进审计（此处不记）。
      throw new SsoError('sso_unavailable')
    }

    const state = randomBytes(32).toString('base64url')
    const codeVerifier = randomBytes(32).toString('base64url')
    const nonce = randomBytes(32).toString('base64url')
    const now = this.#now()
    this.#store.createLoginState({
      state,
      providerId: provider.id,
      codeVerifier,
      nonce,
      redirectPath: input.redirectPath,
      nowIso: now.toISOString(),
      expiresAt: new Date(now.getTime() + SSO_LOGIN_STATE_TTL_MS).toISOString(),
    })

    return {
      authorizeUrl: buildAuthorizeUrl({
        metadata,
        clientId: provider.clientId,
        redirectUri: input.callbackUrl,
        scopes: provider.scopes,
        state,
        nonce,
        codeChallenge: codeChallengeS256(codeVerifier),
      }),
      stateCookie: {
        value: state,
        maxAgeSeconds: Math.floor(SSO_LOGIN_STATE_TTL_MS / 1000),
      },
    }
  }

  /**
   * 处理回调。state 必须同时出现在查询串与 HttpOnly cookie 中（双提交），
   * 然后原子消费服务端 state 行；缺一不可，重放必然失败。
   */
  async complete(input: {
    slug: string
    code: string | undefined
    state: string | undefined
    stateCookie: string | undefined
    callbackUrl: string
    ip: string
    userAgent?: string
  }): Promise<SsoCompleteResult> {
    const provider = this.#store.getBySlug(input.slug)
    if (provider === undefined || !provider.enabled || provider.type !== 'oidc') {
      return this.#fail('sso_provider_not_found', null, null)
    }
    if (!this.#store.available) {
      return this.#fail('sso_unavailable', provider, null)
    }

    if (
      typeof input.state !== 'string' ||
      input.state === '' ||
      typeof input.stateCookie !== 'string' ||
      input.stateCookie === '' ||
      !constantTimeEquals(input.state, input.stateCookie)
    ) {
      return this.#fail('sso_invalid_state', provider, null)
    }
    const loginState = this.#store.consumeLoginState(input.state, this.#now().toISOString())
    if (loginState === undefined || loginState.providerId !== provider.id) {
      return this.#fail('sso_invalid_state', provider, null)
    }
    const redirectPath = loginState.redirectPath

    // IdP 以 error 参数返回（用户取消、策略拒绝等）：state 已消费，直接回登录页。
    if (typeof input.code !== 'string' || input.code === '') {
      return this.#fail('sso_denied', provider, redirectPath)
    }

    let clientSecret: string | undefined
    try {
      clientSecret = this.#store.secret(provider.id)
    } catch {
      return this.#fail('sso_unavailable', provider, redirectPath)
    }
    if (clientSecret === undefined) {
      return this.#fail('sso_unavailable', provider, redirectPath)
    }

    let claims: IdTokenClaims
    try {
      const metadata = await this.#oidc.discover(provider.issuer)
      const tokens = await this.#oidc.exchangeCode({
        metadata,
        clientId: provider.clientId,
        clientSecret,
        tokenAuthMethod: provider.tokenAuthMethod,
        code: input.code,
        redirectUri: input.callbackUrl,
        codeVerifier: loginState.codeVerifier,
      })
      claims = await this.#oidc.verifyIdToken({
        token: tokens.idToken,
        metadata,
        clientId: provider.clientId,
        nonce: loginState.nonce,
      })
    } catch (error) {
      const reason =
        error instanceof OidcError || error instanceof JwtError ? error.code : 'sso_failed'
      return this.#fail('sso_failed', provider, redirectPath, reason)
    }

    return this.#login({
      provider,
      claims,
      redirectPath,
      ip: input.ip,
      userAgent: input.userAgent,
    })
  }

  async #login(input: {
    provider: OidcIdentityProviderSummary
    claims: IdTokenClaims
    redirectPath: string | null
    ip: string
    userAgent?: string
  }): Promise<SsoCompleteResult> {
    const { provider, claims, redirectPath } = input
    const subject = claims.sub
    const email = stringClaim(claims, 'email')
    const displayName = displayNameOf(claims)

    let resolved: ProvisionedUser | null
    try {
      resolved = await this.#accounts.resolve({
        provider: {
          id: provider.id,
          type: 'oidc',
          autoProvision: provider.autoProvision,
          defaultRoleId: provider.defaultRoleId,
        },
        via: 'sso',
        subject,
        usernameBase: deriveUsernameBase(claims),
        email,
        displayName,
      })
    } catch {
      return this.#fail('sso_failed', provider, redirectPath, 'provision_failed')
    }
    if (resolved === null) {
      // 未绑定且未开启自动建号（或没有可分配的非管理员角色）。
      return this.#fail('sso_account_not_linked', provider, redirectPath)
    }
    const identity = resolved.identity
    const userId = resolved.userId
    const autoProvisioned = resolved.created

    const row = this.#accounts.loadUser(userId)
    if (row === undefined) {
      return this.#fail('sso_failed', provider, redirectPath, 'user_missing')
    }
    if (row.status !== 'active') {
      return this.#fail('sso_account_disabled', provider, redirectPath)
    }

    const nowIso = this.#now().toISOString()

    // 已绑定本地 TOTP 的账号拒绝走 SSO：首版不叠加第二因子，也不绕过。
    if (this.#mfa !== undefined && this.#mfa.available && this.#mfa.isEnabled(userId)) {
      return this.#fail('sso_mfa_required', provider, redirectPath, 'totp_enabled')
    }

    // 只有真正建立会话的登录才刷新 IdP 侧资料与 last_login_at。
    this.#store.touchIdentity(identity.id, { email, displayName, nowIso })

    const enrollmentRequired = this.#accounts.mfaRequirementFor(row) && this.#mfa?.available === true
    const token = this.#sessions.create(
      userId,
      { ip: input.ip, userAgent: input.userAgent },
      { mfaPending: enrollmentRequired },
    )
    this.#accounts.markLogin(userId, nowIso)

    const user: UserSummary = this.#accounts.toUserSummary(row)
    const landingPath = this.#accounts.landingPath(row, redirectPath, enrollmentRequired)

    this.#recordLogin('success')
    this.#audit?.record({
      kind: 'auth.login',
      actorId: userId,
      target: row.username,
      detail: {
        method: 'sso',
        providerId: provider.id,
        identityId: identity.id,
        autoProvisioned,
        mfa: enrollmentRequired ? 'enrollment_pending' : 'none',
      },
    })

    return {
      kind: 'session',
      token,
      enrollmentRequired,
      user,
      provider,
      identityId: identity.id,
      autoProvisioned,
      landingPath,
    }
  }

  #recordLogin(result: string): void {
    this.#metrics?.inc('ha_login_attempts_total', 'Login attempts by result', { result })
  }

  /** 固定错误码 + 审计（reason 只允许内部错误码，不含 code/token/state/nonce）。 */
  #fail(
    code: SsoErrorCode,
    provider: IdentityProviderSummary | null,
    redirectPath: string | null,
    reason?: string,
  ): SsoErrorResult {
    this.#recordLogin(
      code === 'sso_account_disabled'
        ? 'disabled'
        : code === 'sso_mfa_required'
          ? 'mfa_required'
          : 'invalid',
    )
    this.#audit?.record({
      kind: 'auth.login.failed',
      actorId: null,
      target: provider?.slug,
      detail: {
        method: 'sso',
        providerId: provider?.id ?? null,
        reason: reason ?? code,
      },
    })
    return { kind: 'error', error: code, redirectPath }
  }
}
