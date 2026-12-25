/** Runtime configuration sourced from the environment, with safe defaults for local development. */
export interface AppConfig {
  port: number
  dbPath: string
  cookieSecure: boolean
  sessionTtlHours: number
  sessionTtlMs: number
  /** Fastify trustProxy setting: false, true, or a list of trusted proxy CIDRs. */
  trustProxy: boolean | string[]
  /** dsh runtime port inside each tenant container (TENANT_PORT). */
  tenantPort: number
  /**
   * Public base URL of the gateway (TENANT_PUBLIC_BASE_URL), e.g.
   * `https://dsh.example`. Used to build the container's advertised
   * `HA_PUBLIC_URL`; empty is acceptable for local runs but a real
   * deployment should set it. The ingress path prefix itself is fixed
   * (`/t/<username>/`) and does not depend on this value.
   */
  tenantPublicBaseUrl: string
  /** Tenant runtime image (RUNTIME_IMAGE); must match the proxy's `hundred-artisans-runtime:<tag>` allowlist. */
  tenantImage: string
  /**
   * 模型配置覆盖层（TENANT_MODEL_PATCH_B64，base64 编码的 dsh `--patch` YAML）。
   * 为空表示不注入，租户 UI 里就没有可选模型。内容含模型网关 apiKey，只走环境变量，
   * 不落库、不打印；启动日志只记录是否配置。
   */
  tenantModelPatchB64: string | undefined
  /**
   * 模型网关 apiKey（TENANT_MODEL_API_KEY）。dsh 的 provider 配置用 `apiKeyEnv`
   * 引用一个环境变量名，入口脚本把这个值导出到该变量名下再启动 dsh。与 patch 一起配置，
   * 只缺 key 时租户会启动失败而不是静默无模型。
   */
  tenantModelApiKey: string | undefined
  /**
   * 团队只读 DB 口令（HA_DBQ_PASS）。注入每个租户容器的 `DBQ_PASS`，供
   * `enterprise_dbq` / `enterprise_db_schema` 只读取证使用。只放团队只读账号口令，
   * 不放任何个人口令；只走环境变量，不落库、不打印，启动日志只记录是否配置。
   */
  tenantDbqPass: string | undefined
  /** 空闲回收的窗口（分钟，IDLE_STOP_MINUTES），默认 30。 */
  idleStopMinutes: number
  /** 由 `idleStopMinutes` 派生的毫秒值，供回收器直接使用。 */
  idleStopMs: number
  /**
   * 每个用户生效上下文的总预算（字符，CONTEXT_MAX_CHARS），默认 12000。
   * 超过预算的笔记整条省略，绝不截断正文；夜间任务须在预算内合并/精简。
   */
  contextMaxChars: number
  /** 上下文 Markdown 快照的导出目录（CONTEXT_EXPORT_DIR），默认 /data/context-export。 */
  contextExportDir: string
  /** 结构化日志级别（HA_LOG_LEVEL），默认 info；silent 关闭请求日志。 */
  logLevel: string
  /**
   * `/metrics` 的可选 Bearer 令牌（HA_METRICS_TOKEN）。设置后只接受
   * `Authorization: Bearer <token>`；未设置时要求管理员会话。
   */
  metricsToken: string | undefined
  /**
   * 审计哈希链的 HMAC 密钥（HA_AUDIT_HMAC_KEY，单行、≥16 字符）。
   * 未设置时从 HA_SECRETS_KEY 派生；两者都没有则退化为纯 SHA-256 链
   * （只能发现误改，挡不住能改库的攻击者）。只走环境变量，不落库、不打印。
   */
  auditHmacKey: string | undefined
  /** 审计热库保留天数（HA_AUDIT_RETENTION_DAYS），默认 180。 */
  auditRetentionDays: number
  /**
   * 是否强制 TOTP MFA（HA_MFA_REQUIRED）：off（默认）/ admins / all。
   * 仅当网关配置了 secrets 主密钥时才真正生效；未配置时启动告警并视为 off，
   * 避免“强制”把所有人锁在门外。
   */
  mfaRequired: MfaRequirement
  /**
   * 过载保护开关（HA_RATE_LIMIT=off 关闭请求限流与并发闸门）。
   * 默认开启：匿名 300 次/分钟/IP、登录用户 1200 次/分钟。
   */
  rateLimitEnabled: boolean
  rateLimitIpPerMinute: number
  rateLimitUserPerMinute: number
  /** 上下文导出并发上限（HA_EXPORT_CONCURRENCY），默认 1。 */
  exportConcurrency: number
  /** 集成探测连续失败熔断阈值（HA_PROBE_FAILURE_THRESHOLD），默认 3。 */
  probeFailureThreshold: number
  /** 集成探测熔断冷却毫秒数（HA_PROBE_COOLDOWN_MS），默认 60000。 */
  probeCooldownMs: number
  /**
   * Webhook 是否允许 http://（HA_WEBHOOK_ALLOW_HTTP=1，仅内网联调）。
   * 生产保持默认 false：对外回调必须走 TLS。
   */
  webhookAllowHttp: boolean
  /**
   * Webhook 是否允许解析到回环/私网地址（HA_WEBHOOK_ALLOW_PRIVATE=1）。
   * 默认 false 防 SSRF；只有本地/内网验收时才显式打开。
   */
  webhookAllowPrivate: boolean
  /** 单次 Webhook 投递超时（HA_WEBHOOK_TIMEOUT_MS），默认 5000。 */
  webhookTimeoutMs: number
  /** Webhook 最大尝试次数（HA_WEBHOOK_MAX_ATTEMPTS），默认 8，超过进入 dead。 */
  webhookMaxAttempts: number
  /** Webhook 投递器扫描间隔（HA_WEBHOOK_TICK_MS），默认 5000。 */
  webhookTickMs: number
  /**
   * SSO 是否允许 http:// 的 OIDC issuer（HA_SSO_ALLOW_HTTP=1，仅内网联调）。
   * 生产保持默认 false：IdP 与 token/jwks 端点必须走 TLS。
   */
  ssoAllowHttp: boolean
  /**
   * LDAP 是否允许明文 ldap://（HA_LDAP_ALLOW_PLAINTEXT=1，仅内网联调）。
   * 生产保持默认 false：目录连接必须走 ldaps://，不提供「跳过证书校验」开关。
   */
  ldapAllowPlaintext: boolean
  /** 用量采集刷盘间隔（HA_USAGE_FLUSH_MS），默认 30000；崩溃最多丢一个窗口。 */
  usageFlushMs: number
  /**
   * 用量明细保留天数（HA_USAGE_RETENTION_DAYS），默认 120。
   * 必须 ≥ 报表窗口上限 92 天（USAGE_MAX_WINDOW_DAYS），否则窗口尾部查不到数据。
   */
  usageRetentionDays: number
}

