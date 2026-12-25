import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify'
import { randomUUID } from 'node:crypto'
import cookie from '@fastify/cookie'
import secureJson from 'secure-json-parse'
import type { Database } from 'better-sqlite3'
import { runWithRequestContext } from '../request-context.js'
import type { SessionStore } from '../auth/sessions.js'
import { MfaStore } from '../auth/mfa.js'
import type { MfaRequirement } from '../config.js'
import { LoginRateLimiter } from '../auth/rate-limit.js'
import { AuditLog } from '../audit.js'
import { ReadyService } from '../health.js'
import { MetricsRegistry } from '../metrics.js'
import { OverloadProtection } from '../limits/protection.js'
import type { OverloadProtectionOptions } from '../limits/protection.js'
import { assertCsrf, constantTimeEquals, readCookie } from './csrf.js'
import { isAdminRoute, requireAdmin } from './middleware.js'
import { registerAdminAuditRoutes } from './routes.admin-audit.js'
import { registerMeAuditRoutes } from './routes.me-audit.js'
import { registerMeHomeRoutes } from './routes.me-home.js'
import { registerAdminRoleRoutes } from './routes.admin-roles.js'
import { registerAdminTenantRoutes } from './routes.admin-tenants.js'
import { registerAdminUserRoutes } from './routes.admin-users.js'
import { registerAuthRoutes, SESSION_COOKIE } from './routes.auth.js'
import { registerAuthSsoRoutes } from './routes.auth-sso.js'
import { registerAuthLdapRoutes } from './routes.auth-ldap.js'
import { registerSecretRoutes } from './routes.secrets.js'
import { registerTenantProxy } from './routes.tenant-proxy.js'
import { registerProjectRoutes } from './routes.projects.js'
import { registerProjectMemberRoutes } from './routes.project-members.js'
import { registerProjectIntegrationRoutes } from './routes.project-integrations.js'
import { registerProjectReadinessRoutes } from './routes.project-readiness.js'
import { registerContextRoutes } from './routes.context.js'
import { registerOrgRoutes } from './routes.org.js'
import { registerAdminSystemRoutes } from './routes.admin-system.js'
import { registerAdminApiKeyRoutes } from './routes.admin-api-keys.js'
import { registerAdminWebhookRoutes } from './routes.admin-webhooks.js'
import { registerAdminIdentityProviderRoutes } from './routes.admin-identity-providers.js'
import { registerAdminUsageRoutes } from './routes.admin-usage.js'
import { registerKbRoutes } from './routes.kb.js'
import { KbStore } from '../kb/store.js'
import { OrgStore } from '../org/store.js'
import { OPEN_API_DOCUMENT_PATH, registerOpenApiRoutes } from './routes.open.js'
import { ApiKeyStore } from '../openapi/store.js'
import { WebhookService } from '../webhooks/service.js'
import type { WebhookUrlPolicy } from '../webhooks/security.js'
import { authenticateOpenApi } from '../openapi/auth.js'
import { SlidingWindowLimiter } from '../limits/window.js'
import { registerHealthRoutes } from './routes.health.js'
import { loadSecretsKey } from '../secrets/crypto.js'
import { SecretsStore } from '../secrets/store.js'
import { ProjectStore } from '../projects/store.js'
import { ContextStore } from '../context/store.js'
import { ReadinessService } from '../projects/readiness.js'
import { IntegrationStatusService } from '../integrations/status.js'
import { ProbeService } from '../integrations/probe.js'
import type { TenantService } from '../runtime/tenant-service.js'
import { DEFAULT_TENANT_PORT } from '../runtime/docker-runtime.js'
import { IdentityProviderStore } from '../sso/store.js'
import { OidcClient } from '../sso/oidc.js'
import { SsoService } from '../sso/service.js'
import { LdapClient } from '../sso/ldap/client.js'
import type { LdapConnectionTester } from '../sso/ldap/client.js'
import { LdapAuthService, type LdapAuthenticator } from '../sso/ldap-service.js'
import { UsageCollector } from '../usage/collector.js'
import { UsageStore } from '../usage/store.js'
import { classifyRouteClass } from '../usage/route-class.js'
import { statusClassOf } from '../usage/window.js'

