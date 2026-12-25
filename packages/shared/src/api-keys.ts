/**
 * 对外 Open API（`/api/open/v1`）的 API Key 类型与 scope 目录。
 *
 * Key 属于创建它的用户，调用时代理该用户在项目内的既有权限，再被 scope
 * 收窄——两重限制同时生效。明文只出现在创建响应里，之后服务端只保留前缀
 * 与 sha256 摘要，任何列表/详情都不会回显。
 */
export const API_KEY_SCOPES = [
  'project:read',
  'integration:read',
  'integration:write',
  'readiness:read',
  'audit:read',
] as const

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number]

export const API_KEY_SCOPE_LABELS: Record<ApiKeyScope, string> = {
  'project:read': '项目与成员只读',
  'integration:read': '集成配置只读',
  'integration:write': '集成配置写入（非敏感字段）',
  'readiness:read': '能力就绪只读',
  'audit:read': '审计事件只读',
}

export function isApiKeyScope(value: unknown): value is ApiKeyScope {
  return typeof value === 'string' && (API_KEY_SCOPES as readonly string[]).includes(value)
}

/** 管理台与 Open API 共用的 Key 元数据；不含任何秘密。 */
export interface ApiKeySummary {
  id: number
  name: string
  /** 令牌定位前缀；完整令牌形如 `ha.<prefix>.<secret>`。 */
  prefix: string
  scopes: ApiKeyScope[]
  createdBy: number | null
  createdByUsername: string | null
  createdAt: string
  /** ISO-8601；null = 不过期。 */
  expiresAt: string | null
  lastUsedAt: string | null
  revokedAt: string | null
}

/** 创建响应：`secret` 是完整令牌，只在这里返回一次。 */
export interface ApiKeyCreated {
  key: ApiKeySummary
  secret: string
}

export interface ApiKeyCreateInput {
  name: string
  scopes: ApiKeyScope[]
  /** ISO-8601；null/缺省 = 不过期。 */
  expiresAt?: string | null
}
