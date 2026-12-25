import { assertTenantConfig, loadConfig, resolveTrustedHosts } from './config.js'
import { openDb, migrate } from './db.js'
import { AuditLog, resolveAuditKeyFromEnv } from './audit.js'
import { SessionStore } from './auth/sessions.js'
import { composeForUser } from './context/compose.js'
import { ContextStore } from './context/store.js'
import { buildApp } from './http/app.js'
import { activeSocketCount, createTenantUpgradeHandler } from './http/routes.tenant-proxy.js'
import { pingDockerProxyFromEnv } from './runtime/docker-client.js'
import { createTenantRuntime } from './runtime/docker-runtime.js'
import { IdleReaper } from './runtime/idle-reaper.js'
import { resolveSkillsForUser } from './runtime/role-skills.js'
import { TenantService } from './runtime/tenant-service.js'
import { SecretsStore } from './secrets/store.js'
import { UsageCollector } from './usage/collector.js'
import { UsageStore } from './usage/store.js'

const config = loadConfig()
// 入口启用/生产环境配置不全时直接拒绝启动，避免租户入口静默 404 或围栏全 403。
assertTenantConfig(config, process.env)
const db = openDb(config.dbPath)
const migrationResult = migrate(db)
if (migrationResult.applied.length > 0) {
  // 排障证据：升级后先看这一行，确认应用了哪些迁移、迁移前快照落在哪。
  process.stderr.write(
    `gateway: applied migrations ${migrationResult.applied.join(', ')}` +
      `${migrationResult.backupPath === null ? '' : `; pre-migration backup ${migrationResult.backupPath}`}\n`,
  )
}

const sessions = new SessionStore(db, config.sessionTtlMs)
// 审计哈希链密钥：显式 HA_AUDIT_HMAC_KEY 优先，其次由 secrets 主密钥派生；
// 都没有时退化为 SHA-256 链（见 docs/runtime/audit.md 的已知边界）。
const audit = new AuditLog(db, undefined, { hmacKey: resolveAuditKeyFromEnv(process.env) })
// 用量账本：HTTP 采集与租户运行区间共用同一个缓冲/刷盘器。
// 失败只写固定错误码（不带异常消息），绝不把背景观测故障升级为请求故障。
const usage = new UsageCollector(new UsageStore(db), {
  now: () => new Date(),
  retentionDays: config.usageRetentionDays,
  onError: (operation) => {
    process.stderr.write(`gateway: usage collector error (${operation})\n`)
  },
})

/**
 * 租户反代需要受限 Docker 代理；没有 `DOCKER_PROXY_URL` 的环境（纯 API 本地开发）
 * 只少注册 `/t/` 入口，不影响其余功能。部署必须配置它。
 *
 * 空闲回收（Task 8）拿到 `tenants` 后由本文件启动定时器。
 */
function buildTenantService(): TenantService | undefined {
  if (process.env.DOCKER_PROXY_URL === undefined || process.env.DOCKER_PROXY_URL === '') {
    process.stderr.write('gateway: DOCKER_PROXY_URL not set; tenant ingress disabled\n')
    return undefined
  }
  const runtime = createTenantRuntime(process.env)
  const contextStore = new ContextStore(db)
  return new TenantService({
    db,
    runtime,
    audit,
    now: () => new Date(),
    image: config.tenantImage,
    publicUrlBase: config.tenantPublicBaseUrl,
    trustedHosts: resolveTrustedHosts(process.env, config.tenantPublicBaseUrl),
    modelPatchB64: config.tenantModelPatchB64,
    modelApiKey: config.tenantModelApiKey,
    dbqPass: config.tenantDbqPass,
    resolveSkills: (userId: number) => resolveSkillsForUser(db, userId),
    // 每次 ensure 重新合成：笔记变化改变指纹，驱动据此重建容器（下次访问生效）。
    // 角色未知（roleId 为 null）时传 0：roleChain(0) 为空，只是不叠加角色层。
    resolveContext: (userId: number, roleId: number | null) => {
      const effective = composeForUser(contextStore, userId, roleId ?? 0, {
        budget: config.contextMaxChars,
      })
      if (effective.markdown === '') return undefined
      return { markdown: effective.markdown, fingerprint: effective.fingerprint }
    },
    secrets: new SecretsStore(db),
    usage,
  })
}

const tenants = buildTenantService()

/**
 * 启动对账：网关停机期间租户可能被回收或自愈，账本里的「未结束区间」
 * 与实际运行列表对齐（补关/按最近审计时间补开）。失败只告警。
 */
if (tenants !== undefined) {
  const reconciled = usage.reconcile(tenants.listRunning())
  if (reconciled.opened > 0 || reconciled.closed > 0) {
    process.stderr.write(
      `gateway: reconciled usage tenant sessions (opened=${reconciled.opened}, closed=${reconciled.closed})\n`,
    )
  }
}

/**
 * 空闲回收的 tick：60 秒。回收窗口以分钟计（默认 30），一分钟粒度足够；
 * 定时器 `unref()`，不会单独撑住进程存活。
 */
const IDLE_REAPER_TICK_MS = 60_000

let reaperTimer: NodeJS.Timeout | null = null
if (tenants !== undefined) {
  const reaper = new IdleReaper({
    tenants,
    audit,
    now: () => new Date(),
    idleMs: config.idleStopMs,
    activeSockets: activeSocketCount,
  })
  reaperTimer = setInterval(() => {
    // 只记录固定错误码：拒绝原因可能含令牌/IP，绝不打印。
    void reaper.runOnce().catch(() => {
      process.stderr.write('gateway: idle reaper run failed (idle_reaper_error)\n')
    })
  }, IDLE_REAPER_TICK_MS)
  reaperTimer.unref()
}

