/**
 * 用量账本（P1 v1，网关口径）的共享类型与常量。
 *
 * v1 只统计网关可观测的用量：HTTP 请求（按分钟预聚合）与租户容器运行区间。
 * token / 模型 / 工具调用只存在于租户 home 卷的会话文件里，网关不可见，
 * 属于下一增量（AgentOps），不在这些类型范围内。
 */

/** 统计口径的路由分类。分类在请求进入时按原始 URL 快照，之后不再重算。 */
export const USAGE_ROUTE_CLASSES = [
  'tenant',
  'open_api',
  'admin',
  'api',
  'auth',
  'health',
  'metrics',
  'other',
] as const
export type UsageRouteClass = (typeof USAGE_ROUTE_CLASSES)[number]

export const USAGE_ROUTE_CLASS_LABELS: Record<UsageRouteClass, string> = {
  tenant: '租户工作区',
  open_api: 'Open API',
  admin: '管理接口',
  api: '业务 API',
  auth: '登录认证',
  health: '健康检查',
  metrics: '监控指标',
  other: '其它',
}

export const USAGE_STATUS_CLASSES = ['2xx', '3xx', '4xx', '5xx', 'other'] as const
export type UsageStatusClass = (typeof USAGE_STATUS_CLASSES)[number]

export const USAGE_GROUP_BYS = ['day', 'user', 'route'] as const
export type UsageGroupBy = (typeof USAGE_GROUP_BYS)[number]

export const USAGE_SESSION_END_REASONS = [
  'stop',
  'idle_stop',
  'restart',
  'error',
  'remove',
  'reconcile',
] as const
export type UsageSessionEndReason = (typeof USAGE_SESSION_END_REASONS)[number]

/** 报表窗口硬上限（天）。保留期必须 ≥ 它，否则窗口尾部查不到数据。 */
export const USAGE_MAX_WINDOW_DAYS = 92
export const USAGE_DEFAULT_WINDOW_DAYS = 7
export const USAGE_DEFAULT_LIMIT = 50
export const USAGE_MAX_LIMIT = 500
/** 时区偏移（分钟）允许的范围：UTC-14:00 ~ UTC+14:00。 */
export const USAGE_MAX_TZ_OFFSET_MINUTES = 840

export interface UsageStatusCounts {
  '2xx': number
  '3xx': number
  '4xx': number
  '5xx': number
  other: number
}

/**
 * 过滤口径的近似声明。项目/组织归属只能按「当前成员 / 当前主岗」回算，
 * 无法还原历史窗口内成员关系的变化。
 */
export interface UsageApproximation {
  project: 'current_members' | null
  org: 'current_primary_post_subtree' | null
  note: string
}

export interface UsageSummary {
  /** 查询窗口的 ISO 起止（含端点）。 */
  from: string
  to: string
  tzOffsetMinutes: number
  requests: {
    total: number
    status: UsageStatusCounts
    /** 去重后的已认证用户数（匿名不计）。 */
    users: number
    /** 去重后的 Open API Key 数。 */
    apiKeys: number
    anonymousRequests: number
    durationMsSum: number
    durationMsMax: number
  }
  runtime: {
    /** 与窗口相交的运行区间数。 */
    sessions: number
    /** 区间按窗口裁剪后的总秒数。 */
    runtimeSeconds: number
    /** 窗口内有运行区间的去重用户数。 */
    activeUsers: number
    /** 当前仍未结束的区间数（快照，不受窗口限制）。 */
    openSessions: number
  }
  approximation: UsageApproximation | null
}

export interface UsageReportRowBase {
  requests: number
  status: UsageStatusCounts
  durationMsSum: number
  durationMsMax: number
}

export interface UsageDayRow extends UsageReportRowBase {
  /** 本地日期 YYYY-MM-DD（按查询时区偏移换算）。 */
  day: string
  users: number
  apiKeys: number
  runtimeSeconds: number
  sessions: number
}

export interface UsageUserRow extends UsageReportRowBase {
  /** 0 = 匿名请求聚合行。 */
  userId: number
  username: string | null
  displayName: string | null
  apiKeys: number
  runtimeSeconds: number
  sessions: number
}

export interface UsageRouteRow extends UsageReportRowBase {
  routeClass: UsageRouteClass
  users: number
  apiKeys: number
}

export type UsageReportRow = UsageDayRow | UsageUserRow | UsageRouteRow

export interface UsageReport {
  groupBy: UsageGroupBy
  from: string
  to: string
  tzOffsetMinutes: number
  rows: UsageReportRow[]
  total: number
  limit: number
  offset: number
  approximation: UsageApproximation | null
}
