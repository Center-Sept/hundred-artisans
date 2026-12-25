/**
 * 身份源（P1 SSO：OIDC + LDAP/AD）对外类型。
 *
 * 列表与详情永远不含 secret（OIDC client secret / LDAP 绑定密码）：secret 只在
 * 创建/轮换请求体里出现，加密后落库，读接口一律不返回。登录页只拿公开的
 * slug + name + type。
 */
export const OIDC_TOKEN_AUTH_METHODS = ['client_secret_post', 'client_secret_basic'] as const

export type OidcTokenAuthMethod = (typeof OIDC_TOKEN_AUTH_METHODS)[number]

export function isOidcTokenAuthMethod(value: unknown): value is OidcTokenAuthMethod {
  return typeof value === 'string' && (OIDC_TOKEN_AUTH_METHODS as readonly string[]).includes(value)
}

export const OIDC_TOKEN_AUTH_METHOD_LABELS: Record<OidcTokenAuthMethod, string> = {
  client_secret_post: '请求体（client_secret_post）',
  client_secret_basic: 'HTTP Basic（client_secret_basic）',
}

export const IDENTITY_PROVIDER_TYPES = ['oidc', 'ldap'] as const

export type IdentityProviderType = (typeof IDENTITY_PROVIDER_TYPES)[number]

export function isIdentityProviderType(value: unknown): value is IdentityProviderType {
  return typeof value === 'string' && (IDENTITY_PROVIDER_TYPES as readonly string[]).includes(value)
}

/** 两类身份源共有的元数据；不含任何密文或 secret。 */
export interface IdentityProviderSummaryBase {
  id: number
  slug: string
  name: string
  /** true = 首次登录自动建号（角色只能是 default_role_id 指向的非管理员角色）。 */
  autoProvision: boolean
  defaultRoleId: number | null
  defaultRoleName: string | null
  enabled: boolean
  createdBy: number | null
  createdAt: string
  updatedAt: string
}

/** OIDC 身份源摘要。 */
export interface OidcIdentityProviderSummary extends IdentityProviderSummaryBase {
  type: 'oidc'
  /** 已去掉尾部斜杠的 issuer，与 ID Token 的 iss 严格比较。 */
  issuer: string
  clientId: string
  tokenAuthMethod: OidcTokenAuthMethod
  /** `openid` 由网关强制包含；其余按配置。 */
  scopes: string[]
}

/** LDAP/AD 身份源摘要；绑定密码永不出现，只用 caConfigured 表示是否配置了 CA。 */
export interface LdapIdentityProviderSummary extends IdentityProviderSummaryBase {
  type: 'ldap'
  url: string
  baseDn: string
  /** 服务账号 DN；null = 匿名绑定。 */
  bindDn: string | null
  userFilter: string
  attrUsername: string
  attrEmail: string | null
  attrDisplayName: string | null
  caConfigured: boolean
}

export type IdentityProviderSummary =
  | OidcIdentityProviderSummary
  | LdapIdentityProviderSummary

export function isOidcProvider(
  provider: IdentityProviderSummary,
): provider is OidcIdentityProviderSummary {
  return provider.type === 'oidc'
}

export function isLdapProvider(
  provider: IdentityProviderSummary,
): provider is LdapIdentityProviderSummary {
  return provider.type === 'ldap'
}

/** 登录页展示的身份源（公开、匿名可读）。 */
export interface SsoProviderEntry {
  slug: string
  name: string
  type: IdentityProviderType
}

export interface SsoProvidersResponse {
  /** 至少有一个当前可用的启用身份源时才为 true（OIDC 需主密钥；LDAP 匿名目录不需要）。 */
  available: boolean
  providers: SsoProviderEntry[]
}

/** 创建 OIDC 身份源；clientSecret 只写不回显。 */
export interface OidcIdentityProviderCreateInput {
  /** 缺省或 'oidc'。 */
  type?: 'oidc'
  slug: string
  name: string
  issuer: string
  clientId: string
  clientSecret: string
  tokenAuthMethod?: OidcTokenAuthMethod
  scopes?: string[] | string
  autoProvision?: boolean
  defaultRoleId?: number | null
  enabled?: boolean
}

/** 创建 LDAP/AD 身份源；bindSecret 只写不回显。 */
export interface LdapIdentityProviderCreateInput {
  type: 'ldap'
  slug: string
  name: string
  url: string
  baseDn: string
  /** 服务账号 DN；null/省略 = 匿名绑定（此时 bindSecret 必须为空）。 */
  bindDn?: string | null
  bindSecret?: string | null
  userFilter: string
  attrUsername: string
  attrEmail?: string | null
  attrDisplayName?: string | null
  caPem?: string | null
  autoProvision?: boolean
  defaultRoleId?: number | null
  enabled?: boolean
}

export type IdentityProviderCreateInput =
  | OidcIdentityProviderCreateInput
  | LdapIdentityProviderCreateInput

/** 更新 OIDC 身份源；不传 clientSecret（轮换走单独接口），字段留空表示不变。 */
export interface OidcIdentityProviderUpdateInput {
  name?: string
  issuer?: string
  clientId?: string
  tokenAuthMethod?: OidcTokenAuthMethod
  scopes?: string[] | string
  autoProvision?: boolean
  defaultRoleId?: number | null
  enabled?: boolean
}

/**
 * 更新 LDAP 身份源。type 不可变；改 bindDn 必须同时给新 bindSecret；
 * bindDn:null 清空绑定；caPem:null 清空 CA。
 */
export interface LdapIdentityProviderUpdateInput {
  name?: string
  url?: string
  baseDn?: string
  bindDn?: string | null
  bindSecret?: string
  userFilter?: string
  attrUsername?: string
  attrEmail?: string | null
  attrDisplayName?: string | null
  caPem?: string | null
  autoProvision?: boolean
  defaultRoleId?: number | null
  enabled?: boolean
}

export type IdentityProviderUpdateInput =
  | OidcIdentityProviderUpdateInput
  | LdapIdentityProviderUpdateInput

/** 连通性测试结果：成功时只给 endpoint host/baseDn，失败给固定错误码（不回显响应体）。 */
export interface IdentityProviderTestResult {
  ok: boolean
  issuer?: string
  authorizationEndpointHost?: string
  tokenEndpointHost?: string
  jwksHost?: string
  /** LDAP：只给目录 URL 的 host:port，不含 DN/过滤值。 */
  urlHost?: string
  baseDn?: string
  tls?: boolean
  error?: string
}

/** 外部身份与本地账号的绑定元数据（管理/排障用，不含 token）。 */
export interface UserIdentitySummary {
  id: number
  userId: number
  providerId: number
  subject: string
  email: string | null
  displayName: string | null
  createdAt: string
  lastLoginAt: string | null
}