/** The authenticated principal attached to a request by the session hook. */
export interface AuthUser {
  id: number
  username: string
  displayName: string
  roleId: number
  mustChangePassword: boolean
  /** Hashed session id (never the raw token); used to revoke/promote this session. */
  sessionId: string
  /** True when the session may only be used to finish MFA enrollment. */
  mfaPending: boolean
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Null for anonymous requests; populated by the global onRequest session hook. */
    user: AuthUser | null
  }

  interface FastifyInstance {
    db: Database
    requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>
    /** Admin route guard; also applied automatically under /api/admin. */
    requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<void>
    /** Webhook 编排实例；index.ts 用它启动后台投递定时器。 */
    webhooks: WebhookService
  }
}

export interface AppDeps {
  db: Database
  sessions: SessionStore
  now?: () => Date
  /** Marks the session cookie Secure; defaults to false for local HTTP. */
  cookieSecure?: boolean
  /** Cookie maxAge in seconds; defaults to the SessionStore's 8h TTL. */
  sessionTtlSeconds?: number
  /** Login failure limiter; defaults to 5 failures per 15 minutes. */
  rateLimiter?: LoginRateLimiter
  /** Audit trail; defaults to an AuditLog over the same database and clock. */
  audit?: AuditLog
  /**
   * Fastify trustProxy setting. False by default; production behind nginx must
   * set TRUST_PROXY so `request.ip` is the real client, not the proxy.
   */
  trustProxy?: boolean | string[]
  /**
   * Tenant lifecycle service; when present the `/t/<username>/…` ingress hook is
   * registered. Optional so tests that only exercise the API keep working.
   */
  tenants?: TenantService
  /** dsh runtime port inside tenant containers; defaults to 3080. */
  tenantPort?: number
  /**
   * TENANT_PUBLIC_BASE_URL 是 https（TLS 由前置代理终止）时为 true：
   * 回传浏览器的 dsh 会话 Cookie 追加 `Secure`。
   */
  tenantCookieSecure?: boolean
  /**
   * TENANT_PUBLIC_BASE_URL. Its `/login` is the unified sign-in page the
   * tenant ingress redirects anonymous browser navigations to.
   */
  tenantPublicBaseUrl?: string
  /**
   * 把某用户的凭据热写入其租户卷。Task 6 接入真实实现；缺省为空操作，
   * 便于只测 HTTP 面的用例。
   */
  applyToTenant?: (userId: number) => Promise<void>
  /** 生效上下文的总预算（字符）；缺省 12000。 */
  contextBudget?: number
  /** 上下文 Markdown 快照导出目录；缺省 /data/context-export。 */
  contextExportDir?: string
  /** 每把 API Key 每分钟的请求上限；缺省 120。 */
  openApiRatePerMinute?: number
  /** 测试可注入的每 key 限流器；缺省按 openApiRatePerMinute 新建。 */
  openApiLimiter?: SlidingWindowLimiter
  /** Webhook 服务；缺省基于同一数据库与 secrets 主密钥新建。 */
  webhooks?: WebhookService
  /** Webhook 出站策略；缺省只允许 https 与公网地址。 */
  webhookPolicy?: WebhookUrlPolicy
  /** 单次 Webhook 投递超时；缺省 5000ms。 */
  webhookTimeoutMs?: number
  /** Webhook 最大尝试次数；缺省 8。 */
  webhookMaxAttempts?: number
  /** 指标注册表；缺省新建一个（测试可注入断言）。 */
  metrics?: MetricsRegistry
  /** 过载保护实例；测试可注入自定义阈值（缺省按 protectionOptions 新建）。 */
  protection?: OverloadProtection
  /** 过载保护阈值（限流与闸门）；缺省使用库内默认值。 */
  protectionOptions?: Omit<OverloadProtectionOptions, 'metrics'>
  /** 集成探测熔断阈值；缺省连续 3 次失败、冷却 60s。 */
  probeCircuit?: { failureThreshold?: number; cooldownMs?: number }
  /**
   * `/metrics` 的 Bearer 令牌（`HA_METRICS_TOKEN`）。设置后只接受
   * `Authorization: Bearer <token>`；未设置时要求管理员会话。
   */
  metricsToken?: string
  /** Fastify/pino 日志选项；缺省 false（测试静默），部署传 `{ level }`。 */
  logger?: FastifyServerOptions['logger']
  /** 就绪检查探测 docker-proxy；未配置租户入口时缺省。 */
  probeDocker?: () => Promise<boolean>
  /** TOTP MFA store; defaults to one over the same DB and secrets master key. */
  mfa?: MfaStore
  /** Deployment-wide MFA requirement; defaults to off. */
  mfaRequired?: MfaRequirement
  /**
   * OIDC 身份源存储；测试可注入。缺省基于同一数据库与 secrets 主密钥新建。
   * 主密钥缺失时存储仍可列出元数据，但发起登录/换码一律 sso_unavailable。
   */
  identityProviders?: IdentityProviderStore
  /** OIDC 客户端；测试可注入 fetch/时钟。缺省按 ssoAllowHttp 新建。 */
  oidcClient?: OidcClient
  /** SSO 编排服务；测试可注入（需与 identityProviders/oidcClient 一致）。 */
  ssoService?: SsoService
  /** SSO 是否允许 http issuer（HA_SSO_ALLOW_HTTP，仅 dev/E2E）。 */
  ssoAllowHttp?: boolean
  /** SSO start/callback 的每 IP 限流器；缺省 30 次/5 分钟。 */
  ssoLimiter?: SlidingWindowLimiter
  /** LDAP 客户端；测试可注入假目录。缺省按 ldapAllowPlaintext 新建。 */
  ldapClient?: LdapAuthenticator
  /** LDAP 登录编排服务；测试可注入（需与 identityProviders/ldapClient 一致）。 */
  ldapService?: LdapAuthService
  /**
   * 是否允许明文 ldap://（HA_LDAP_ALLOW_PLAINTEXT，仅内网联调）。
   * 生产保持默认 false：目录连接必须走 ldaps://。
   */
  ldapAllowPlaintext?: boolean
  /** LDAP 登录的每 IP 限流器；缺省 30 次/5 分钟。 */
  ldapLimiter?: SlidingWindowLimiter
  /** 管理台 LDAP 连通性测试；缺省复用 ldapClient（若它实现了 testConnection）。 */
  ldapTester?: LdapConnectionTester
  /**
   * 用量采集器；缺省基于同一数据库与时钟新建。index.ts 注入实例以便
   * 与租户生命周期共用同一个缓冲、并启动周期刷盘。
   */
  usage?: UsageCollector
}

