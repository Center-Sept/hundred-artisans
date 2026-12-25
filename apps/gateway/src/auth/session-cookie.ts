import type { FastifyReply } from 'fastify'

/**
 * Name of the HTTP-only session cookie shared by the app and its routes.
 *
 * Lives here rather than in `http/routes.auth.ts` so every login path
 * (password, MFA verify, SSO callback) can issue the exact same cookie
 * without importing the whole auth route module.
 */
export const SESSION_COOKIE = 'ha_session'

export interface SessionCookieOptions {
  /** Marks the cookie Secure; should match the deployment's TLS setup. */
  cookieSecure: boolean
  /** Cookie lifetime in seconds (the session store's sliding TTL). */
  sessionTtlSeconds: number
}

/** Issues the session cookie with the flags every login path uses. */
export function setSessionCookie(
  reply: FastifyReply,
  token: string,
  options: SessionCookieOptions,
): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: options.cookieSecure,
    maxAge: options.sessionTtlSeconds,
  })
}
