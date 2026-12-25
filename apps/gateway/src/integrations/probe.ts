import type { IntegrationKey, ProbeResult } from '@hundred-artisans/shared'
import type { MetricsRegistry } from '../metrics.js'
import { CircuitBreaker } from '../limits/circuit.js'
import type { CircuitCheck, CircuitEntryView } from '../limits/circuit.js'
import { getIntegrationDefinition, probeUrlFor } from './registry.js'

const DEFAULT_TIMEOUT_MS = 1500
const DEFAULT_CACHE_TTL_MS = 60_000
const MAX_BODY_BYTES = 4 * 1024

export interface ProbeServiceOptions {
  now?: () => Date
  fetchImpl?: typeof fetch
  timeoutMs?: number
  cacheTtlMs?: number
  env?: NodeJS.ProcessEnv
  /** 连续失败多少次后熔断（默认 3）。 */
  circuitFailureThreshold?: number
  /** 熔断冷却时长（毫秒，默认 60s）。 */
  circuitCooldownMs?: number
  metrics?: MetricsRegistry
}

function notChecked(): ProbeResult {
  return { state: 'not_checked', statusCode: null, latencyMs: null, checkedAt: null }
}

/**
 * 显式端点探测。
 *
 * 只由 owner/admin 点击「检测连通性」触发；列表 GET 只读缓存，绝不外呼。
 * URL 只来自 registry（固定值或部署 env），不接受用户输入，不携带 Cookie
 * 或 Authorization，不跟随重定向，1.5s 超时，最多读 4 KiB。
 *
 * 熔断：同一系统连续失败达到阈值后冷却 60s，冷却期内 probe() 直接返回
 * circuit_open（不发起外呼），列表即读也显示该状态；冷却结束自动复位重试。
 */
export class ProbeService {
  private readonly now: () => Date
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly cacheTtlMs: number
  private readonly env: NodeJS.ProcessEnv
  private readonly circuit: CircuitBreaker
  private readonly cache = new Map<IntegrationKey, { at: number; result: ProbeResult }>()
  private readonly inflight = new Map<IntegrationKey, Promise<ProbeResult>>()

  constructor(options: ProbeServiceOptions = {}) {
    this.now = options.now ?? (() => new Date())
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.env = options.env ?? process.env
    this.circuit = new CircuitBreaker({
      failureThreshold: options.circuitFailureThreshold,
      cooldownMs: options.circuitCooldownMs,
      now: this.now,
      metrics: options.metrics,
    })
  }

  /**
   * 页面加载使用：只回缓存。缓存过期但熔断仍打开时返回 circuit_open，
   * 让管理台在列表里就能看到「冷却中」；未检测过返回 not_checked。
   */
  getCached(key: IntegrationKey): ProbeResult {
    const cached = this.cache.get(key)
    if (cached !== undefined && this.now().getTime() - cached.at <= this.cacheTtlMs) {
      return cached.result
    }
    const circuit = this.circuit.state(key)
    if (circuit.open) return circuitOpen(circuit)
    return notChecked()
  }

  /** 显式执行；同 key 并发去重，失败结果同样缓存 60s。 */
  async probe(key: IntegrationKey): Promise<ProbeResult> {
    const cached = this.cache.get(key)
    if (cached !== undefined && this.now().getTime() - cached.at <= this.cacheTtlMs) {
      return cached.result
    }
    const circuit = this.circuit.check(key)
    if (circuit.open) return circuitOpen(circuit)
    const running = this.inflight.get(key)
    if (running !== undefined) return running

    const promise = this.run(key).finally(() => {
      this.inflight.delete(key)
    })
    this.inflight.set(key, promise)
    return promise
  }

  clearCache(): void {
    this.cache.clear()
  }

  private async run(key: IntegrationKey): Promise<ProbeResult> {
    const definition = getIntegrationDefinition(key)
    if (definition === undefined) return notChecked()
    const url = probeUrlFor(definition, this.env)
    if (url === null) return notChecked()

    const startedAt = this.now().getTime()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let result: ProbeResult
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        signal: controller.signal,
        headers: { accept: 'text/html,application/json;q=0.9,*/*;q=0.1' },
      })
      // 只读少量响应体并主动取消，避免慢响应占住套接字。
      await discardBody(response)
      const status = response.status
      const state =
        status < 400 || status === 401 || status === 403 ? 'ok' : 'http_error'
      result = {
        state,
        statusCode: status,
        latencyMs: this.now().getTime() - startedAt,
        checkedAt: this.now().toISOString(),
      }
    } catch (error) {
      const abort = isAbortError(error)
      result = {
        state: abort ? 'timeout' : 'unreachable',
        statusCode: null,
        latencyMs: this.now().getTime() - startedAt,
        checkedAt: this.now().toISOString(),
      }
    } finally {
      clearTimeout(timer)
    }

    // 探测结果驱动熔断：ok 复位；超时/不可达/HTTP 异常累计连续失败。
    if (result.state === 'ok') this.circuit.recordSuccess(key)
    else if (result.state !== 'not_checked') this.circuit.recordFailure(key)

    this.cache.set(key, { at: this.now().getTime(), result })
    return result
  }

  /** 某个系统的熔断状态（只读）；状态页与测试使用。 */
  circuitStatus(key: IntegrationKey): CircuitCheck {
    return this.circuit.state(key)
  }

  /** 所有系统的熔断快照；管理台「系统状态」页使用。 */
  circuitSnapshot(): CircuitEntryView[] {
    return this.circuit.snapshot()
  }
}

/** 熔断打开时的探测结果：不发起外呼，checkedAt 保留最近一次真实失败时间。 */
function circuitOpen(circuit: CircuitCheck): ProbeResult {
  return {
    state: 'circuit_open',
    statusCode: null,
    latencyMs: null,
    checkedAt: circuit.lastFailureAt,
  }
}

async function discardBody(response: Response): Promise<void> {
  const body = response.body
  if (body === null) return
  const reader = body.getReader()
  let read = 0
  try {
    while (read < MAX_BODY_BYTES) {
      const chunk = await reader.read()
      if (chunk.done) break
      read += chunk.value.byteLength
    }
  } catch {
    // 读响应体失败不影响连通性判断。
  } finally {
    try {
      await reader.cancel()
    } catch {
      // 已关闭的流取消会抛错，忽略。
    }
  }
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  if ((error as { name?: unknown }).name === 'AbortError') return true
  const cause = (error as { cause?: unknown }).cause
  return typeof cause === 'object' && cause !== null && (cause as { name?: unknown }).name === 'AbortError'
}
