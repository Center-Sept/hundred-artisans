import type { UsageRouteClass, UsageSessionEndReason, UsageStatusClass } from '@hundred-artisans/shared'

/** 一次 HTTP 请求的用量事实（采集层输入的已归一化形态）。 */
export interface UsageEvent {
  routeClass: UsageRouteClass
  /** null = 匿名；落库时换成 0 哨兵。 */
  userId: number | null
  /** null = 非 Open API；落库时换成 0 哨兵。 */
  apiKeyId: number | null
  statusClass: UsageStatusClass
  durationMs: number
}

/** usage_http_minute 的一行（待 upsert）。 */
export interface UsageMinuteRow {
  bucketMinute: number
  userId: number
  apiKeyId: number
  routeClass: UsageRouteClass
  statusClass: UsageStatusClass
  requestCount: number
  durationMsSum: number
  durationMsMax: number
}

/** TenantService 依赖的窄接口：用量采集失败绝不向生命周期主流程抛错。 */
export interface TenantSessionRecorder {
  sessionStarted(input: {
    userId: number
    username: string
    startedAt: string
    startedBy: number | null
  }): void
  sessionEnded(input: { userId: number; reason: UsageSessionEndReason; endedAt: string }): void
}

/** `TenantService.listRunning()` 的结构子集，避免 usage 模块反向依赖 runtime。 */
export interface RunningTenantLike {
  userId: number
  username: string
}

export interface UsageQueryWindow {
  fromIso: string
  toIso: string
  tzOffsetMinutes: number
  projectId?: number | null
  orgUnitId?: number | null
}

export interface UsageReportQuery extends UsageQueryWindow {
  groupBy: 'day' | 'user' | 'route'
  limit: number
  offset: number
}
