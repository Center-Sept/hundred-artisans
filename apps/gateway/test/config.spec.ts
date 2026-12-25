/** 租户入口配置校验：启用入口/生产环境时缺配置必须启动失败，而不是静默 404/围栏全 403。 */

import { expect, test } from 'vitest'
import { assertTenantConfig, loadConfig, resolveTrustedHosts } from '../src/config.js'

const VALID_BASE = 'https://dsh.example'

test('dev without the docker proxy keeps the permissive path', () => {
  const config = loadConfig({})
  expect(() => assertTenantConfig(config, {})).not.toThrow()
})

test('enabling the ingress requires an absolute public base URL', () => {
  const config = loadConfig({ TENANT_PUBLIC_BASE_URL: '' })
  expect(() => assertTenantConfig(config, { DOCKER_PROXY_URL: 'http://127.0.0.1:23750' })).toThrow(
    /TENANT_PUBLIC_BASE_URL/,
  )
})

test('an unparseable public base URL is rejected', () => {
  const config = loadConfig({ TENANT_PUBLIC_BASE_URL: 'not a url' })
  expect(() =>
    assertTenantConfig(config, {
      DOCKER_PROXY_URL: 'http://127.0.0.1:23750',
      TENANT_TRUSTED_HOSTS: 'dsh.example',
    }),
  ).toThrow(/TENANT_PUBLIC_BASE_URL/)
})

test('a non-http public base URL is rejected', () => {
  const config = loadConfig({ TENANT_PUBLIC_BASE_URL: 'ftp://dsh.example' })
  expect(() =>
    assertTenantConfig(config, {
      DOCKER_PROXY_URL: 'http://127.0.0.1:23750',
      TENANT_TRUSTED_HOSTS: 'dsh.example',
    }),
  ).toThrow(/TENANT_PUBLIC_BASE_URL/)
})

test('a public base URL with embedded credentials is rejected', () => {
  const config = loadConfig({
    TENANT_PUBLIC_BASE_URL: 'http://user:secret@dsh.example',
  })
  expect(() =>
    assertTenantConfig(config, {
      NODE_ENV: 'production',
      DOCKER_PROXY_URL: 'http://127.0.0.1:23750',
      TENANT_TRUSTED_HOSTS: 'dsh.example',
    }),
  ).toThrow(/TENANT_PUBLIC_BASE_URL/)
  expect(() =>
    assertTenantConfig(config, { DOCKER_PROXY_URL: 'http://127.0.0.1:23750' }),
  ).toThrow(/TENANT_PUBLIC_BASE_URL/)
})

test('production refuses to start without the docker proxy', () => {
  const config = loadConfig({ TENANT_PUBLIC_BASE_URL: VALID_BASE })
  expect(() =>
    assertTenantConfig(config, { NODE_ENV: 'production', TENANT_TRUSTED_HOSTS: 'dsh.example' }),
  ).toThrow(/DOCKER_PROXY_URL/)
})

test('a valid public base URL supplies the trusted host by itself', () => {
  const config = loadConfig({ TENANT_PUBLIC_BASE_URL: VALID_BASE })
  expect(resolveTrustedHosts({ TENANT_TRUSTED_HOSTS: ' , ' }, config.tenantPublicBaseUrl)).toEqual([
    'dsh.example',
  ])
  expect(() =>
    assertTenantConfig(config, { DOCKER_PROXY_URL: 'http://127.0.0.1:23750' }),
  ).not.toThrow()
})

test('a fully configured ingress passes', () => {
  const config = loadConfig({ TENANT_PUBLIC_BASE_URL: VALID_BASE })
  expect(() =>
    assertTenantConfig(config, {
      DOCKER_PROXY_URL: 'http://127.0.0.1:23750',
      TENANT_TRUSTED_HOSTS: 'dsh.example,127.0.0.1:18100',
    }),
  ).not.toThrow()
  expect(() =>
    assertTenantConfig(config, {
      NODE_ENV: 'production',
      DOCKER_PROXY_URL: 'http://127.0.0.1:23750',
    }),
  ).not.toThrow()
})