const app = buildApp({
  db,
  sessions,
  audit,
  cookieSecure: config.cookieSecure,
  sessionTtlSeconds: config.sessionTtlHours * 60 * 60,
  trustProxy: config.trustProxy,
  tenants,
  tenantPort: config.tenantPort,
  contextBudget: config.contextMaxChars,
  contextExportDir: config.contextExportDir,
  // 公开基址是 https 时，浏览器收到的 dsh 会话 Cookie 必须带 Secure（TLS 在前置代理终止）。
  tenantCookieSecure: config.tenantPublicBaseUrl.startsWith('https:'),
  tenantPublicBaseUrl: config.tenantPublicBaseUrl,
  logger: config.logLevel === 'silent' ? false : { level: config.logLevel },
  metricsToken: config.metricsToken,
  mfaRequired: config.mfaRequired,
  protectionOptions: {
    enabled: config.rateLimitEnabled,
    ipPerMinute: config.rateLimitIpPerMinute,
    userPerMinute: config.rateLimitUserPerMinute,
    gateCapacities: { export: config.exportConcurrency },
  },
  probeCircuit: {
    failureThreshold: config.probeFailureThreshold,
    cooldownMs: config.probeCooldownMs,
  },
  // 租户入口启用时才探测 docker-proxy；纯 API 模式在 /readyz 里标记 disabled。
  probeDocker: tenants === undefined ? undefined : () => pingDockerProxyFromEnv(process.env),
  // 保存凭据后热写入用户卷；未启用租户入口时保持空操作（AppDeps 默认值）。
  applyToTenant:
    tenants === undefined ? undefined : (userId: number) => tenants.applySecretsForUser(userId),
  // Webhook：默认只允许 https 公网地址；联调可显式放开（见 config.ts 注释）。
  webhookPolicy: {
    allowHttp: config.webhookAllowHttp,
    allowPrivate: config.webhookAllowPrivate,
  },
  webhookTimeoutMs: config.webhookTimeoutMs,
  webhookMaxAttempts: config.webhookMaxAttempts,
  // SSO：默认只允许 https IdP；dev/E2E 用 HA_SSO_ALLOW_HTTP=1 放开 http。
  ssoAllowHttp: config.ssoAllowHttp,
  // LDAP：默认只允许 ldaps://；dev/E2E 用 HA_LDAP_ALLOW_PLAINTEXT=1 放开明文。
  ldapAllowPlaintext: config.ldapAllowPlaintext,
  usage,
})

/**
 * 用量刷盘器：与其它后台定时器一样 `unref()`；每轮冲刷内存聚合，
 * 并按 24h 节流执行过期清理（保留期由 HA_USAGE_RETENTION_DAYS 控制）。
 */
let usageTimer: NodeJS.Timeout | null = null
{
  usageTimer = setInterval(() => {
    usage.flush()
    usage.pruneIfDue()
  }, config.usageFlushMs)
  usageTimer.unref()
}

/**
 * Webhook 投递器：与空闲回收一样 `unref()`，不撑住进程；单轮异常只记固定
 * 错误码。间隔默认 5s，扫描到期投递并按退避重排。
 */
let webhookTimer: NodeJS.Timeout | null = null
{
  webhookTimer = setInterval(() => {
    void app.webhooks.tick().catch(() => {
      process.stderr.write('gateway: webhook tick failed (webhook_tick_error)\n')
    })
  }, config.webhookTickMs)
  webhookTimer.unref()
}

// WebSocket 升级不走 Fastify 钩子：直接挂在 Fastify 所在的 http server 上。
// 未配置租户运行时（纯 API 本地开发）时没有 `/t/` 入口，也就不需要该监听器。
if (tenants !== undefined) {
  const handleUpgrade = createTenantUpgradeHandler({
    tenants,
    sessions,
    db,
    tenantPort: config.tenantPort,
  })
  app.server.on('upgrade', (request, socket, head) => {
    void handleUpgrade(request, socket, head)
      .then((handled) => {
        // 有 upgrade 监听器后 Node 不会自动关闭未被认领的 socket；
        // 放到 setImmediate，给同一事件上的其它监听器先处理的机会。
        if (!handled) {
          setImmediate(() => {
            if (!socket.destroyed) socket.destroy()
          })
        }
      })
      .catch(() => {
        // 会话解析/ensure 等任何拒绝都不能变成 unhandledRejection（Node 22 会退出进程）。
        socket.destroy()
      })
  })
}

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, 'shutting down')
  if (reaperTimer !== null) {
    clearInterval(reaperTimer)
    reaperTimer = null
  }
  if (webhookTimer !== null) {
    clearInterval(webhookTimer)
    webhookTimer = null
  }
  if (usageTimer !== null) {
    clearInterval(usageTimer)
    usageTimer = null
  }
  // app.close() 触发 app 的 onClose 钩子，冲刷最后一个用量窗口。
  await app.close()
  db.close()
  process.exit(0)
}

process.on('SIGINT', () => {
  void shutdown('SIGINT')
})
process.on('SIGTERM', () => {
  void shutdown('SIGTERM')
})

await app.listen({ port: config.port, host: '0.0.0.0' })
