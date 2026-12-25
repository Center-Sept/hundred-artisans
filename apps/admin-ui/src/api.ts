import type {
  ApiKeyCreated,
  ApiKeyCreateInput,
  ApiKeySummary,
  CapabilityTemplate,
  ContextLintFinding,
  ContextNote,
  ContextNoteRevision,
  ContextProposal,
  ContextProposalStatus,
  ContextScope,
  EffectiveContext,
  IdentityProviderCreateInput,
  IdentityProviderSummary,
  IdentityProviderTestResult,
  IdentityProviderUpdateInput,
  IntegrationKey,
  KbArticleDetail,
  KbArticleList,
  KbArticleRevisionSummary,
  KbArticleSummary,
  KbCategory,
  KbScope,
  MeHome,
  MfaStatus,
  MyOrgMembership,
  OrgBoundProject,
  OrgMembershipCandidate,
  OrgMembershipRole,
  OrgMembershipView,
  OrgUnitDetail,
  OrgUnitKind,
  OrgUnitNode,
  OrgUnitSummary,
  ProbeResult,
  ProjectDetail,
  ProjectIntegrationConfigInput,
  ProjectIntegrationView,
  ProjectMember,
  ProjectMemberCandidate,
  ProjectReadinessOverview,
  ProjectRole,
  ProjectSummary,
  ProjectSupplyCheck,
  Role,
  RoleWithCapabilities,
  SessionSummary,
  SsoProvidersResponse,
  TenantState,
  TenantSummary,
  UserStatus,
  UserSummary,
  UsageGroupBy,
  UsageReport,
  UsageSummary,
  WebhookDeliverySummary,
  WebhookEventKind,
  WebhookSubscription,
  WebhookSubscriptionCreated,
} from '@hundred-artisans/shared'

/** A failed API call carrying the HTTP status and the server's stable error code. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(`${status} ${code}`)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

/** Name of the readable CSRF cookie issued by the gateway on login. */
export const CSRF_COOKIE = 'ha_csrf'

const CSRF_HEADER = 'x-csrf-token'
const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE'])

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

/** Reads a cookie value from `document.cookie`; malformed encoding is treated as absent. */
export function readCookie(name: string): string | undefined {
  for (const part of document.cookie.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1) continue
    if (part.slice(0, separator).trim() !== name) continue
    const raw = part.slice(separator + 1).trim()
    try {
      return decodeURIComponent(raw)
    } catch {
      return undefined
    }
  }
  return undefined
}

type UnauthorizedHandler = () => void

let unauthorizedHandler: UnauthorizedHandler | null = null

/**
 * Registers the reaction to a 401 response from any API call. The router wires
 * this to clearing client state and navigating to /login.
 */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler
}

interface RequestOptions {
  method?: HttpMethod
  body?: unknown
  /**
   * Public pages probe `/auth/me` only to learn which shortcuts to offer; a
   * 401 there means "anonymous", not "the session just died", so it must not
   * trigger the global login redirect.
   */
  quiet?: boolean
}

async function errorCode(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: unknown } | null
    if (payload !== null && typeof payload.error === 'string') return payload.error
  } catch {
    // Non-JSON error bodies fall through to the status-derived code.
  }
  return `http_${response.status}`
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET'
  const headers: Record<string, string> = { accept: 'application/json' }

  if (WRITE_METHODS.has(method)) {
    const token = readCookie(CSRF_COOKIE)
    if (token !== undefined && token !== '') {
      headers[CSRF_HEADER] = token
    }
  }

  const init: RequestInit = { method, credentials: 'include', headers }
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }

  const response = await fetch(path, init)

  if (response.status === 401) {
    // A wrong old password during a password change is a normal form error, not
    // a lost session: only clear state for other 401s.
    const code = await errorCode(response)
    if (code !== 'invalid_credentials' && options.quiet !== true) {
      // Any other 401 means the session is gone: clear client state and send
      // the user to the login page before surfacing the error to the caller.
      unauthorizedHandler?.()
    }
    throw new ApiError(401, code)
  }
  if (!response.ok) {
    throw new ApiError(response.status, await errorCode(response))
  }
  if (response.status === 204) {
    return undefined as T
  }
  return (await response.json()) as T
}

export interface UserListItem extends UserSummary {
  roleName: string
  lastLoginAt: string | null
}

export interface CreateUserInput {
  username: string
  displayName: string
  password: string
  roleId: number
}

export interface UpdateUserInput {
  displayName?: string
  roleId?: number
  status?: UserStatus
}

export interface CreateRoleInput {
  parentId: number | null
  name: string
  /** Admin roots are bootstrap-only; the API accepts category or subrole. */
  kind: 'category' | 'subrole'
}