test.each(['http://localhost:8080', 'http://127.0.0.1:8080', 'http://[::1]:8080'])(
  'production rejects a loopback public base URL: %s',
  (base) => {
    const config = loadConfig({ TENANT_PUBLIC_BASE_URL: base })
    expect(() =>
      assertTenantConfig(config, {
        NODE_ENV: 'production',
        DOCKER_PROXY_URL: 'http://docker-proxy:23750',
      }),
    ).toThrow(/localhost\/loopback/)
  },
)

test('development keeps accepting a localhost public base URL', () => {
  const config = loadConfig({ TENANT_PUBLIC_BASE_URL: 'http://localhost:8080' })
  expect(() =>
    assertTenantConfig(config, { DOCKER_PROXY_URL: 'http://docker-proxy:23750' }),
  ).not.toThrow()
})

test('IDLE_STOP_MINUTES defaults to 30 minutes and derives milliseconds', () => {
  const config = loadConfig({})
  expect(config.idleStopMinutes).toBe(30)
  expect(config.idleStopMs).toBe(30 * 60 * 1000)
})

test('IDLE_STOP_MINUTES accepts a positive number', () => {
  const config = loadConfig({ IDLE_STOP_MINUTES: '5.5' })
  expect(config.idleStopMinutes).toBe(5.5)
  expect(config.idleStopMs).toBe(5.5 * 60 * 1000)
})

test.each(['0', '-1', 'abc'])('IDLE_STOP_MINUTES rejects %s', (value) => {
  expect(() => loadConfig({ IDLE_STOP_MINUTES: value })).toThrow(/IDLE_STOP_MINUTES/)
})

test('TENANT_MODEL_PATCH_B64 is absent by default and kept when valid base64', () => {
  expect(loadConfig({}).tenantModelPatchB64).toBeUndefined()
  const patch = Buffer.from('[]\n', 'utf8').toString('base64')
  expect(loadConfig({ TENANT_MODEL_PATCH_B64: patch }).tenantModelPatchB64).toBe(patch)
})

test.each(['not base64!', 'abc', 'aGVs bG8=', 'aGVsbG8'])(
  'TENANT_MODEL_PATCH_B64 rejects %s',
  (value) => {
    expect(() => loadConfig({ TENANT_MODEL_PATCH_B64: value })).toThrow(/TENANT_MODEL_PATCH_B64/)
  },
)

test('TENANT_MODEL_API_KEY is optional and rejects multi-line values', () => {
  expect(loadConfig({}).tenantModelApiKey).toBeUndefined()
  expect(loadConfig({ TENANT_MODEL_API_KEY: 'k-123' }).tenantModelApiKey).toBe('k-123')
  expect(() => loadConfig({ TENANT_MODEL_API_KEY: 'k\n2' })).toThrow(/TENANT_MODEL_API_KEY/)
})

test('HA_DBQ_PASS is optional and rejects multi-line values', () => {
  expect(loadConfig({}).tenantDbqPass).toBeUndefined()
  expect(loadConfig({ HA_DBQ_PASS: '' }).tenantDbqPass).toBeUndefined()
  expect(loadConfig({ HA_DBQ_PASS: 'ro-pass' }).tenantDbqPass).toBe('ro-pass')
  expect(() => loadConfig({ HA_DBQ_PASS: 'p\n2' })).toThrow(/HA_DBQ_PASS/)
})

test('HA_LOG_LEVEL defaults to info and accepts known levels case-insensitively', () => {
  expect(loadConfig({}).logLevel).toBe('info')
  expect(loadConfig({ HA_LOG_LEVEL: 'DEBUG' }).logLevel).toBe('debug')
  expect(loadConfig({ HA_LOG_LEVEL: 'silent' }).logLevel).toBe('silent')
})

test('HA_LOG_LEVEL rejects unknown levels', () => {
  expect(() => loadConfig({ HA_LOG_LEVEL: 'verbose' })).toThrow(/HA_LOG_LEVEL/)
})

test('HA_METRICS_TOKEN is optional and rejects multi-line values', () => {
  expect(loadConfig({}).metricsToken).toBeUndefined()
  expect(loadConfig({ HA_METRICS_TOKEN: '' }).metricsToken).toBeUndefined()
  expect(loadConfig({ HA_METRICS_TOKEN: 'tok-1' }).metricsToken).toBe('tok-1')
  expect(() => loadConfig({ HA_METRICS_TOKEN: 'a\nb' })).toThrow(/HA_METRICS_TOKEN/)
})

