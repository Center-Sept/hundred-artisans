/**
 * 多项目与企业系统集成的共享类型。
 *
 * 这里只有跨 gateway / admin-ui 的稳定契约；7 个系统的配置字段、探针地址和
 * 深链由网关 registry 决定，通过 API 下发，前端不重复维护一份。
 */

/** 固定集成系统；顺序即 UI 卡片顺序。 */
export const INTEGRATION_KEYS = [
  'gitlab',
  'oag',
  'jenkins',
  'mail',
  'tencent-meeting',
  'tencent-docs',
  'enterprise-ops',
] as const

export type IntegrationKey = (typeof INTEGRATION_KEYS)[number]

export type ProjectRole = 'owner' | 'member'

/** 当前用户在项目里的最高身份：全局管理员 > 项目 owner > 项目 member。 */
export type ProjectAccessRole = 'admin' | ProjectRole

export interface ProjectSummary {
  id: number
  name: string
  description: string
  isSystem: boolean
  accessRole: ProjectAccessRole
  memberCount: number
  ownerCount: number
  integrationEnabledCount: number
  integrationTotal: number
  updatedAt: string
}

export interface ProjectDetail extends ProjectSummary {
  createdAt: string
  createdBy: number | null
  /** 绑定的组织单元；未绑定为 null。绑定不改变成员制访问控制。 */
  orgUnitId: number | null
  orgUnitName: string | null
  /** 服务端计算，前端不自行推断。 */
  canManageMembers: boolean
  canManageIntegrations: boolean
  canDelete: boolean
}

export interface ProjectMember {
  userId: number
  username: string
  displayName: string
  role: ProjectRole
  /** 该用户的全局角色是否为 admin。 */
  isAdmin: boolean
  status: 'active' | 'disabled'
  createdAt: string
}

/** 成员候选只暴露最小字段，避免把全局用户目录给项目 owner。 */
export interface ProjectMemberCandidate {
  id: number
  username: string
  displayName: string
}

export interface IntegrationConfigField {
  key: string
  label: string
  required: boolean
  placeholder: string
  help: string
  maxLength: number
}

export type IntegrationCredentialMode = 'any' | 'all' | 'none' | 'tenant_oauth'

export type IntegrationCredentialState =
  | 'configured'
  | 'missing'
  | 'not_applicable'
  | 'tenant_oauth'

export interface IntegrationCredentialKind {
  kind: string
  label: string
  configured: boolean
  updatedAt: string | null
}

/** owner/admin 可见的团队凭据覆盖；只有聚合人数，没有成员名单。 */
export interface TeamCredentialCoverage {
  configuredMembers: number
  activeMembers: number
}

export type ProbeState =
  | 'not_checked'
  | 'ok'
  | 'http_error'
  | 'timeout'
  | 'unreachable'
  /** 连续失败后进入冷却：未发起外呼，等冷却结束自动重试。 */
  | 'circuit_open'

export interface ProbeResult {
  state: ProbeState
  statusCode: number | null
  latencyMs: number | null
  checkedAt: string | null
}

/**
 * 一个系统在项目里的完整视图。状态分成四层，UI 分别展示，不合并成「健康」：
 * 配置完整度、当前查看者凭据、团队凭据覆盖、固定端点探测。
 */
export interface ProjectIntegrationView {
  key: IntegrationKey
  name: string
  category: 'dev' | 'office' | 'ops'
  description: string
  enabled: boolean
  config: Record<string, string>
  /** 必填但缺失的配置字段 key。 */
  missingConfig: string[]
  configFields: IntegrationConfigField[]
  credential: {
    mode: IntegrationCredentialMode
    state: IntegrationCredentialState
    kinds: IntegrationCredentialKind[]
  }
  /** 仅 owner/admin 有值；member 为 null。 */
  teamCredential: TeamCredentialCoverage | null
  probe: ProbeResult
  deepLink: string | null
  helpText: string
  /** 关联的 MCP server / skill 名称。 */
  relatedCapabilities: string[]
  updatedAt: string | null
  updatedBy: number | null
}

export interface ProjectIntegrationConfigInput {
  enabled: boolean
  config: Record<string, string>
}

/** 容器标签比对后的供给状态；不是 MCP 进程健康检查。 */
export type SupplyState = 'supplied' | 'stale' | 'not_running' | 'unknown'

export interface SupplyMemberState {
  userId: number
  username: string
  displayName: string
  roleId: number
  roleName: string
  status: 'active' | 'disabled'
  supply: SupplyState
  /** 固定原因码，例如 tenants_unavailable / inspect_failed / role_resolve_error。 */
  reason?: string
}

export interface RoleReadiness {
  roleId: number
  roleName: string
  memberCount: number
  mcpServers: string[]
  /** 角色请求了但运行时未登记（会被 role-patch 忽略）的 MCP 名。 */
  unsupportedMcpServers: string[]
  skills: string[]
  tools: string[]
  sandboxMode: string | null
  approvalPolicy: string | null
  shell: boolean | null
  webAccess: boolean | null
  subagents: boolean | null
  supplyCounts: Record<SupplyState, number>
}

export interface IntegrationCoverage {
  key: IntegrationKey
  requestedByMembers: number
  state: 'requested' | 'requested_unsupported' | 'not_requested' | 'not_applicable'
}

export interface ProjectReadinessOverview {
  projectId: number
  generatedAt: string
  memberCount: number
  activeMemberCount: number
  roles: RoleReadiness[]
  totals: {
    mcpServers: string[]
    unsupportedMcpServers: string[]
    skills: string[]
    tools: string[]
    supply: Record<SupplyState, number>
  }
  integrationCoverage: IntegrationCoverage[]
  tenantsAvailable: boolean
}

/** 显式供给检查结果；只给 owner/admin。 */
export interface ProjectSupplyCheck {
  projectId: number
  checkedAt: string
  truncated: boolean
  members: SupplyMemberState[]
  totals: Record<SupplyState, number>
}

export function emptySupplyCounts(): Record<SupplyState, number> {
  return { supplied: 0, stale: 0, not_running: 0, unknown: 0 }
}
