import type { FastifyInstance } from 'fastify'
import type { ProbeService } from '../integrations/probe.js'
import type { OverloadProtection } from '../limits/protection.js'

export interface AdminSystemRouteDeps {
  protection: OverloadProtection
  probe: ProbeService
  now: () => Date
}

/**
 * 管理台「系统状态」：限流规则与拒绝计数、并发闸门占用、集成探测熔断。
 *
 * 只读、无副作用；不读取任何凭据，也不触发探测（熔断状态来自已有探测记录）。
 * `/api/admin` 前缀由全局 preHandler 统一要求管理员会话。
 */
export function registerAdminSystemRoutes(app: FastifyInstance, deps: AdminSystemRouteDeps): void {
  app.get('/api/admin/system-status', async () => ({
    generatedAt: deps.now().toISOString(),
    rateLimit: deps.protection.rateLimitSnapshot(),
    gates: deps.protection.gateSnapshot(),
    probeCircuits: deps.probe.circuitSnapshot(),
  }))
}
