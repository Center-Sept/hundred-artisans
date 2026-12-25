/**
 * Upstream path allowlist for the tenant-local model router.
 *
 * The router must not become a generic relay: the tenant can reach it on
 * 127.0.0.1, so any path outside the two OpenAI endpoints this service
 * actually implements is rejected before a URL is built. Mapping is exact
 * (no prefix matching, no ".." segments) and the final URL must keep the
 * configured upstream origin.
 */

const UPSTREAM_PATHS = new Map([
  ['/v1/chat/completions', '/chat/completions'],
  ['/v1/models', '/models'],
])

/** Returns the upstream URL for an allowed request path, or null. */
export function upstreamUrlFor(upstream, path) {
  const suffix = UPSTREAM_PATHS.get(path)
  if (suffix === undefined) return null
  const base = new URL(upstream)
  const target = new URL(`${upstream.replace(/\/+$/, '')}${suffix}`)
  if (target.origin !== base.origin) return null
  return target.toString()
}
