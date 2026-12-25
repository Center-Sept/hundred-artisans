import type { UsageRouteClass } from '@hundred-artisans/shared'

/**
 * 按原始 URL 给请求归类（用量账本的维度之一）。
 *
 * 只在最早的 onRequest 调用一次：租户代理会把 `raw.url` 改写成上游路径，
 * 之后不能再据此分类。分类是粗粒度前缀匹配，查询串一律忽略。
 */
export function classifyRouteClass(rawUrl: string): UsageRouteClass {
  const path = (rawUrl.split('?')[0] ?? rawUrl).split('#')[0] ?? rawUrl
  if (path === '/healthz' || path === '/readyz') return 'health'
  if (path === '/metrics') return 'metrics'
  if (path === '/t' || path.startsWith('/t/')) return 'tenant'
  if (path.startsWith('/api/open/')) return 'open_api'
  if (path.startsWith('/api/admin/')) return 'admin'
  if (path.startsWith('/api/auth/')) return 'auth'
  if (path.startsWith('/api/')) return 'api'
  return 'other'
}