export type MfaRequirement = 'off' | 'admins' | 'all'

const DEFAULT_PORT = 8080
const DEFAULT_DB_PATH = 'hundred-artisans.db'
const DEFAULT_SESSION_TTL_HOURS = 8
const DEFAULT_TENANT_PORT = 3080
const DEFAULT_RUNTIME_IMAGE = 'hundred-artisans-runtime:0.2.2-rc.5'
const DEFAULT_IDLE_STOP_MINUTES = 30
const DEFAULT_CONTEXT_MAX_CHARS = 12000
const DEFAULT_CONTEXT_EXPORT_DIR = '/data/context-export'
const DEFAULT_LOG_LEVEL = 'info'
const LOG_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
const DEFAULT_AUDIT_RETENTION_DAYS = 180
const DEFAULT_RATE_LIMIT_IP_PER_MINUTE = 300
const DEFAULT_RATE_LIMIT_USER_PER_MINUTE = 1200
const DEFAULT_EXPORT_CONCURRENCY = 1
const DEFAULT_PROBE_FAILURE_THRESHOLD = 3
const DEFAULT_PROBE_COOLDOWN_MS = 60_000
const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000
const DEFAULT_WEBHOOK_MAX_ATTEMPTS = 8
const DEFAULT_WEBHOOK_TICK_MS = 5_000
const DEFAULT_USAGE_FLUSH_MS = 30_000
const DEFAULT_USAGE_RETENTION_DAYS = 120
/** 报表窗口硬上限（见 @hundred-artisans/shared 的 USAGE_MAX_WINDOW_DAYS）。 */
const MIN_USAGE_RETENTION_DAYS = 92