export interface UpdateRoleInput {
  name?: string
  approverRoleId?: number | null
}

export interface AuditEvent {
  id: number
  kind: string
  actorId: number | null
  target: string | null
  detail: Record<string, unknown>
  /** Client address captured with the request (null for system events). */
  ip: string | null
  userAgent: string | null
  /** Correlation id shared with the request log (`x-request-id`). */
  requestId: string | null
  /** Sanitized before/after snapshots for configuration changes. */
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  createdAt: string
}

/** Result of the gateway's audit hash-chain verification. */
export interface AuditVerifyResult {
  ok: boolean
  checked: number
  firstId: number | null
  lastId: number | null
  head: { id: number; hash: string }
  error?: { id: number | null; reason: string }
}

export interface AuditListQuery {
  limit?: number
  offset?: number
  /** Exact event kind, e.g. `user.create`. */
  kind?: string
  /** `system` selects events with no actor; a number selects that actor's events. */
  actor?: 'system' | number
  /** Inclusive lower bound, `YYYY-MM-DD` (interpreted as a UTC day by the gateway). */
  from?: string
  /** Inclusive upper bound, `YYYY-MM-DD`. */
  to?: string
}

/** Paginated audit listing as returned by `GET /api/admin/audit`. */
export interface AuditListResult {
  events: AuditEvent[]
  total: number
}

/** 用量报表公共过滤条件；日期用本地日边界换算后的 ISO 瞬时。 */
export interface UsageQuery {
  from?: string
  to?: string
  /** `-new Date().getTimezoneOffset()`，让按日分组使用查看者的本地日历日。 */
  tzOffsetMinutes?: number
  projectId?: number
  orgUnitId?: number
}

export interface UsageReportQuery extends UsageQuery {
  groupBy: UsageGroupBy
  limit?: number
  offset?: number
}

/**
 * Personal credential kinds, in the order the 「我的密钥」 page shows them.
 * The strings are the gateway's stable `:kind` path values.
 */
export const SECRET_KINDS = [
  'gitlab-pat',
  'gitlab-ssh-key',
  'oag-pat',
  'mail-authcode',
  'tencent-meeting-token',
  'deploy-env',
] as const

export type SecretKind = (typeof SECRET_KINDS)[number]

/** Metadata only: the API never returns a stored value. */
export interface SecretMeta {
  kind: SecretKind
  configured: boolean
  updatedAt: string | null
}

export interface CreateContextNoteInput {
  scope: ContextScope
  scopeId: number
  slug: string
  title: string
  body: string
}

export interface UpdateContextNoteInput {
  title?: string
  body?: string
}

export interface ContextNoteQuery {
  scope?: ContextScope
  scopeId?: number
  includeArchived?: boolean
}

export interface ContextProposalQuery {
  scope?: 'user' | 'project'
  scopeId?: number
  status?: ContextProposalStatus
}

/** 一次快照导出的结果；`dir` 是网关容器内路径。 */
export interface ContextExportResult {
  dir: string
  notes: number
  files: number
  generatedAt: string
}

function contextNoteQueryString(query: ContextNoteQuery): string {
  const params = new URLSearchParams()
  if (query.scope !== undefined) params.set('scope', query.scope)
  if (query.scopeId !== undefined) params.set('scopeId', String(query.scopeId))
  if (query.includeArchived === true) params.set('includeArchived', '1')
  const encoded = params.toString()
  return encoded === '' ? '' : `?${encoded}`
}

function contextProposalQueryString(query: ContextProposalQuery): string {
  const params = new URLSearchParams()
  if (query.scope !== undefined) params.set('scope', query.scope)
  if (query.scopeId !== undefined) params.set('scopeId', String(query.scopeId))
  if (query.status !== undefined) params.set('status', query.status)
  const encoded = params.toString()
  return encoded === '' ? '' : `?${encoded}`
}

function auditQueryString(query: AuditListQuery): string {
  const params = new URLSearchParams()
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.offset !== undefined) params.set('offset', String(query.offset))
  if (query.kind !== undefined) params.set('kind', query.kind)
  if (query.actor !== undefined) params.set('actor', String(query.actor))
  if (query.from !== undefined) params.set('from', query.from)
  if (query.to !== undefined) params.set('to', query.to)
  const encoded = params.toString()
  return encoded === '' ? '' : `?${encoded}`
}

function usageQueryString(query: UsageQuery & {
  groupBy?: UsageGroupBy
  limit?: number
  offset?: number
}): string {
  const params = new URLSearchParams()
  if (query.from !== undefined) params.set('from', query.from)
  if (query.to !== undefined) params.set('to', query.to)
  if (query.tzOffsetMinutes !== undefined) {
    params.set('tzOffsetMinutes', String(query.tzOffsetMinutes))
  }
  if (query.projectId !== undefined) params.set('projectId', String(query.projectId))
  if (query.orgUnitId !== undefined) params.set('orgUnitId', String(query.orgUnitId))
  if (query.groupBy !== undefined) params.set('groupBy', query.groupBy)
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.offset !== undefined) params.set('offset', String(query.offset))
  const encoded = params.toString()
  return encoded === '' ? '' : `?${encoded}`
}

