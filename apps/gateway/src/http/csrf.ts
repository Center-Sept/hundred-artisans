import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { isAdminRoute } from './middleware.js'

/** Name of the non-HTTP-only cookie that mirrors the CSRF token for clients. */
export const CSRF_COOKIE = 'ha_csrf'

/** Header a client must echo on state-changing admin requests. */
export const CSRF_HEADER = 'x-csrf-token'

const WRITE_METHODS = new Set(['POST', 'PATCH', 'DELETE', 'PUT'])

/** Reads a cookie from the raw header; malformed percent-encoding is treated as absent. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1) continue
    if (part.slice(0, separator).trim() !== name) continue
    const rawValue = part.slice(separator + 1).trim()
    try {
      return decodeURIComponent(rawValue)
    } catch {
      return undefined
    }
  }
  return undefined
}

export interface CsrfCookieOptions {
  /** Marks the cookie Secure; should match the session cookie setting. */
  secure?: boolean
  /** Cookie lifetime in seconds; omit for a session cookie. */
  maxAgeSeconds?: number
}

/**
 * Issues a fresh 32-byte CSRF token in a readable cookie and returns it.
 * The client echoes the same value back in the `x-csrf-token` header.
 */
export function issueCsrfToken(reply: FastifyReply, options: CsrfCookieOptions = {}): string {
  const token = randomBytes(32).toString('base64url')
  const cookieOptions = {
    path: '/',
    httpOnly: false,
    sameSite: 'lax' as const,
    secure: options.secure ?? false,
  }
  if (options.maxAgeSeconds === undefined) {
    reply.setCookie(CSRF_COOKIE, token, cookieOptions)
  } else {
    reply.setCookie(CSRF_COOKIE, token, { ...cookieOptions, maxAge: options.maxAgeSeconds })
  }
  return token
}

/** Constant-time string comparison for CSRF tokens; absent/short values fail closed. */
export function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * Double-submit check for any state-changing request. Safe methods always
 * pass. On failure sends 403 `{ error: 'csrf' }` and returns false.
 *
 * Used by the global admin guard and, via a route-level preHandler, by
 * `/api/projects` writes (which are not under `/api/admin`).
 */
export function assertWriteCsrf(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!WRITE_METHODS.has(request.method)) return true

  const cookie = readCookie(request.headers.cookie, CSRF_COOKIE)
  const header = request.headers[CSRF_HEADER]
  const headerValue = typeof header === 'string' ? header : undefined

  if (
    cookie === undefined ||
    headerValue === undefined ||
    !constantTimeEquals(headerValue, cookie)
  ) {
    reply.code(403).send({ error: 'csrf' })
    return false
  }
  return true
}

/** Fastify preHandler wrapper: a failed check sends 403 and stops the route. */
export async function csrfPreHandler(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  assertWriteCsrf(request, reply)
}

/**
 * Double-submit check for state-changing admin requests. Reads safe methods
 * and non-admin paths are ignored. On failure sends 403 `{ error: 'csrf' }`.
 * Callers must check `reply.sent` afterwards if they perform further work.
 */
export function assertCsrf(request: FastifyRequest, reply: FastifyReply): void {
  if (!WRITE_METHODS.has(request.method)) return

  const route = request.routeOptions.url ?? request.url
  if (!isAdminRoute(route)) return

  assertWriteCsrf(request, reply)
}
