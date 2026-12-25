export * from './roles.js'
export * from './projects.js'
export * from './organization.js'
export * from './context.js'
export * from './authz.js'
export * from './masking.js'
export * from './api-keys.js'
export * from './webhooks.js'
export * from './kb.js'
export * from './identity-providers.js'
export * from './usage.js'
export * from './me-home.js'

export type RoleKind = 'admin' | 'category' | 'subrole'
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type ApprovalPolicy = 'ask' | 'never'
export type UserStatus = 'active' | 'disabled'

export interface CapabilityTemplate {
  tools?: string[]
  mcpServers?: string[]
  skills?: string[]
  sandboxMode?: SandboxMode
  approvalPolicy?: ApprovalPolicy
  pluginInstall?: boolean
  webAccess?: boolean
  subagents?: boolean
  shell?: boolean
  networkEgress?: string[]
  approvalRules?: string[]
}

export interface Role {
  id: number
  parentId: number | null
  name: string
  kind: RoleKind
  approverRoleId: number | null
}

export interface RoleWithCapabilities extends Role {
  capabilities: CapabilityTemplate
}

export interface UserSummary {
  id: number
  username: string
  displayName: string
  roleId: number
  status: UserStatus
  mustChangePassword: boolean
  /**
   * True when the user's current role has kind `admin`. Present on auth
   * responses (`/api/auth/*`) so the login page can decide between the admin
   * console and the user's own workspace; absent on older responses, which the
   * UI treats as the admin console for compatibility.
   */
  isAdmin?: boolean
  /**
   * True when the current session is restricted to MFA enrollment (the
   * deployment requires MFA and this account has not enrolled yet). Present on
   * login and `/api/auth/me`; absent elsewhere.
   */
  mfaEnrollmentRequired?: boolean
}

/** MFA state of the signed-in user (`GET /api/auth/mfa`). */
export interface MfaStatus {
  /** False when the gateway has no secrets master key, so MFA cannot be offered. */
  available: boolean
  enabled: boolean
  confirmedAt: string | null
  recoveryCodesRemaining: number
  /** True when this deployment requires MFA for the current user's role. */
  required: boolean
}

/** One login session of the signed-in user (`GET /api/auth/sessions`). */
export interface SessionSummary {
  /** Short, non-secret identifier: first 12 hex chars of the token hash. */
  id: string
  /** True for the session that made this request. */
  current: boolean
  createdAt: string
  lastSeenAt: string
  expiresAt: string
  ip: string | null
  userAgent: string | null
}

/** Lifecycle state of a user's tenant container. */
export type TenantState = 'absent' | 'created' | 'starting' | 'running' | 'stopped' | 'error'

/**
 * One row of `GET /api/admin/tenants`. Deliberately excludes container ids and
 * IPs: the admin UI only ever sees the lifecycle state.
 */
export interface TenantSummary {
  userId: number
  username: string
  state: TenantState
  lastActiveAt: string | null
}