function kbQueryString(query: KbListQuery): string {
  const params = new URLSearchParams()
  if (query.q !== undefined && query.q !== '') params.set('q', query.q)
  if (query.categoryId !== undefined) params.set('categoryId', String(query.categoryId))
  if (query.scope !== undefined) params.set('scope', query.scope)
  if (query.projectId !== undefined) params.set('projectId', String(query.projectId))
  if (query.orgUnitId !== undefined) params.set('orgUnitId', String(query.orgUnitId))
  if (query.includeAllStatuses === true) params.set('includeAllStatuses', '1')
  if (query.tag !== undefined && query.tag !== '') params.set('tag', query.tag)
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.offset !== undefined) params.set('offset', String(query.offset))
  const encoded = params.toString()
  return encoded === '' ? '' : `?${encoded}`
}

/** First login step when the account has a confirmed TOTP factor. */
export interface MfaChallenge {
  mfaRequired: true
  /** Single-use, five-minute, IP-bound ticket for `/api/auth/mfa/verify`. */
  challengeToken: string
  expiresAt: string
}

export type LoginResult = { user: UserSummary } | MfaChallenge

/** 公开 LDAP 登录请求：步骤一用户名+密码，步骤二挑战令牌+验证码。 */
export interface LdapLoginInput {
  slug: string
  username?: string
  password?: string
  challengeToken?: string
  code?: string
  recoveryCode?: string
}

export type LdapLoginResult = { user: UserSummary; landingPath?: string } | MfaChallenge

/** 管理台「系统状态」：限流、并发闸门与集成探测熔断。 */
export interface SystemStatus {
  generatedAt: string
  rateLimit: {
    enabled: boolean
    limits: {
      ipPerMinute: number
      userPerMinute: number
      exportPerMinute: number
      heavyPerMinute: number
    }
    tracked: { ip: number; user: number; export: number; heavy: number }
    rejected: { ip: number; user: number; export: number; heavy: number }
  }
  gates: Array<{ name: string; capacity: number; active: number; rejected: number }>
  probeCircuits: Array<{
    key: string
    open: boolean
    retryAfterMs: number
    lastFailureAt: string | null
    consecutiveFailures: number
  }>
}

/** 知识库列表过滤条件（与网关 query 参数一一对应）。 */
export interface KbListQuery {
  q?: string
  categoryId?: number
  scope?: KbScope
  projectId?: number
  orgUnitId?: number
  /** 仅项目 owner/管理员或单元 manager 可用：包含草稿与归档。 */
  includeAllStatuses?: boolean
  tag?: string
  limit?: number
  offset?: number
}

export interface KbArticleCreateInput {
  scope: KbScope
  title: string
  summary?: string
  body?: string
  tags?: string[]
  categoryId?: number | null
  projectId?: number | null
  orgUnitId?: number | null
  ownerUserId?: number | null
}

export interface KbArticleUpdateInput {
  title?: string
  summary?: string
  body?: string
  tags?: string[]
  categoryId?: number | null
}