interface AuthUserRow {
  id: number
  username: string
  display_name: string
  role_id: number
  must_change_password: number
}

const DEFAULT_SESSION_TTL_SECONDS = 8 * 60 * 60
const METRICS_ROUTE = '/metrics'
const PUBLIC_ROUTES = new Set([
  '/healthz',
  '/readyz',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/mfa/verify',
  '/api/auth/ldap/login',
  '/api/auth/sso/providers',
  '/api/auth/sso/:slug/start',
  '/api/auth/sso/:slug/callback',
  '/logout',
])
/** 探针请求不写结构化日志，避免刷屏（仍计入 HTTP 指标）。 */
const HEALTH_ROUTES = new Set(['/healthz', '/readyz', METRICS_ROUTE])

/** `/metrics` Bearer 校验；与 CSRF 一样用常量时间比较。 */
function metricsTokenMatches(request: FastifyRequest, token: string): boolean {
  const header = request.headers.authorization
  if (typeof header !== 'string') return false
  return constantTimeEquals(header, `Bearer ${token}`)
}
const PASSWORD_CHANGE_EXEMPT = new Set([
  '/api/auth/me',
  '/api/auth/logout',
  '/api/auth/change-password',
])

/** Routes that set or clear their own session cookie; the onRequest hook must not add another. */
const COOKIE_SETTING_ROUTES = new Set([
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/change-password',
  '/api/auth/mfa/verify',
  '/api/auth/ldap/login',
  '/logout',
])

/**
 * 回调路由是参数化模板（`/api/auth/sso/:slug/callback`），onRequest 里只有
 * 原始 URL，静态集合匹配不到；用正则把实际路径排除出会话 cookie 重发，
 * 否则可能与回调自己写入的 Set-Cookie 互相覆盖。
 */
const SSO_CALLBACK_PATH = /^\/api\/auth\/sso\/[A-Za-z0-9-]+\/callback$/

/**
 * Routes a session restricted to MFA enrollment may still reach. Everything
 * else answers 403 `mfa_enrollment_required`, mirroring the password-change
 * gate; `/api/auth/mfa/*` management routes are matched by prefix below.
 */
const MFA_PENDING_EXEMPT = new Set([
  '/api/auth/me',
  '/api/auth/logout',
  '/api/auth/change-password',
  '/logout',
])

