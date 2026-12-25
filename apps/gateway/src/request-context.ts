import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Per-request context used by the audit trail (client IP, User-Agent and a
 * correlation id). Kept in AsyncLocalStorage so the ~50 existing
 * `audit.record(...)` call sites do not need a `request` parameter: the HTTP
 * layer opens a context for each request and the AuditLog reads it.
 *
 * Non-HTTP writers (nightly CLI, idle reaper, tenant service) run without a
 * context and record system events without request metadata.
 */
export interface RequestAuditContext {
  /** Correlation id, echoed to the client as `x-request-id`. */
  requestId: string
  /** Client address as seen by Fastify (`request.ip`, honouring trustProxy). */
  ip: string | null
  /** Raw User-Agent header, capped before storage. */
  userAgent: string | null
}

const storage = new AsyncLocalStorage<RequestAuditContext>()

/** Opens `ctx` for everything `fn` starts synchronously or awaits. */
export function runWithRequestContext<T>(ctx: RequestAuditContext, fn: () => T): T {
  return storage.run(ctx, fn)
}

/** Context of the current request, or undefined outside an HTTP request. */
export function currentRequestContext(): RequestAuditContext | undefined {
  return storage.getStore()
}
