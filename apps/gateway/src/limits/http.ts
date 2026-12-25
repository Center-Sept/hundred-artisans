/**
 * 路由层的闸门接线工具。
 *
 * 用法：`app.post(path, withGate(protection.gate('export'), 5, handler))`。
 * 闸门未注入（过载保护关闭或纯 API 测试）时原样调用 handler。
 * 满员时立即返回 503 + Retry-After，绝不排队等待。
 */
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { ConcurrencyGate } from './gate.js'

export const OVERLOAD_RETRY_AFTER_SECONDS = 5

export function rejectOverloaded(reply: FastifyReply, retryAfterSeconds: number): FastifyReply {
  return reply
    .header('retry-after', String(retryAfterSeconds))
    .code(503)
    .send({ error: 'server_overloaded' })
}

export function withGate(
  gate: ConcurrencyGate | undefined,
  retryAfterSeconds: number,
  handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
): (request: FastifyRequest, reply: FastifyReply) => Promise<unknown> {
  return async (request, reply) => {
    if (gate === undefined) return handler(request, reply)
    const release = gate.tryEnter()
    if (release === null) return rejectOverloaded(reply, retryAfterSeconds)
    try {
      return await handler(request, reply)
    } finally {
      release()
    }
  }
}