async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (request.user === null) {
    reply.code(401).send({ error: 'unauthorized' })
    return
  }
  const route = request.routeOptions.url ?? ''
  if (request.user.mustChangePassword && !PASSWORD_CHANGE_EXEMPT.has(route)) {
    reply.code(403).send({ error: 'password_change_required' })
    return
  }
  if (
    request.user.mfaPending &&
    !MFA_PENDING_EXEMPT.has(route) &&
    !route.startsWith('/api/auth/mfa/')
  ) {
    reply.code(403).send({ error: 'mfa_enrollment_required' })
  }
}

/** Builds the Fastify app: cookie support, session resolution, auth routes and /healthz. */
export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({
    logger: deps.logger ?? false,
    // 默认的 req/res 日志会带上完整 URL 与请求对象；这里关掉，由 onResponse
    // 统一记录脱敏后的路由模板、状态、耗时与用户 id。
    // （Fastify 5.12 起用 logController 取代顶层 disableRequestLogging，后者在 v6 移除。）
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: deps.trustProxy ?? false,
  })
  const now = deps.now ?? (() => new Date())
  const cookieSecure = deps.cookieSecure ?? false
  const sessionTtlSeconds = deps.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS
  const rateLimiter = deps.rateLimiter ?? new LoginRateLimiter(undefined, undefined, now)
  const audit = deps.audit ?? new AuditLog(deps.db, now)
  // 主密钥在构造时读取一次；缺失/非法时为 null（loadSecretsKey 只告警变量名），
  // 凭据接口整体 fail closed 返回 503，绝不降级成明文。
  // 注意：SecretsStore 每次读写还会重新读取环境变量（设计 §6.2），两条路径
  // 都以「拿不到合法主密钥就拒绝」为准，因此这里与 store 的快照不会让明文落库。
  const secretsKey = loadSecretsKey(process.env)
  const secretsStore = new SecretsStore(deps.db)
  // MFA 与个人凭据共用主密钥但使用域分离的派生密钥；主密钥缺失时 MFA 整体不可用。
  const mfa = deps.mfa ?? new MfaStore(deps.db, secretsKey, now)
  if ((deps.mfaRequired ?? 'off') !== 'off' && !mfa.available) {
    console.warn(
      '[mfa] HA_MFA_REQUIRED is set but HA_SECRETS_KEY is missing; requirement is inert',
    )
  }

  const projectStore = new ProjectStore(deps.db)
  const contextStore = new ContextStore(deps.db)
  // 人读知识库：FTS5 trigram 索引在构造时按可用性创建，不可用自动降级 LIKE；
  // 群组级文章用 OrgStore.orgRole 做「祖先 manager 覆盖后代」的写授权。
  const orgStore = new OrgStore(deps.db)
  const kbStore = new KbStore(deps.db)
  // 对外 Open API：key 存储 + 每 key 限流。会话 Cookie 不参与 Open API 身份。
  const apiKeyStore = new ApiKeyStore(deps.db)
  // Webhook：签名密钥与个人凭据共用主密钥；缺失时创建/轮换返回 503，
  // 已有订阅的投递会以 secrets_key_missing 进入重试，绝不降级为明文。
  const webhooks =
    deps.webhooks ??
    new WebhookService({
      db: deps.db,
      now,
      secretsKey,
      policy: deps.webhookPolicy ?? { allowHttp: false, allowPrivate: false },
      ...(deps.webhookTimeoutMs === undefined ? {} : { timeoutMs: deps.webhookTimeoutMs }),
      ...(deps.webhookMaxAttempts === undefined
        ? {}
        : { maxAttempts: Math.floor(deps.webhookMaxAttempts) }),
    })
  app.decorate('webhooks', webhooks)
  const openApiLimiter =
    deps.openApiLimiter ??
    new SlidingWindowLimiter(
      { limit: deps.openApiRatePerMinute ?? 120, windowMs: 60_000 },
      now,
    )
  const metrics = deps.metrics ?? new MetricsRegistry()
  // 用量账本 v1：旁路采集，任何失败都不能影响请求主链路；缺省实例只为测试，
  // 部署由 index.ts 注入同一个 collector 并在定时器里刷盘。报表路由与采集器
  // 共用同一个 store，保证读到的是同一份库。
  const usageStore = new UsageStore(deps.db, now)
  const usage = deps.usage ?? new UsageCollector(usageStore, { now })

  // SSO（OIDC）：client secret 与 MFA/Webhook 共用 secrets 主密钥、域分离派生；
  // 主密钥缺失时登录入口整体不可用（sso_unavailable），本地登录不受影响。
  const identityProviders =
    deps.identityProviders ?? new IdentityProviderStore(deps.db, secretsKey, now)
  const oidcClient =
    deps.oidcClient ?? new OidcClient({ allowHttp: deps.ssoAllowHttp === true, now })
  const ssoService =
    deps.ssoService ??
    new SsoService({
      db: deps.db,
      store: identityProviders,
      oidc: oidcClient,
      sessions: deps.sessions,
      projects: projectStore,
      now,
      audit,
      metrics,
      mfa,
      mfaRequired: deps.mfaRequired ?? 'off',
    })
  // LDAP 登录：与 OIDC 共用身份源存储与会话；明文 ldap:// 只在显式开关下允许。
  const ldapClient =
    deps.ldapClient ?? new LdapClient({ allowPlaintext: deps.ldapAllowPlaintext === true })
  const ldapService =
    deps.ldapService ??
    new LdapAuthService({
      db: deps.db,
      store: identityProviders,
      client: ldapClient,
      sessions: deps.sessions,
      projects: projectStore,
      // 与本地登录共用失败限流器；键带 `ldap|` 前缀，两套计数互不影响。
      rateLimiter,
      ipLimiter:
        deps.ldapLimiter ?? new SlidingWindowLimiter({ limit: 30, windowMs: 5 * 60_000 }, now),
      now,
      audit,
      metrics,
      mfa,
      mfaRequired: deps.mfaRequired ?? 'off',
    })
  // 管理台的连通性测试：注入的假目录多数只有 authenticate；缺省真实客户端
  // 自带 testConnection，测试场景可显式注入 ldapTester。
  const ldapTester: LdapConnectionTester =
    deps.ldapTester ??
    (typeof (ldapClient as Partial<LdapConnectionTester>).testConnection === 'function'
      ? (ldapClient as unknown as LdapConnectionTester)
      : new LdapClient({ allowPlaintext: deps.ldapAllowPlaintext === true }))
  // 过载保护：请求限流（IP/用户/路由组）+ 重活并发闸门。注入实例优先，
  // 否则按 protectionOptions（来自环境变量）新建；指标始终挂在同一个注册表上。
  const protection =
    deps.protection ?? new OverloadProtection({ ...deps.protectionOptions, metrics })
  const probeService = new ProbeService({
    env: process.env,
    metrics,
    ...(deps.probeCircuit?.failureThreshold === undefined
      ? {}
      : { circuitFailureThreshold: deps.probeCircuit.failureThreshold }),
    ...(deps.probeCircuit?.cooldownMs === undefined
      ? {}
      : { circuitCooldownMs: deps.probeCircuit.cooldownMs }),
  })
  const integrationStatus = new IntegrationStatusService({
    store: projectStore,
    secrets: secretsStore,
    probe: probeService,
  })
  const readiness = new ReadinessService({
    db: deps.db,
    store: projectStore,
    tenants: deps.tenants,
    metrics,
  })
  const ready = new ReadyService({
    db: deps.db,
    secretsKeyPresent: secretsKey !== null,
    probeDocker: deps.probeDocker,
    now,
  })
  metrics.set('ha_up', 'Gateway process is up', 1)
  metrics.set(
    'ha_tenants_configured',
    'Tenant ingress configured (1) or disabled (0)',
    deps.tenants === undefined ? 0 : 1,
  )

  if (deps.tenants !== undefined && deps.applyToTenant === undefined) {
    console.warn(
      '[secrets] applyToTenant 未接入：个人凭据只会写入数据库，不会热更新到用户卷',
    )
  }

  // The injected tenant logout bar is a plain `<form method="post">`: browsers
  // submit it with an empty body and `application/x-www-form-urlencoded`.
  // Without a parser Fastify answers 415 before the route runs. The body is
  // meaningless here, so parse it as an opaque string and discard it.
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_request, _body, done) => done(null, null),
  )

  // Browsers and some HTTP clients send `Content-Type: application/json` on
  // body-less DELETE requests. Fastify's stock JSON parser rejects the empty
  // body with FST_ERR_CTP_EMPTY_JSON_BODY (400); an empty body is meaningful
  // for those routes, so hand the handler `undefined`. Non-empty JSON keeps
  // the usual object shape, and malformed JSON still fails with Fastify's
  // native 400 (FST_ERR_CTP_INVALID_JSON_BODY).
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (_request, body, done) => {
      if (typeof body === 'string' && body.trim() === '') {
        done(null, undefined)
        return
      }
      try {
        // 与 Fastify 默认解析器同源：剥离 __proto__/constructor，避免原型污染。
        done(null, secureJson.parse(body as string, { protoAction: 'remove', constructorAction: 'remove' }))
      } catch {
        // Match Fastify's native body-parse failure (400), without copying its
        // internal FST error class.
        const error = new Error('Body is not valid JSON but content-type is set to \'application/json\'') as Error & {
          statusCode?: number
          code?: string
        }
        error.statusCode = 400
        error.code = 'FST_ERR_CTP_INVALID_JSON_BODY'
        done(error, undefined)
      }
    },
  )

  app.register(cookie)
  app.decorateRequest('user', null)
  app.decorate('db', deps.db)
  app.decorate('requireAuth', requireAuth)
  app.decorate('requireAdmin', requireAdmin)

  // 请求耗时起点；WeakMap 不挂在 request 上，避免污染装饰器类型/序列化。
  const requestStartedAt = new WeakMap<FastifyRequest, bigint>()
  // 与审计共享的关联 id（响应头 x-request-id），供请求日志关联。
  const requestIds = new WeakMap<FastifyRequest, string>()
  // 路由分类必须在最早的 onRequest 快照：租户代理后面会把 raw.url 改写成上游路径，
  // 到 onResponse 再分类就会把 `/t/*` 流量记成 api/other。
  const requestRouteClasses = new WeakMap<FastifyRequest, ReturnType<typeof classifyRouteClass>>()

  // 每条请求一个审计上下文（IP / UA / requestId），通过 AsyncLocalStorage
  // 传给 audit.record，避免给几十个调用点加 request 参数。回调式 hook 的
  // done() 在 run() 内调用，后续 hook 与 handler 的异步续体都在该上下文里。
  app.addHook('onRequest', (request, reply, done) => {
    const headerId = request.headers['x-request-id']
    const requestId =
      typeof headerId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(headerId.trim())
        ? headerId.trim()
        : randomUUID()
    requestIds.set(request, requestId)
    void reply.header('x-request-id', requestId)
    const userAgent = request.headers['user-agent']
    runWithRequestContext(
      {
        requestId,
        ip: typeof request.ip === 'string' && request.ip !== '' ? request.ip : null,
        userAgent: typeof userAgent === 'string' ? userAgent : null,
      },
      () => done(),
    )
  })

  app.addHook('onRequest', async (request) => {
    requestStartedAt.set(request, process.hrtime.bigint())
    requestRouteClasses.set(request, classifyRouteClass(request.raw.url ?? request.url))
  })

  // Resolve the session cookie once per request. Sessions.validate both
  // rejects invalid sessions and slides the expiry, so no separate touch is needed.
  app.addHook('onRequest', async (request, reply) => {
    const token = readCookie(request.headers.cookie, SESSION_COOKIE)
    if (token === undefined) return

    const session = deps.sessions.validate(token)
    if (session === null) return

    const row = deps.db
      .prepare(
        'select id, username, display_name, role_id, must_change_password from users where id = ?',
      )
      .get(session.userId) as AuthUserRow | undefined
    if (row === undefined) return

    request.user = {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      roleId: row.role_id,
      mustChangePassword: row.must_change_password === 1,
      sessionId: session.sessionId,
      mfaPending: session.mfaPending,
    }

    // Re-issue the same token with a fresh maxAge so an active browser does not
    // hit the cookie's absolute expiry. Routes that set or clear their own
    // session cookie (login/logout/change-password) are left alone.
    const path = request.url.split('?')[0] ?? request.url
    if (!COOKIE_SETTING_ROUTES.has(path) && !SSO_CALLBACK_PATH.test(path)) {
      reply.setCookie(SESSION_COOKIE, token, {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: cookieSecure,
        maxAge: sessionTtlSeconds,
      })
    }
  })

  // 过载保护的第一道门：在会话解析之后（匿名看 IP、登录用户看用户 id），
  // 租户入口之前。被拒请求直接 429 + Retry-After，不再进入鉴权/业务逻辑。
  app.addHook('onRequest', async (request, reply) => {
    if (!protection.enabled) return
    const path = request.url.split('?')[0] ?? request.url
    const decision = protection.checkRequest({
      ip: request.ip,
      userId: request.user?.id ?? null,
      method: request.method,
      path,
    })
    if (decision.allowed) return
    return reply
      .header('retry-after', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))))
      .code(429)
      .send({ error: 'rate_limited' })
  })

  // Tenant ingress must run as an onRequest hook (before Fastify parses bodies)
  // and after the session hook above so `request.user` is populated.
  if (deps.tenants !== undefined) {
    registerTenantProxy(app, {
      tenants: deps.tenants,
      audit,
      tenantPort: deps.tenantPort ?? DEFAULT_TENANT_PORT,
      now: () => now().getTime(),
      secureCookies: deps.tenantCookieSecure === true,
      loginUrl:
        deps.tenantPublicBaseUrl === undefined
          ? undefined
          : `${deps.tenantPublicBaseUrl.replace(/\/+$/, '')}/login`,
    })
  }

  // API responses carry session-authenticated data and must never be cached.
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.url.startsWith('/api/')) {
      void reply.header('cache-control', 'no-store')
      void reply.header('pragma', 'no-cache')
      // 安全基线：JSON 响应不允许被嗅探、嵌入或当作文档执行。
      // CSP 只加在 /api/ 上；租户入口 /t/** 是真正的前端页面，不能套 default-src 'none'。
      void reply.header('x-content-type-options', 'nosniff')
      void reply.header('referrer-policy', 'no-referrer')
      void reply.header('x-frame-options', 'DENY')
      void reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'")
      // 仅在请求确为 HTTPS 时下发 HSTS（信任 X-Forwarded-Proto，见 TRUST_PROXY）。
      if (request.protocol === 'https') {
        void reply.header('strict-transport-security', 'max-age=31536000')
      }
    }
    return payload
  })

  // HTTP 指标 + 结构化请求日志。路由模板不含具体 ID/查询串，避免标签基数爆炸
  // 与把令牌写进日志；请求头、Cookie、正文一概不记录。
  app.addHook('onResponse', async (request, reply) => {
    const startedAt = requestStartedAt.get(request)
    const durationSeconds =
      startedAt === undefined ? 0 : Number(process.hrtime.bigint() - startedAt) / 1e9
    const route = request.routeOptions.url ?? 'unmatched'
    const method = request.method
    metrics.inc('ha_http_requests_total', 'HTTP requests by method, route and status', {
      method,
      route,
      status: String(reply.statusCode),
    })
    metrics.observe(
      'ha_http_request_duration_seconds',
      'HTTP request duration in seconds',
      durationSeconds,
      { method, route },
    )
    if (deps.logger !== undefined && deps.logger !== false && !HEALTH_ROUTES.has(route)) {
      request.log.info(
        {
          requestId: requestIds.get(request) ?? request.id,
          method,
          route,
          status: reply.statusCode,
          durationMs: Math.round(durationSeconds * 1000),
          userId: request.user?.id ?? null,
        },
        'http_request',
      )
    }

    // 用量账本：record 内部吞掉所有异常；hijack 的 `/t/*` 响应同样会走到这里。
    usage.record({
      routeClass:
        requestRouteClasses.get(request) ?? classifyRouteClass(request.raw.url ?? request.url),
      userId: request.user?.id ?? null,
      apiKeyId: request.apiKey?.id ?? null,
      statusClass: statusClassOf(reply.statusCode, reply.raw.writableEnded),
      durationMs: durationSeconds * 1000,
    })
  })

  // 进程关闭/测试收尾时冲刷最后一个刷盘窗口；重复调用是空操作。
  app.addHook('onClose', async () => {
    usage.flush()
  })

  // Everything except public routes requires a session; users flagged for a
  // password change may only reach me/logout/change-password. Every /api/admin
  // route then requires an admin-kind role (checked per request), and admin
  // writes need a matching csrf double-submit token. Authorization runs before
  // csrf so a non-admin never reaches the write path at all.
  app.addHook('preHandler', async (request, reply) => {
    const route = request.routeOptions.url ?? ''
    // Prometheus 抓取不需要会话：配置令牌后 `/metrics` 只认 Bearer。
    if (route === METRICS_ROUTE && deps.metricsToken !== undefined && deps.metricsToken !== '') {
      if (metricsTokenMatches(request, deps.metricsToken)) return
      reply.code(401).send({ error: 'unauthorized' })
      return
    }
    // 对外 Open API 只认 Bearer key（会话 Cookie 无效）：在统一登录守卫之前
    // 解析身份并按 key 限流，之后由路由级 scope 守卫继续收窄。契约本体匿名可读。
    if (route.startsWith('/api/open/')) {
      if (route === OPEN_API_DOCUMENT_PATH) return
      authenticateOpenApi({ store: apiKeyStore, limiter: openApiLimiter, now }, request, reply)
      return
    }
    if (PUBLIC_ROUTES.has(route)) return
    await app.requireAuth(request, reply)
    if (reply.sent) return
    if (route === METRICS_ROUTE || isAdminRoute(route)) {
      await app.requireAdmin(request, reply)
      if (reply.sent) return
    }
    assertCsrf(request, reply)
  })

  registerHealthRoutes(app, {
    db: deps.db,
    metrics,
    ready,
    now,
  })

  registerAuthRoutes(app, {
    db: deps.db,
    sessions: deps.sessions,
    rateLimiter,
    loginGate: protection.gate('login'),
    metrics,
    now,
    cookieSecure,
    sessionTtlSeconds,
    mfa,
    audit,
    mfaRequired: deps.mfaRequired ?? 'off',
  })

  registerAuthSsoRoutes(app, {
    service: ssoService,
    limiter:
      deps.ssoLimiter ?? new SlidingWindowLimiter({ limit: 30, windowMs: 5 * 60_000 }, now),
    cookieSecure,
    sessionTtlSeconds,
    publicBaseUrl: deps.tenantPublicBaseUrl ?? '',
  })

  registerAuthLdapRoutes(app, {
    service: ldapService,
    loginGate: protection.gate('login'),
    cookieSecure,
    sessionTtlSeconds,
  })

  registerAdminUserRoutes(app, {
    db: deps.db,
    sessions: deps.sessions,
    audit,
    now,
    tenants: deps.tenants,
  })

  registerAdminRoleRoutes(app, {
    db: deps.db,
    audit,
  })

  registerAdminAuditRoutes(app, { audit, verifyGate: protection.gate('heavy') })

  // 个人审计自助视图（数据范围 self），任何登录用户只看自己的事件。
  registerMeAuditRoutes(app, { audit })

  // 用户首页（角色、有效能力、工作区状态、起步样例），所有登录用户只读可用。
  registerMeHomeRoutes(app, { db: deps.db, tenants: deps.tenants })

  // Registered even without a tenant service so the admin UI gets an explicit
  // 503 tenants_unavailable instead of a confusing 404.
  registerAdminTenantRoutes(app, {
    db: deps.db,
    tenants: deps.tenants,
    containerGate: protection.gate('container'),
  })

  registerSecretRoutes(app, {
    store: secretsStore,
    key: secretsKey,
    applyToTenant: deps.applyToTenant ?? (async () => {}),
    audit,
  })

  registerProjectRoutes(app, { store: projectStore, audit, webhooks })
  registerProjectMemberRoutes(app, {
    store: projectStore,
    audit,
    webhooks,
    onMembersChanged: (projectId) => readiness.invalidate(projectId),
  })
  registerProjectIntegrationRoutes(app, {
    store: projectStore,
    status: integrationStatus,
    audit,
    webhooks,
  })
  registerProjectReadinessRoutes(app, {
    store: projectStore,
    readiness,
    checkGate: protection.gate('supply'),
  })

  registerAdminApiKeyRoutes(app, { store: apiKeyStore, audit, now, webhooks })
  registerAdminWebhookRoutes(app, { webhooks, projects: projectStore, audit })
  registerAdminIdentityProviderRoutes(app, {
    db: deps.db,
    store: identityProviders,
    oidc: oidcClient,
    audit,
    now,
    ldapAllowPlaintext: deps.ldapAllowPlaintext === true,
    testLdapConnection: (config) => ldapTester.testConnection(config),
  })
  registerOpenApiRoutes(app, {
    projects: projectStore,
    integrations: integrationStatus,
    readiness,
    audit,
    webhooks,
  })

  registerOrgRoutes(app, { db: deps.db, audit })

  registerContextRoutes(app, {
    store: contextStore,
    projects: projectStore,
    audit,
    exportGate: protection.gate('export'),
    ...(deps.contextBudget === undefined ? {} : { budget: deps.contextBudget }),
    ...(deps.contextExportDir === undefined ? {} : { exportDir: deps.contextExportDir }),
  })

  registerKbRoutes(app, { store: kbStore, projects: projectStore, org: orgStore, audit, now })

  registerAdminSystemRoutes(app, { protection, probe: probeService, now })

  // 用量报表：summary + day/user/route 分组；统一走 report 闸门（容量 1）。
  registerAdminUsageRoutes(app, {
    store: usageStore,
    now,
    reportGate: protection.gate('report'),
  })

  return app
}