/** Typed client for the gateway's auth and admin endpoints. */
export const api = {
  login(username: string, password: string): Promise<LoginResult> {
    return request('/api/auth/login', { method: 'POST', body: { username, password } })
  },

  /**
   * 公开 LDAP/AD 目录登录。错误以固定码返回、由页面展示；`quiet` 保证
   * 401（密码错误/验证码错误）不会被全局处理器当成会话过期。
   */
  ldapLogin(input: LdapLoginInput): Promise<LdapLoginResult> {
    return request('/api/auth/ldap/login', { method: 'POST', body: input, quiet: true })
  },

  /** Second login step: exchanges the challenge for a session. */
  mfaVerify(input: {
    challengeToken: string
    code?: string
    recoveryCode?: string
  }): Promise<{ user: UserSummary }> {
    return request('/api/auth/mfa/verify', { method: 'POST', body: input })
  },

  /** Whether MFA is available in this deployment and enabled for the caller. */
  mfaStatus(): Promise<MfaStatus> {
    return request('/api/auth/mfa')
  },

  /** Starts enrollment; the secret is returned exactly once, before confirmation. */
  mfaEnroll(): Promise<{ secret: string; otpauthUri: string }> {
    return request('/api/auth/mfa/enroll', { method: 'POST' })
  },

  /** Confirms the pending secret; returns the ten single-use recovery codes once. */
  mfaConfirm(code: string): Promise<{ recoveryCodes: string[] }> {
    return request('/api/auth/mfa/confirm', { method: 'POST', body: { code } })
  },

  /** Disabling needs the account password plus a TOTP or recovery code. */
  mfaDisable(password: string, code: string): Promise<void> {
    return request('/api/auth/mfa/disable', { method: 'POST', body: { password, code } })
  },

  listSessions(): Promise<{ sessions: SessionSummary[] }> {
    return request('/api/auth/sessions')
  },

  revokeSession(id: string): Promise<void> {
    return request(`/api/auth/sessions/${id}`, { method: 'DELETE' })
  },

  /** Keeps the calling session and revokes every other one. */
  revokeOtherSessions(): Promise<{ revoked: number }> {
    return request('/api/auth/sessions', { method: 'DELETE' })
  },

  logout(): Promise<void> {
    return request('/api/auth/logout', { method: 'POST' })
  },

  /** 登录页公开接口：启用中的 SSO 身份源；失败由页面静默处理，不触发全局 401。 */
  listSsoProviders(): Promise<SsoProvidersResponse> {
    return request('/api/auth/sso/providers', { quiet: true })
  },

  /** Reads the current session; `quiet` skips the global 401 reaction. */
  me(options: { quiet?: boolean } = {}): Promise<{ user: UserSummary }> {
    return request('/api/auth/me', { quiet: options.quiet === true })
  },

  changePassword(oldPassword: string, newPassword: string): Promise<{ user: UserSummary }> {
    return request('/api/auth/change-password', {
      method: 'POST',
      body: { oldPassword, newPassword },
    })
  },

  listUsers(): Promise<{ users: UserListItem[] }> {
    return request('/api/admin/users')
  },

  createUser(input: CreateUserInput): Promise<{ user: UserSummary }> {
    return request('/api/admin/users', { method: 'POST', body: input })
  },

  updateUser(id: number, input: UpdateUserInput): Promise<{ user: UserSummary }> {
    return request(`/api/admin/users/${id}`, { method: 'PATCH', body: input })
  },

  /**
   * Deletes a disabled, non-admin user. The server requires the exact target
   * username as confirmation; the UI never sends anything else.
   */
  deleteUser(id: number, username: string): Promise<void> {
    return request(`/api/admin/users/${id}`, { method: 'DELETE', body: { confirm: username } })
  },

  resetPassword(id: number, newValue: string): Promise<void> {
    return request(`/api/admin/users/${id}/reset-password`, {
      method: 'POST',
      body: { newPassword: newValue },
    })
  },

  listRoles(): Promise<{ roles: RoleWithCapabilities[] }> {
    return request('/api/admin/roles')
  },

  createRole(input: CreateRoleInput): Promise<{ role: Role }> {
    return request('/api/admin/roles', { method: 'POST', body: input })
  },

  /** Deletes an unused role; the gateway answers 204 or 409 `role_in_use`. */
  deleteRole(id: number): Promise<void> {
    return request(`/api/admin/roles/${id}`, { method: 'DELETE' })
  },

  updateRole(id: number, input: UpdateRoleInput): Promise<{ role: Role }> {
    return request(`/api/admin/roles/${id}`, { method: 'PATCH', body: input })
  },

  putCapabilities(id: number, capabilities: CapabilityTemplate): Promise<void> {
    return request(`/api/admin/roles/${id}/capabilities`, {
      method: 'PUT',
      body: { capabilities },
    })
  },

  /** Resolved capabilities for a role, including everything inherited from ancestors. */
  getEffectiveCapabilities(id: number): Promise<{ capabilities: CapabilityTemplate }> {
    return request(`/api/admin/roles/${id}/effective-capabilities`)
  },

  listAudit(query: AuditListQuery = {}): Promise<AuditListResult> {
    return request(`/api/admin/audit${auditQueryString(query)}`)
  },

  /** Recomputes the audit hash chain and reports the first broken link. */
  verifyAudit(): Promise<AuditVerifyResult> {
    return request('/api/admin/audit/verify')
  },

  /** 用量 KPI：请求/身份/耗时与租户运行时长（网关口径）。 */
  usageSummary(query: UsageQuery = {}): Promise<UsageSummary> {
    return request(`/api/admin/usage/summary${usageQueryString(query)}`)
  },

  /** 用量报表：day/user/route 三种分组，服务端分页。 */
  usageReport(query: UsageReportQuery): Promise<UsageReport> {
    return request(`/api/admin/usage/report${usageQueryString(query)}`)
  },

  /** Tenant lifecycle state per user; the gateway never exposes container ids or IPs. */
  listTenants(): Promise<{ tenants: TenantSummary[] }> {
    return request('/api/admin/tenants')
  },

  restartTenant(userId: number): Promise<{ state: TenantState }> {
    return request(`/api/admin/tenants/${userId}/restart`, { method: 'POST' })
  },

  stopTenant(userId: number): Promise<{ state: TenantState }> {
    return request(`/api/admin/tenants/${userId}/stop`, { method: 'POST' })
  },

  /** Metadata for the current user's personal credentials (never values). */
  listSecrets(): Promise<{ secrets: SecretMeta[] }> {
    return request('/api/me/secrets')
  },

  /** 用户首页概览：角色、有效能力、工作区状态与起步样例（只读）。 */
  meHome(): Promise<MeHome> {
    return request('/api/me/home')
  },

  setSecret(kind: SecretKind, value: string): Promise<void> {
    return request(`/api/me/secrets/${kind}`, { method: 'PUT', body: { value } })
  },

  deleteSecret(kind: SecretKind): Promise<void> {
    return request(`/api/me/secrets/${kind}`, { method: 'DELETE' })
  },

  listProjects(): Promise<{ projects: ProjectSummary[] }> {
    return request('/api/projects')
  },

  createProject(input: {
    name: string
    description?: string
    orgUnitId?: number | null
  }): Promise<{ project: ProjectDetail }> {
    return request('/api/projects', { method: 'POST', body: input })
  },

  getProject(projectId: number): Promise<{ project: ProjectDetail }> {
    return request(`/api/projects/${projectId}`)
  },

  updateProject(
    projectId: number,
    input: { name?: string; description?: string; orgUnitId?: number | null },
  ): Promise<{ project: ProjectDetail }> {
    return request(`/api/projects/${projectId}`, { method: 'PATCH', body: input })
  },

  /** 删除项目需要输入项目名确认；服务端精确比对 `confirm`。 */
  deleteProject(projectId: number, name: string): Promise<void> {
    return request(`/api/projects/${projectId}`, { method: 'DELETE', body: { confirm: name } })
  },

  // —— 组织模型 ——

  getOrgTree(): Promise<{ tree: OrgUnitNode[] }> {
    return request('/api/org/tree')
  },

  getMyOrg(): Promise<{ memberships: MyOrgMembership[] }> {
    return request('/api/me/org')
  },

  getOrgUnit(unitId: number): Promise<{ unit: OrgUnitDetail }> {
    return request(`/api/org/units/${unitId}`)
  },

  createOrgUnit(input: {
    parentId: number | null
    name: string
    kind: OrgUnitKind
    sort?: number
  }): Promise<{ unit: OrgUnitSummary }> {
    return request('/api/org/units', { method: 'POST', body: input })
  },

  updateOrgUnit(
    unitId: number,
    input: { name?: string; kind?: OrgUnitKind; sort?: number },
  ): Promise<{ unit: OrgUnitSummary }> {
    return request(`/api/org/units/${unitId}`, { method: 'PATCH', body: input })
  },

  moveOrgUnit(unitId: number, parentId: number | null): Promise<{ unit: OrgUnitSummary }> {
    return request(`/api/org/units/${unitId}/move`, {
      method: 'POST',
      body: { parentId },
    })
  },

  archiveOrgUnit(unitId: number): Promise<void> {
    return request(`/api/org/units/${unitId}/archive`, { method: 'POST' })
  },

  listOrgCandidates(
    unitId: number,
    query: string,
  ): Promise<{ candidates: OrgMembershipCandidate[] }> {
    const params = new URLSearchParams({ q: query })
    return request(`/api/org/units/${unitId}/member-candidates?${params.toString()}`)
  },

  addOrgMembership(
    unitId: number,
    input: {
      userId: number
      title?: string
      role?: OrgMembershipRole
      isPrimary?: boolean
      effectiveFrom?: string
      effectiveTo?: string | null
    },
  ): Promise<{ membership: OrgMembershipView }> {
    return request(`/api/org/units/${unitId}/members`, { method: 'POST', body: input })
  },

  updateOrgMembership(
    membershipId: number,
    input: { title?: string; role?: OrgMembershipRole; isPrimary?: boolean },
  ): Promise<{ membership: OrgMembershipView }> {
    return request(`/api/org/memberships/${membershipId}`, { method: 'PATCH', body: input })
  },

  endOrgMembership(membershipId: number): Promise<void> {
    return request(`/api/org/memberships/${membershipId}/end`, { method: 'POST' })
  },

  listProjectMembers(projectId: number): Promise<{ members: ProjectMember[] }> {
    return request(`/api/projects/${projectId}/members`)
  },

  searchMemberCandidates(
    projectId: number,
    query: string,
  ): Promise<{ candidates: ProjectMemberCandidate[] }> {
    const params = new URLSearchParams({ q: query })
    return request(`/api/projects/${projectId}/member-candidates?${params.toString()}`)
  },

  addProjectMember(
    projectId: number,
    userId: number,
    role: ProjectRole = 'member',
  ): Promise<{ member: ProjectMember }> {
    return request(`/api/projects/${projectId}/members`, {
      method: 'POST',
      body: { userId, role },
    })
  },

  updateProjectMemberRole(
    projectId: number,
    userId: number,
    role: ProjectRole,
  ): Promise<{ member: ProjectMember }> {
    return request(`/api/projects/${projectId}/members/${userId}`, {
      method: 'PATCH',
      body: { role },
    })
  },

  removeProjectMember(projectId: number, userId: number): Promise<void> {
    return request(`/api/projects/${projectId}/members/${userId}`, { method: 'DELETE' })
  },

  listProjectIntegrations(projectId: number): Promise<{ integrations: ProjectIntegrationView[] }> {
    return request(`/api/projects/${projectId}/integrations`)
  },

  putProjectIntegration(
    projectId: number,
    key: IntegrationKey,
    input: ProjectIntegrationConfigInput,
  ): Promise<{ integration: ProjectIntegrationView }> {
    return request(`/api/projects/${projectId}/integrations/${key}`, {
      method: 'PUT',
      body: input,
    })
  },

  /** 显式端点探测；GET 列表不会触发任何外呼。 */
  probeProjectIntegration(
    projectId: number,
    key: IntegrationKey,
  ): Promise<{ probe: ProbeResult }> {
    return request(`/api/projects/${projectId}/integrations/${key}/probe`, { method: 'POST' })
  },

  getProjectCapabilityReadiness(
    projectId: number,
  ): Promise<{ readiness: ProjectReadinessOverview }> {
    return request(`/api/projects/${projectId}/capability-readiness`)
  },

  /** 显式供给检查：只读容器标签，不重建。 */
  checkProjectCapabilitySupply(projectId: number): Promise<{ check: ProjectSupplyCheck }> {
    return request(`/api/projects/${projectId}/capability-readiness/check`, { method: 'POST' })
  },

  // ---- 分层上下文 ---------------------------------------------------------------

  /** 当前用户合成后的生效上下文（预览、预算、链接图）。 */
  getEffectiveContext(): Promise<{ effective: EffectiveContext }> {
    return request('/api/context/effective')
  },

  getContextNote(id: number): Promise<{ note: ContextNote }> {
    return request(`/api/context/notes/${id}`)
  },

  getMyContext(): Promise<{
    effective: EffectiveContext
    notes: ContextNote[]
    proposals: ContextProposal[]
  }> {
    return request('/api/me/context')
  },

  createMyContextNote(input: {
    slug: string
    title: string
    body: string
  }): Promise<{ note: ContextNote }> {
    return request('/api/me/context/notes', { method: 'POST', body: input })
  },

  updateMyContextNote(id: number, input: UpdateContextNoteInput): Promise<{ note: ContextNote }> {
    return request(`/api/me/context/notes/${id}`, { method: 'PUT', body: input })
  },

  deleteMyContextNote(id: number): Promise<void> {
    return request(`/api/me/context/notes/${id}`, { method: 'DELETE' })
  },

  applyMyContextProposal(
    id: number,
  ): Promise<{ proposal: ContextProposal; note: ContextNote }> {
    return request(`/api/me/context/proposals/${id}/apply`, { method: 'POST' })
  },

  rejectMyContextProposal(id: number): Promise<{ proposal: ContextProposal }> {
    return request(`/api/me/context/proposals/${id}/reject`, { method: 'POST' })
  },

  getProjectContext(projectId: number): Promise<{
    notes: ContextNote[]
    proposals: ContextProposal[]
    canEdit: boolean
  }> {
    return request(`/api/projects/${projectId}/context`)
  },

  createProjectContextNote(
    projectId: number,
    input: { slug: string; title: string; body: string },
  ): Promise<{ note: ContextNote }> {
    return request(`/api/projects/${projectId}/context/notes`, { method: 'POST', body: input })
  },

  updateProjectContextNote(
    projectId: number,
    id: number,
    input: UpdateContextNoteInput,
  ): Promise<{ note: ContextNote }> {
    return request(`/api/projects/${projectId}/context/notes/${id}`, {
      method: 'PUT',
      body: input,
    })
  },

  deleteProjectContextNote(projectId: number, id: number): Promise<void> {
    return request(`/api/projects/${projectId}/context/notes/${id}`, { method: 'DELETE' })
  },

  applyProjectContextProposal(
    projectId: number,
    id: number,
  ): Promise<{ proposal: ContextProposal; note: ContextNote }> {
    return request(`/api/projects/${projectId}/context/proposals/${id}/apply`, {
      method: 'POST',
    })
  },

  rejectProjectContextProposal(
    projectId: number,
    id: number,
  ): Promise<{ proposal: ContextProposal }> {
    return request(`/api/projects/${projectId}/context/proposals/${id}/reject`, {
      method: 'POST',
    })
  },

  /** 管理台：全部作用域的笔记（不传 scope 时返回全部）。 */
  listContextNotes(query: ContextNoteQuery = {}): Promise<{ notes: ContextNote[] }> {
    return request(`/api/admin/context/notes${contextNoteQueryString(query)}`)
  },

  createContextNote(input: CreateContextNoteInput): Promise<{ note: ContextNote }> {
    return request('/api/admin/context/notes', { method: 'POST', body: input })
  },

  updateContextNote(
    id: number,
    input: UpdateContextNoteInput,
  ): Promise<{ note: ContextNote }> {
    return request(`/api/admin/context/notes/${id}`, { method: 'PUT', body: input })
  },

  /** 归档（软删除）；列表带 includeArchived 时才可见。 */
  deleteContextNote(id: number): Promise<void> {
    return request(`/api/admin/context/notes/${id}`, { method: 'DELETE' })
  },

  listContextNoteRevisions(id: number): Promise<{ revisions: ContextNoteRevision[] }> {
    return request(`/api/admin/context/notes/${id}/revisions`)
  },

  /** 回滚 = 以旧内容写新版本，历史不丢。 */
  revertContextNote(id: number, version: number): Promise<{ note: ContextNote }> {
    return request(`/api/admin/context/notes/${id}/revert`, {
      method: 'POST',
      body: { version },
    })
  },

  listContextProposals(query: ContextProposalQuery = {}): Promise<{
    proposals: ContextProposal[]
  }> {
    return request(`/api/admin/context/proposals${contextProposalQueryString(query)}`)
  },

  applyContextProposal(
    id: number,
  ): Promise<{ proposal: ContextProposal; note: ContextNote }> {
    return request(`/api/admin/context/proposals/${id}/apply`, { method: 'POST' })
  },

  rejectContextProposal(id: number): Promise<{ proposal: ContextProposal }> {
    return request(`/api/admin/context/proposals/${id}/reject`, { method: 'POST' })
  },

  lintContext(): Promise<{ findings: ContextLintFinding[] }> {
    return request('/api/admin/context/lint')
  },

  exportContextSnapshot(): Promise<ContextExportResult> {
    return request('/api/admin/context/export', { method: 'POST' })
  },

  // —— API 密钥（对外 Open API）——

  listApiKeys(): Promise<{ keys: ApiKeySummary[] }> {
    return request('/api/admin/api-keys')
  },

  /** 创建响应里的 `secret` 只返回这一次，之后无法读取。 */
  createApiKey(input: ApiKeyCreateInput): Promise<ApiKeyCreated> {
    return request('/api/admin/api-keys', { method: 'POST', body: input })
  },

  revokeApiKey(keyId: number): Promise<{ key: ApiKeySummary }> {
    return request(`/api/admin/api-keys/${keyId}/revoke`, { method: 'POST' })
  },

  // —— Webhook 订阅 ——

  listWebhooks(): Promise<{ webhooks: WebhookSubscription[] }> {
    return request('/api/admin/webhooks')
  },

  /** 创建响应里的 `secret` 只返回这一次，之后无法读取。 */
  createWebhook(input: {
    name: string
    url: string
    events: WebhookEventKind[]
    projectId: number | null
  }): Promise<WebhookSubscriptionCreated> {
    return request('/api/admin/webhooks', { method: 'POST', body: input })
  },

  updateWebhook(
    id: number,
    patch: {
      name?: string
      url?: string
      events?: WebhookEventKind[]
      enabled?: boolean
    },
  ): Promise<{ webhook: WebhookSubscription }> {
    return request(`/api/admin/webhooks/${id}`, { method: 'PATCH', body: patch })
  },

  disableWebhook(id: number, reason: string): Promise<{ webhook: WebhookSubscription }> {
    return request(`/api/admin/webhooks/${id}/disable`, { method: 'POST', body: { reason } })
  },

  rotateWebhookSecret(id: number): Promise<WebhookSubscriptionCreated> {
    return request(`/api/admin/webhooks/${id}/rotate-secret`, { method: 'POST' })
  },

  testWebhook(id: number): Promise<{
    result: { ok: boolean; deliveryId: number; status?: number; error?: string }
  }> {
    return request(`/api/admin/webhooks/${id}/test`, { method: 'POST' })
  },

  listWebhookDeliveries(id: number): Promise<{ deliveries: WebhookDeliverySummary[] }> {
    return request(`/api/admin/webhooks/${id}/deliveries`)
  },

  // —— 身份源（SSO / OIDC）——

  listIdentityProviders(): Promise<{ providers: IdentityProviderSummary[] }> {
    return request('/api/admin/identity-providers')
  },

  createIdentityProvider(
    input: IdentityProviderCreateInput,
  ): Promise<{ provider: IdentityProviderSummary }> {
    return request('/api/admin/identity-providers', { method: 'POST', body: input })
  },

  updateIdentityProvider(
    id: number,
    patch: IdentityProviderUpdateInput,
  ): Promise<{ provider: IdentityProviderSummary }> {
    return request(`/api/admin/identity-providers/${id}`, { method: 'PATCH', body: patch })
  },

  /** client secret 只写不回显；轮换走独立接口，响应同样不含 secret。 */
  rotateIdentityProviderSecret(
    id: number,
    clientSecret: string,
  ): Promise<{ provider: IdentityProviderSummary }> {
    return request(`/api/admin/identity-providers/${id}/rotate-secret`, {
      method: 'POST',
      body: { clientSecret },
    })
  },

  /** LDAP 服务账号绑定密码只写不回显；匿名目录没有可轮换的密码。 */
  rotateIdentityProviderBindSecret(
    id: number,
    bindSecret: string,
  ): Promise<{ provider: IdentityProviderSummary }> {
    return request(`/api/admin/identity-providers/${id}/rotate-bind-secret`, {
      method: 'POST',
      body: { bindSecret },
    })
  },

  testIdentityProvider(id: number): Promise<IdentityProviderTestResult> {
    return request(`/api/admin/identity-providers/${id}/test`, { method: 'POST' })
  },

  deleteIdentityProvider(id: number): Promise<void> {
    return request(`/api/admin/identity-providers/${id}`, { method: 'DELETE' })
  },

  // —— 知识库 ——

  listKbCategories(): Promise<{ categories: KbCategory[] }> {
    return request('/api/kb/categories')
  },

  listKbArticles(query: KbListQuery = {}): Promise<KbArticleList> {
    return request(`/api/kb/articles${kbQueryString(query)}`)
  },

  /** 「我的」页签：本人用户级文章，含草稿与归档。 */
  listMyKbArticles(query: KbListQuery = {}): Promise<KbArticleList> {
    return request(`/api/kb/mine${kbQueryString(query)}`)
  },

  getKbArticle(articleId: number): Promise<{ article: KbArticleDetail }> {
    return request(`/api/kb/articles/${articleId}`)
  },

  createKbArticle(input: KbArticleCreateInput): Promise<{ article: KbArticleSummary }> {
    return request('/api/kb/articles', { method: 'POST', body: input })
  },

  updateKbArticle(
    articleId: number,
    patch: KbArticleUpdateInput,
  ): Promise<{ article: KbArticleSummary }> {
    return request(`/api/kb/articles/${articleId}`, { method: 'PATCH', body: patch })
  },

  publishKbArticle(articleId: number): Promise<{ article: KbArticleSummary }> {
    return request(`/api/kb/articles/${articleId}/publish`, { method: 'POST' })
  },

  archiveKbArticle(articleId: number): Promise<{ article: KbArticleSummary }> {
    return request(`/api/kb/articles/${articleId}/archive`, { method: 'POST' })
  },

  restoreKbArticle(articleId: number): Promise<{ article: KbArticleSummary }> {
    return request(`/api/kb/articles/${articleId}/restore`, { method: 'POST' })
  },

  listKbRevisions(articleId: number): Promise<{ revisions: KbArticleRevisionSummary[] }> {
    return request(`/api/kb/articles/${articleId}/revisions`)
  },

  revertKbArticle(articleId: number, version: number): Promise<{ article: KbArticleSummary }> {
    return request(`/api/kb/articles/${articleId}/revert`, { method: 'POST', body: { version } })
  },

  /** 管理视图：全部状态文章（管理员）。 */
  listAdminKbArticles(query: KbListQuery = {}): Promise<KbArticleList> {
    return request(`/api/admin/kb/articles${kbQueryString(query)}`)
  },

  createKbCategory(input: {
    slug: string
    name: string
    description?: string
    sortOrder?: number
  }): Promise<{ category: KbCategory }> {
    return request('/api/admin/kb/categories', { method: 'POST', body: input })
  },

  updateKbCategory(
    categoryId: number,
    patch: { slug?: string; name?: string; description?: string; sortOrder?: number },
  ): Promise<{ category: KbCategory }> {
    return request(`/api/admin/kb/categories/${categoryId}`, { method: 'PATCH', body: patch })
  },

  /** 管理台：过载保护与集成探测熔断的当前状态（只读）。 */
  systemStatus(): Promise<SystemStatus> {
    return request('/api/admin/system-status')
  },
}