function parsePositiveNumber(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number, got ${JSON.stringify(raw)}`)
  }
  return value
}

/**
 * Defaults to Secure in production (NODE_ENV === 'production'); an explicit
 * COOKIE_SECURE=true|false overrides it. Production deployments must terminate
 * TLS in front of the gateway for a Secure cookie to reach the client.
 */
function defaultCookieSecure(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === 'production'
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === '') return fallback
  return raw === 'true' || raw === '1'
}

/**
 * TRUST_PROXY=false (default) ignores X-Forwarded-For, which is safest when the
 * gateway is directly exposed. Production sits behind nginx and must set
 * TRUST_PROXY=true or a comma-separated list of trusted proxy CIDRs so
 * `request.ip` (the rate-limit key) reflects the real client instead of nginx.
 */
function parseTrustProxy(raw: string | undefined): boolean | string[] {
  if (raw === undefined || raw === '') return false
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
  return entries.length === 0 ? false : entries
}

/**
 * TENANT_MODEL_PATCH_B64 必须是单行标准 base64（换行会让容器 Env 无法承载）。
 * 内容本体不在网关解析，交给容器内 dsh 的 `--patch` 覆盖层；这里只拒绝明显写坏的配置，
 * 避免每个租户容器都在启动期 crash-loop。
 */
function parseModelPatchB64(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || raw.length % 4 !== 0) {
    throw new Error('TENANT_MODEL_PATCH_B64 must be a single-line base64 string')
  }
  return raw
}

function parseModelApiKey(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined
  // 单行：环境变量不能带换行；其余字符留给模型网关自己校验。
  if (/[\r\n]/.test(raw)) {
    throw new Error('TENANT_MODEL_API_KEY must be a single line')
  }
  return raw
}

function parseDbqPass(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined
  if (/[\r\n]/.test(raw)) {
    throw new Error('HA_DBQ_PASS must be a single line')
  }
  return raw
}

function parseLogLevel(raw: string | undefined): string {
  const value =
    raw === undefined || raw.trim() === '' ? DEFAULT_LOG_LEVEL : raw.trim().toLowerCase()
  if (!LOG_LEVELS.has(value)) {
    throw new Error(
      `HA_LOG_LEVEL must be one of ${[...LOG_LEVELS].join(', ')}, got ${JSON.stringify(raw)}`,
    )
  }
  return value
}

function parseMetricsToken(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined
  // 环境变量不能带换行；令牌内容不在网关解析，只要求单行。
  if (/[\r\n]/.test(raw)) throw new Error('HA_METRICS_TOKEN must be a single line')
  return raw
}

/** HA_RATE_LIMIT 缺省开启；只有显式 off/false/0 关闭。 */
function parseRateLimitEnabled(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === '') return true
  const value = raw.trim().toLowerCase()
  return value !== 'off' && value !== 'false' && value !== '0'
}

function parseMfaRequired(raw: string | undefined): MfaRequirement {
  if (raw === undefined || raw.trim() === '') return 'off'
  const value = raw.trim().toLowerCase()
  if (value === 'off' || value === 'admins' || value === 'all') return value
  throw new Error(
    `HA_MFA_REQUIRED must be one of off, admins, all, got ${JSON.stringify(raw)}`,
  )
}

function parseAuditHmacKey(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined
  if (/[\r\n]/.test(raw)) throw new Error('HA_AUDIT_HMAC_KEY must be a single line')
  if (raw.length < 16) {
    throw new Error('HA_AUDIT_HMAC_KEY must be at least 16 characters')
  }
  return raw
}

/**
 * Reads PORT, DB_PATH, COOKIE_SECURE, SESSION_TTL_HOURS, TRUST_PROXY and
 * IDLE_STOP_MINUTES from the environment.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const sessionTtlHours = parsePositiveNumber(
    env.SESSION_TTL_HOURS,
    DEFAULT_SESSION_TTL_HOURS,
    'SESSION_TTL_HOURS',
  )
  const idleStopMinutes = parsePositiveNumber(
    env.IDLE_STOP_MINUTES,
    DEFAULT_IDLE_STOP_MINUTES,
    'IDLE_STOP_MINUTES',
  )
  const usageRetentionDays = parsePositiveNumber(
    env.HA_USAGE_RETENTION_DAYS,
    DEFAULT_USAGE_RETENTION_DAYS,
    'HA_USAGE_RETENTION_DAYS',
  )
  if (usageRetentionDays < MIN_USAGE_RETENTION_DAYS) {
    throw new Error(
      `HA_USAGE_RETENTION_DAYS must be >= ${MIN_USAGE_RETENTION_DAYS} (the report window cap), got ${usageRetentionDays}`,
    )
  }
  return {
    port: parsePositiveNumber(env.PORT, DEFAULT_PORT, 'PORT'),
    dbPath: env.DB_PATH === undefined || env.DB_PATH === '' ? DEFAULT_DB_PATH : env.DB_PATH,
    cookieSecure: parseBoolean(env.COOKIE_SECURE, defaultCookieSecure(env)),
    sessionTtlHours,
    sessionTtlMs: sessionTtlHours * 60 * 60 * 1000,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    tenantPort: parseTenantPort(env.TENANT_PORT),
    tenantPublicBaseUrl: (env.TENANT_PUBLIC_BASE_URL ?? '').replace(/\/+$/, ''),
    tenantImage:
      env.RUNTIME_IMAGE === undefined || env.RUNTIME_IMAGE === ''
        ? DEFAULT_RUNTIME_IMAGE
        : env.RUNTIME_IMAGE,
    tenantModelPatchB64: parseModelPatchB64(env.TENANT_MODEL_PATCH_B64),
    tenantModelApiKey: parseModelApiKey(env.TENANT_MODEL_API_KEY),
    tenantDbqPass: parseDbqPass(env.HA_DBQ_PASS),
    idleStopMinutes,
    idleStopMs: idleStopMinutes * 60 * 1000,
    contextMaxChars: parsePositiveNumber(
      env.CONTEXT_MAX_CHARS,
      DEFAULT_CONTEXT_MAX_CHARS,
      'CONTEXT_MAX_CHARS',
    ),
    contextExportDir:
      env.CONTEXT_EXPORT_DIR === undefined || env.CONTEXT_EXPORT_DIR === ''
        ? DEFAULT_CONTEXT_EXPORT_DIR
        : env.CONTEXT_EXPORT_DIR,
    logLevel: parseLogLevel(env.HA_LOG_LEVEL),
    metricsToken: parseMetricsToken(env.HA_METRICS_TOKEN),
    auditHmacKey: parseAuditHmacKey(env.HA_AUDIT_HMAC_KEY),
    auditRetentionDays: parsePositiveNumber(
      env.HA_AUDIT_RETENTION_DAYS,
      DEFAULT_AUDIT_RETENTION_DAYS,
      'HA_AUDIT_RETENTION_DAYS',
    ),
    mfaRequired: parseMfaRequired(env.HA_MFA_REQUIRED),
    rateLimitEnabled: parseRateLimitEnabled(env.HA_RATE_LIMIT),
    rateLimitIpPerMinute: parsePositiveNumber(
      env.HA_RATE_LIMIT_IP_PER_MIN,
      DEFAULT_RATE_LIMIT_IP_PER_MINUTE,
      'HA_RATE_LIMIT_IP_PER_MIN',
    ),
    rateLimitUserPerMinute: parsePositiveNumber(
      env.HA_RATE_LIMIT_USER_PER_MIN,
      DEFAULT_RATE_LIMIT_USER_PER_MINUTE,
      'HA_RATE_LIMIT_USER_PER_MIN',
    ),
    exportConcurrency: parsePositiveNumber(
      env.HA_EXPORT_CONCURRENCY,
      DEFAULT_EXPORT_CONCURRENCY,
      'HA_EXPORT_CONCURRENCY',
    ),
    probeFailureThreshold: parsePositiveNumber(
      env.HA_PROBE_FAILURE_THRESHOLD,
      DEFAULT_PROBE_FAILURE_THRESHOLD,
      'HA_PROBE_FAILURE_THRESHOLD',
    ),
    probeCooldownMs: parsePositiveNumber(
      env.HA_PROBE_COOLDOWN_MS,
      DEFAULT_PROBE_COOLDOWN_MS,
      'HA_PROBE_COOLDOWN_MS',
    ),
    webhookAllowHttp: parseBoolean(env.HA_WEBHOOK_ALLOW_HTTP, false),
    webhookAllowPrivate: parseBoolean(env.HA_WEBHOOK_ALLOW_PRIVATE, false),
    webhookTimeoutMs: parsePositiveNumber(
      env.HA_WEBHOOK_TIMEOUT_MS,
      DEFAULT_WEBHOOK_TIMEOUT_MS,
      'HA_WEBHOOK_TIMEOUT_MS',
    ),
    webhookMaxAttempts: parsePositiveNumber(
      env.HA_WEBHOOK_MAX_ATTEMPTS,
      DEFAULT_WEBHOOK_MAX_ATTEMPTS,
      'HA_WEBHOOK_MAX_ATTEMPTS',
    ),
    webhookTickMs: parsePositiveNumber(
      env.HA_WEBHOOK_TICK_MS,
      DEFAULT_WEBHOOK_TICK_MS,
      'HA_WEBHOOK_TICK_MS',
    ),
    ssoAllowHttp: parseBoolean(env.HA_SSO_ALLOW_HTTP, false),
    ldapAllowPlaintext: parseBoolean(env.HA_LDAP_ALLOW_PLAINTEXT, false),
    usageFlushMs: parsePositiveNumber(
      env.HA_USAGE_FLUSH_MS,
      DEFAULT_USAGE_FLUSH_MS,
      'HA_USAGE_FLUSH_MS',
    ),
    usageRetentionDays,
  }
}

/**
 * dsh 的 Host/Origin 围栏要求浏览器 authority 在 `--trusted-host` 里（广告 ≠ 信任）。
 * 可由 `TENANT_TRUSTED_HOSTS`（逗号分隔）显式给出，或从公开基址推导 host。
 */
export function resolveTrustedHosts(env: NodeJS.ProcessEnv, publicBaseUrl: string): string[] {
  const hosts = (env.TENANT_TRUSTED_HOSTS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
  if (publicBaseUrl !== '') {
    try {
      hosts.push(new URL(publicBaseUrl).host)
    } catch {
      // 非法 URL 由 assertTenantConfig 在启用入口时拒绝；此处不额外放宽信任。
    }
  }
  return [...new Set(hosts)]
}

/**
 * 入口启用（`DOCKER_PROXY_URL`）或生产环境的启动校验。失败即抛错，不静默降级：
 * - 生产环境必须配置 Docker 代理，否则 `/t/` 会静默 404；
 * - `TENANT_PUBLIC_BASE_URL` 必须是可解析的绝对 http(s) URL；
 * - dsh trusted-host 解析结果不能为空，否则所有 POST/WS 都会被围栏 403。
 *
 * 非生产且未配置 Docker 代理（纯 API 本地开发）保持宽松。
 */
export function assertTenantConfig(config: AppConfig, env: NodeJS.ProcessEnv): void {
  const ingressEnabled = env.DOCKER_PROXY_URL !== undefined && env.DOCKER_PROXY_URL !== ''
  const production = env.NODE_ENV === 'production'
  if (!production && !ingressEnabled) return

  if (!ingressEnabled) {
    throw new Error('DOCKER_PROXY_URL is required in production: tenant ingress would silently 404')
  }

  let parsed: URL
  try {
    parsed = new URL(config.tenantPublicBaseUrl)
  } catch {
    throw new Error(
      'TENANT_PUBLIC_BASE_URL must be an absolute http(s) URL when tenant ingress is enabled',
    )
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.host === '') {
    throw new Error(
      'TENANT_PUBLIC_BASE_URL must be an absolute http(s) URL when tenant ingress is enabled',
    )
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(
      'TENANT_PUBLIC_BASE_URL must not contain credentials: it is written into each tenant container env',
    )
  }

  // 生产环境必须是对外可达的地址：localhost/回环只在本机有意义，租户容器广告出去的
  // HA_PUBLIC_URL 在浏览器里不可达，属于部署错误而不是运行期可恢复的配置。
  if (production && isLocalHost(parsed)) {
    throw new Error(
      'TENANT_PUBLIC_BASE_URL must not point at localhost/loopback in production: set the externally reachable http(s) URL',
    )
  }

  if (resolveTrustedHosts(env, config.tenantPublicBaseUrl).length === 0) {
    throw new Error(
      'TENANT_TRUSTED_HOSTS must list at least one authority when tenant ingress is enabled',
    )
  }
}

/** localhost / 127.0.0.0/8 / ::1 / 0.0.0.0 都视为本机地址（生产不可用）。 */
function isLocalHost(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host === '0.0.0.0' || host === '::1') return true
  return /^127\./.test(host)
}

function parseTenantPort(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_TENANT_PORT
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0 || value > 65_535) {
    throw new Error(`TENANT_PORT must be a TCP port number, got ${JSON.stringify(raw)}`)
  }
  return value
}