test('HA_AUDIT_HMAC_KEY is optional, single-line and at least 16 characters', () => {
  expect(loadConfig({}).auditHmacKey).toBeUndefined()
  expect(loadConfig({ HA_AUDIT_HMAC_KEY: '' }).auditHmacKey).toBeUndefined()
  const key = 'audit-hmac-key-for-tests-0123456789'
  expect(loadConfig({ HA_AUDIT_HMAC_KEY: key }).auditHmacKey).toBe(key)
  expect(() => loadConfig({ HA_AUDIT_HMAC_KEY: 'too-short' })).toThrow(
    /HA_AUDIT_HMAC_KEY/,
  )
  expect(() => loadConfig({ HA_AUDIT_HMAC_KEY: `${key}\nsecond` })).toThrow(
    /HA_AUDIT_HMAC_KEY/,
  )
})

test('rate limit and probe circuit settings have safe defaults and parse overrides', () => {
  const defaults = loadConfig({})
  expect(defaults.rateLimitEnabled).toBe(true)
  expect(defaults.rateLimitIpPerMinute).toBe(300)
  expect(defaults.rateLimitUserPerMinute).toBe(1200)
  expect(defaults.exportConcurrency).toBe(1)
  expect(defaults.probeFailureThreshold).toBe(3)
  expect(defaults.probeCooldownMs).toBe(60_000)

  expect(loadConfig({ HA_RATE_LIMIT: 'off' }).rateLimitEnabled).toBe(false)
  expect(loadConfig({ HA_RATE_LIMIT: 'false' }).rateLimitEnabled).toBe(false)
  expect(loadConfig({ HA_RATE_LIMIT: 'on' }).rateLimitEnabled).toBe(true)
  expect(loadConfig({ HA_RATE_LIMIT_IP_PER_MIN: '50' }).rateLimitIpPerMinute).toBe(50)
  expect(loadConfig({ HA_RATE_LIMIT_USER_PER_MIN: '900' }).rateLimitUserPerMinute).toBe(900)
  expect(loadConfig({ HA_EXPORT_CONCURRENCY: '2' }).exportConcurrency).toBe(2)
  expect(loadConfig({ HA_PROBE_FAILURE_THRESHOLD: '5' }).probeFailureThreshold).toBe(5)
  expect(loadConfig({ HA_PROBE_COOLDOWN_MS: '30000' }).probeCooldownMs).toBe(30_000)
  expect(() => loadConfig({ HA_RATE_LIMIT_IP_PER_MIN: '0' })).toThrow(
    /HA_RATE_LIMIT_IP_PER_MIN/,
  )
  expect(() => loadConfig({ HA_PROBE_COOLDOWN_MS: '-1' })).toThrow(
    /HA_PROBE_COOLDOWN_MS/,
  )
})

test('HA_AUDIT_RETENTION_DAYS defaults to 180 and rejects non-positive values', () => {
  expect(loadConfig({}).auditRetentionDays).toBe(180)
  expect(loadConfig({ HA_AUDIT_RETENTION_DAYS: '90' }).auditRetentionDays).toBe(90)
  expect(() => loadConfig({ HA_AUDIT_RETENTION_DAYS: '0' })).toThrow(
    /HA_AUDIT_RETENTION_DAYS/,
  )
  expect(() => loadConfig({ HA_AUDIT_RETENTION_DAYS: '-3' })).toThrow(
    /HA_AUDIT_RETENTION_DAYS/,
  )
})

test('usage ledger settings default safely and enforce the 92-day retention floor', () => {
  const defaults = loadConfig({})
  expect(defaults.usageFlushMs).toBe(30_000)
  expect(defaults.usageRetentionDays).toBe(120)

  expect(loadConfig({ HA_USAGE_FLUSH_MS: '5000' }).usageFlushMs).toBe(5000)
  expect(loadConfig({ HA_USAGE_RETENTION_DAYS: '92' }).usageRetentionDays).toBe(92)
  expect(() => loadConfig({ HA_USAGE_FLUSH_MS: '0' })).toThrow(/HA_USAGE_FLUSH_MS/)
  expect(() => loadConfig({ HA_USAGE_RETENTION_DAYS: '91' })).toThrow(
    /HA_USAGE_RETENTION_DAYS/,
  )
})
