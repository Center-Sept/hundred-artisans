/**
 * Landing-page helpers shared by the local password and LDAP login pages.
 *
 * Every signed-in user has exactly one dsh workspace at `/t/<username>/`.
 * Administrators keep the admin console by default but can open their own
 * workspace from the navigation bar; everyone else lands on their home page
 * straight after signing in, while a deep link into their own workspace still
 * goes straight there.
 */

import type { UserSummary } from '@hundred-artisans/shared'

/** The user's workspace root path on the shared origin. */
export function workspacePath(username: string): string {
  return `/t/${encodeURIComponent(username)}/`
}

/**
 * Full-page navigation to the workspace: `/t/` is served by the gateway, not
 * by this SPA, so it cannot go through the vue-router.
 */
export function goToWorkspace(username: string): void {
  window.location.assign(workspacePath(username))
}

/**
 * Only same-origin absolute paths are accepted as post-login redirects.
 * Protocol-relative (`//host`), absolute URLs and other schemes are dropped.
 */
export function safeRedirectPath(redirect: unknown): string | null {
  if (typeof redirect !== 'string') return null
  if (!redirect.startsWith('/') || redirect.startsWith('//')) return null
  return redirect
}

/**
 * True when a post-login `redirect` query points inside the user's own
 * workspace. Anything else (the admin console, another user's path, absolute
 * URLs) is handled by `loginLanding`.
 */
export function ownWorkspaceRedirect(username: string, redirect: unknown): boolean {
  if (typeof redirect !== 'string') return false
  const base = workspacePath(username)
  return redirect === base.slice(0, -1) || redirect.startsWith(base)
}

/**
 * Where a signed-in user goes after a successful login.
 *
 * `route` is an in-SPA navigation; `workspace` is a full page load served by
 * the gateway. Both login pages (local password and LDAP directory) share this
 * rule so their landing behavior cannot drift apart.
 */
export type LoginLanding =
  | { kind: 'route'; path: string }
  | { kind: 'workspace'; path: string }

export function loginLanding(user: UserSummary, redirect: unknown): LoginLanding {
  // A session flagged for password change may not use anything else.
  if (user.mustChangePassword) return { kind: 'route', path: '/change-password' }
  if (user.mfaEnrollmentRequired === true) return { kind: 'route', path: '/mfa-setup' }
  const safe = safeRedirectPath(redirect)
  if (user.isAdmin === true) {
    // Administrators keep the console; they can open their workspace from the nav.
    return { kind: 'route', path: safe ?? '/users' }
  }
  if (safe === null) return { kind: 'route', path: '/home' }
  if (ownWorkspaceRedirect(user.username, safe)) {
    // Normalize a bare `/t/<username>` to the canonical `/t/<username>/`
    // (the gateway also 308s bare workspace paths to the trailing slash).
    const own = workspacePath(user.username)
    return { kind: 'workspace', path: safe === own.slice(0, -1) ? own : safe }
  }
  // Never send a regular user into someone else's workspace.
  if (safe.startsWith('/t/')) return { kind: 'route', path: '/home' }
  return { kind: 'route', path: safe }
}
