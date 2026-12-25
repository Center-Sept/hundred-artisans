import { createSecureContext } from 'node:tls'
import { X509Certificate } from 'node:crypto'
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Database } from 'better-sqlite3'
import {
  isOidcTokenAuthMethod,
  type IdentityProviderSummary,
  type LdapIdentityProviderSummary,
  type OidcTokenAuthMethod,
} from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import { SecretsKeyMissingError } from '../secrets/store.js'
import {
  IdentityProviderSlugTakenError,
  IdentityProviderStore,
  LdapBindSecretRequiredError,
  normalizeScopes,
  type IdentityProviderPatch,
  type LdapConnectionConfig,
} from '../sso/store.js'
import { validateUserFilter } from '../sso/ldap/filter.js'
import { LdapError, type LdapTestResult } from '../sso/ldap/client.js'
import { endpointHost, normalizeIssuer, OidcError, type OidcClient } from '../sso/oidc.js'

/**
 * 身份源管理（仅全局管理员；`/api/admin/**` 已由全局钩子强制管理员身份与 CSRF）。
 *
 * client secret / LDAP 绑定密码只在创建/轮换请求体里出现，AES-GCM 加密后落库；
 * 列表、详情、审计与错误响应都不含 secret。删除只在没有外部身份绑定时允许，
 * 否则提示停用。
 *
 * 类型在创建后不可变：每个 handler 按 `current.type` 分派，跨类型字段一律
 * `400 invalid_request`，避免出现 OIDC 行带着 LDAP 列或反之。
 */

export interface AdminIdentityProviderRouteDeps {
  db: Database
  store: IdentityProviderStore
  oidc: OidcClient
  audit: AuditLog
  now: () => Date
  /** 明文 ldap:// 是否被允许（与登录链路同一个开关）。 */
  ldapAllowPlaintext: boolean
  /** LDAP 连通性测试（登录链路只做绑定，管理台要单独测 base DN 可达）。 */
  testLdapConnection: (config: LdapConnectionConfig) => Promise<LdapTestResult>
}

const ID_PATTERN = /^[1-9]\d{0,9}$/
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/
const NAME_MAX = 64
const CLIENT_ID_MAX = 256
const CLIENT_SECRET_MAX = 512
const MAX_SCOPES = 20
const SCOPE_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/

const LDAP_URL_MAX = 512
const LDAP_DN_MAX = 1024
const LDAP_FILTER_MAX = 512
const LDAP_BIND_SECRET_MAX = 512
const LDAP_CA_MAX = 64 * 1024
const LDAP_ATTR_PATTERN = /^[A-Za-z][A-Za-z0-9.-]{0,63}$/
/** PEM 只允许可打印 ASCII 与换行/回车/制表符；证书链不超过 64 KiB。 */
const PEM_ALLOWED = /^[\x09\x0a\x0d\x20-\x7e]*$/

/** 只在创建/更新路由里用于识别跨类型字段。 */
const OIDC_ONLY_FIELDS = [
  'issuer',
  'clientId',
  'clientSecret',
  'tokenAuthMethod',
  'scopes',
] as const
const LDAP_ONLY_FIELDS = [
  'url',
  'baseDn',
  'bindDn',
  'bindSecret',
  'userFilter',
  'attrUsername',
  'attrEmail',
  'attrDisplayName',
  'caPem',
] as const

type ReadResult<T> = { ok: true; value: T } | { ok: false; error: string }

function controlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value)
}

function hasAnyField(body: Record<string, unknown>, fields: readonly string[]): boolean {
  return fields.some((field) => body[field] !== undefined)
}

function readId(value: string | undefined): number | null {
  if (value === undefined || !ID_PATTERN.test(value)) return null
  const id = Number(value)
  return Number.isSafeInteger(id) ? id : null
}

function sendInvalid(reply: FastifyReply, error: string): FastifyReply {
  return reply.code(400).send({ error })
}

function sendKeyMissing(reply: FastifyReply): FastifyReply {
  return reply.code(503).send({ error: 'secrets_key_missing' })
}

function normalizeName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > NAME_MAX || controlChars(trimmed)) return null
  return trimmed
}

function normalizeClientId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > CLIENT_ID_MAX || controlChars(trimmed)) return null
  return trimmed
}

function normalizeClientSecret(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (value === '' || value.length > CLIENT_SECRET_MAX || controlChars(value)) return null
  return value
}

/** scopes 接受字符串（空格分隔）或字符串数组；`openid` 由 normalizeScopes 强制包含。 */
function normalizeScopesInput(value: unknown): string[] | null {
  let entries: unknown
  if (Array.isArray(value)) entries = value
  else if (typeof value === 'string') entries = value.split(/\s+/).filter((item) => item !== '')
  else return null
  const list = entries as unknown[]
  if (list.length === 0 || list.length > MAX_SCOPES) return null
  for (const item of list) {
    if (typeof item !== 'string' || !SCOPE_PATTERN.test(item)) return null
  }
  return normalizeScopes(list as string[])
}

function readIssuer(value: unknown, allowHttp: boolean): string | null {
  if (typeof value !== 'string') return null
  try {
    return normalizeIssuer(value, allowHttp)
  } catch {
    return null
  }
}

/** 默认角色必须存在且不是管理员角色（自动建号不得产出管理员）。 */
function readDefaultRoleId(
  db: Database,
  value: unknown,
): { ok: true; roleId: number | null } | { ok: false } {
  if (value === null) return { ok: true, roleId: null }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return { ok: false }
  const role = db.prepare('select kind from roles where id = ?').get(value) as
    | { kind: string }
    | undefined
  if (role === undefined || role.kind === 'admin') return { ok: false }
  return { ok: true, roleId: value }
}

interface CommonOptions {
  autoProvision: boolean
  defaultRoleId: number | null
  enabled: boolean
}

/** 两类身份源共用的创建选项；自动建号必须有可分配的非管理员角色。 */
function readCommonCreateOptions(
  db: Database,
  body: Record<string, unknown>,
): ReadResult<CommonOptions> {
  if (body.autoProvision !== undefined && typeof body.autoProvision !== 'boolean') {
    return { ok: false, error: 'invalid_request' }
  }
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
    return { ok: false, error: 'invalid_request' }
  }
  let defaultRoleId: number | null = null
  if (body.defaultRoleId !== undefined) {
    const role = readDefaultRoleId(db, body.defaultRoleId)
    if (!role.ok) return { ok: false, error: 'invalid_role' }
    defaultRoleId = role.roleId
  }
  if (body.autoProvision === true && defaultRoleId === null) {
    return { ok: false, error: 'invalid_role' }
  }
  return {
    ok: true,
    value: {
      autoProvision: body.autoProvision === true,
      defaultRoleId,
      enabled: body.enabled !== false,
    },
  }
}

// ---------------------------------------------------------------------------
// LDAP 输入校验：保存时就把「登录时才会炸」的配置拒掉。
// ---------------------------------------------------------------------------

interface LdapConnectionInput {
  url: string
  baseDn: string
  bindDn: string | null
  bindSecret: string | null
  userFilter: string
  attrUsername: string
  attrEmail: string | null
  attrDisplayName: string | null
  caPem: string | null
}

/**
 * 目录 URL：只允许 ldap/ldaps、无 userinfo/query/fragment、无 path（base DN
 * 走单独字段），端口由 URL 解析器校验；明文仅在开关打开时允许。
 */
function normalizeLdapUrl(value: unknown, allowPlaintext: boolean): ReadResult<string> {
  if (typeof value !== 'string') return { ok: false, error: 'invalid_ldap_url' }
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > LDAP_URL_MAX || controlChars(trimmed)) {
    return { ok: false, error: 'invalid_ldap_url' }
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return { ok: false, error: 'invalid_ldap_url' }
  }
  if (url.protocol !== 'ldap:' && url.protocol !== 'ldaps:') {
    return { ok: false, error: 'invalid_ldap_url' }
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, error: 'invalid_ldap_url' }
  }
  if (url.search !== '' || url.hash !== '') return { ok: false, error: 'invalid_ldap_url' }
  if (url.pathname !== '' && url.pathname !== '/') return { ok: false, error: 'invalid_ldap_url' }
  if (url.hostname === '') return { ok: false, error: 'invalid_ldap_url' }
  if (url.protocol === 'ldap:' && !allowPlaintext) {
    return { ok: false, error: 'ldap_plaintext_forbidden' }
  }
  return { ok: true, value: trimmed }
}

function normalizeDn(value: unknown, error: string): ReadResult<string> {
  if (typeof value !== 'string') return { ok: false, error }
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > LDAP_DN_MAX || controlChars(trimmed)) {
    return { ok: false, error }
  }
  return { ok: true, value: trimmed }
}

function normalizeBindSecret(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (value === '' || value.length > LDAP_BIND_SECRET_MAX || controlChars(value)) return null
  return value
}

/** 过滤器模板：长度受限、必须含 `{username}`，并用占位值真解析一遍。 */
function normalizeUserFilter(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > LDAP_FILTER_MAX || controlChars(trimmed)) return null
  if (!trimmed.includes('{username}')) return null
  try {
    validateUserFilter(trimmed)
  } catch {
    return null
  }
  return trimmed
}

function normalizeRequiredAttr(value: unknown): string | null {
  if (typeof value !== 'string' || !LDAP_ATTR_PATTERN.test(value)) return null
  return value
}

function normalizeOptionalAttr(value: unknown): ReadResult<string | null> {
  if (value === undefined || value === null || value === '') return { ok: true, value: null }
  if (typeof value !== 'string' || !LDAP_ATTR_PATTERN.test(value)) {
    return { ok: false, error: 'invalid_ldap_attr' }
  }
  return { ok: true, value }
}

/** CA PEM 里必须至少有一段可被 OpenSSL 解析的证书。 */
const PEM_CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g

/**
 * CA PEM：`tls.createSecureContext({ca})` 对无效输入是静默忽略（错误延迟到握手），
 * 所以先用 X509Certificate 逐段真解析，再交给 TLS 上下文做最终确认；
 * `null`/空串表示使用系统信任库。
 */
function normalizeCaPem(value: unknown): ReadResult<string | null> {
  if (value === undefined || value === null || value === '') return { ok: true, value: null }
  if (typeof value !== 'string' || value.length > LDAP_CA_MAX || !PEM_ALLOWED.test(value)) {
    return { ok: false, error: 'invalid_ldap_ca' }
  }
  const blocks = value.match(PEM_CERT_BLOCK)
  if (blocks === null) return { ok: false, error: 'invalid_ldap_ca' }
  try {
    for (const block of blocks) {
      // 抛错即为非法证书；结果本身不需要保留。
      void new X509Certificate(block)
    }
    createSecureContext({ ca: value })
  } catch {
    return { ok: false, error: 'invalid_ldap_ca' }
  }
  return { ok: true, value }
}

function readLdapCreateInput(
  body: Record<string, unknown>,
  allowPlaintext: boolean,
): ReadResult<LdapConnectionInput> {
  const url = normalizeLdapUrl(body.url, allowPlaintext)
  if (!url.ok) return url
  const baseDn = normalizeDn(body.baseDn, 'invalid_ldap_base_dn')
  if (!baseDn.ok) return baseDn

  let bindDn: string | null = null
  if (body.bindDn !== undefined && body.bindDn !== null && body.bindDn !== '') {
    const dn = normalizeDn(body.bindDn, 'invalid_ldap_bind_dn')
    if (!dn.ok) return dn
    bindDn = dn.value
  }
  let bindSecret: string | null = null
  if (body.bindSecret !== undefined && body.bindSecret !== null && body.bindSecret !== '') {
    bindSecret = normalizeBindSecret(body.bindSecret)
    if (bindSecret === null) return { ok: false, error: 'invalid_ldap_bind_secret' }
  }
  if (bindDn === null && bindSecret !== null) return { ok: false, error: 'invalid_request' }
  if (bindDn !== null && bindSecret === null) {
    return { ok: false, error: 'invalid_ldap_bind_secret' }
  }

  const userFilter = normalizeUserFilter(body.userFilter)
  if (userFilter === null) return { ok: false, error: 'invalid_ldap_user_filter' }

  const attrUsername = normalizeRequiredAttr(body.attrUsername)
  if (attrUsername === null) return { ok: false, error: 'invalid_ldap_attr' }
  const attrEmail = normalizeOptionalAttr(body.attrEmail)
  if (!attrEmail.ok) return attrEmail
  const attrDisplayName = normalizeOptionalAttr(body.attrDisplayName)
  if (!attrDisplayName.ok) return attrDisplayName

  const caPem = normalizeCaPem(body.caPem)
  if (!caPem.ok) return caPem

  return {
    ok: true,
    value: {
      url: url.value,
      baseDn: baseDn.value,
      bindDn,
      bindSecret,
      userFilter,
      attrUsername,
      attrEmail: attrEmail.value,
      attrDisplayName: attrDisplayName.value,
      caPem: caPem.value,
    },
  }
}

/** 更新补丁：bindDn 换成新 DN 时必须同时带新 bindSecret；清空 bindDn 即清空密码。 */
function readLdapPatch(
  db: Database,
  current: LdapIdentityProviderSummary,
  body: Record<string, unknown>,
  allowPlaintext: boolean,
): ReadResult<IdentityProviderPatch> {
  if (hasAnyField(body, OIDC_ONLY_FIELDS)) return { ok: false, error: 'invalid_request' }

  const patch: IdentityProviderPatch = {}
  if (body.name !== undefined) {
    const name = normalizeName(body.name)
    if (name === null) return { ok: false, error: 'invalid_name' }
    patch.name = name
  }
  if (body.url !== undefined) {
    const url = normalizeLdapUrl(body.url, allowPlaintext)
    if (!url.ok) return url
    patch.url = url.value
  }
  if (body.baseDn !== undefined) {
    const baseDn = normalizeDn(body.baseDn, 'invalid_ldap_base_dn')
    if (!baseDn.ok) return baseDn
    patch.baseDn = baseDn.value
  }

  let nextBindDn: string | null | undefined
  if (body.bindDn !== undefined) {
    if (body.bindDn === null || body.bindDn === '') {
      nextBindDn = null
    } else {
      const dn = normalizeDn(body.bindDn, 'invalid_ldap_bind_dn')
      if (!dn.ok) return dn
      nextBindDn = dn.value
    }
    patch.bindDn = nextBindDn
  }
  if (body.bindSecret !== undefined) {
    const secret = normalizeBindSecret(body.bindSecret)
    if (secret === null) return { ok: false, error: 'invalid_ldap_bind_secret' }
    patch.bindSecret = secret
  }
  const effectiveBindDn = nextBindDn === undefined ? current.bindDn : nextBindDn
  if (effectiveBindDn === null) {
    if (patch.bindSecret !== undefined) return { ok: false, error: 'invalid_request' }
  } else if (
    patch.bindSecret === undefined &&
    nextBindDn !== undefined &&
    nextBindDn !== current.bindDn
  ) {
    return { ok: false, error: 'invalid_ldap_bind_secret' }
  }

  if (body.userFilter !== undefined) {
    const userFilter = normalizeUserFilter(body.userFilter)
    if (userFilter === null) return { ok: false, error: 'invalid_ldap_user_filter' }
    patch.userFilter = userFilter
  }
  if (body.attrUsername !== undefined) {
    const attrUsername = normalizeRequiredAttr(body.attrUsername)
    if (attrUsername === null) return { ok: false, error: 'invalid_ldap_attr' }
    patch.attrUsername = attrUsername
  }
  if (body.attrEmail !== undefined) {
    const attrEmail = normalizeOptionalAttr(body.attrEmail)
    if (!attrEmail.ok) return attrEmail
    patch.attrEmail = attrEmail.value
  }
  if (body.attrDisplayName !== undefined) {
    const attrDisplayName = normalizeOptionalAttr(body.attrDisplayName)
    if (!attrDisplayName.ok) return attrDisplayName
    patch.attrDisplayName = attrDisplayName.value
  }
  if (body.caPem !== undefined) {
    const caPem = normalizeCaPem(body.caPem)
    if (!caPem.ok) return caPem
    patch.caPem = caPem.value
  }

  if (body.autoProvision !== undefined) {
    if (typeof body.autoProvision !== 'boolean') return { ok: false, error: 'invalid_request' }
    patch.autoProvision = body.autoProvision
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') return { ok: false, error: 'invalid_request' }
    patch.enabled = body.enabled
  }
  if (body.defaultRoleId !== undefined) {
    const role = readDefaultRoleId(db, body.defaultRoleId)
    if (!role.ok) return { ok: false, error: 'invalid_role' }
    patch.defaultRoleId = role.roleId
  }
  if (Object.keys(patch).length === 0) return { ok: false, error: 'invalid_request' }

  const nextAutoProvision = patch.autoProvision ?? current.autoProvision
  const nextDefaultRoleId =
    patch.defaultRoleId === undefined ? current.defaultRoleId : patch.defaultRoleId
  if (nextAutoProvision && nextDefaultRoleId === null) {
    return { ok: false, error: 'invalid_role' }
  }
  return { ok: true, value: patch }
}

/** 审计与响应复用同一份无 secret 快照。 */
function snapshot(provider: IdentityProviderSummary): Record<string, unknown> {
  const common = {
    id: provider.id,
    slug: provider.slug,
    name: provider.name,
    type: provider.type,
    autoProvision: provider.autoProvision,
    defaultRoleId: provider.defaultRoleId,
    enabled: provider.enabled,
  }
  if (provider.type === 'oidc') {
    return {
      ...common,
      issuer: provider.issuer,
      clientId: provider.clientId,
      tokenAuthMethod: provider.tokenAuthMethod,
      scopes: provider.scopes,
    }
  }
  return {
    ...common,
    urlHost: urlHostOf(provider.url),
    baseDn: provider.baseDn,
    bindDn: provider.bindDn,
    userFilter: provider.userFilter,
    attrUsername: provider.attrUsername,
    attrEmail: provider.attrEmail,
    attrDisplayName: provider.attrDisplayName,
    caConfigured: provider.caConfigured,
  }
}

/** 只暴露 LDAP URL 的 host:port，不把完整 URL/凭据写进审计。 */
function urlHostOf(raw: string): string {
  try {
    const url = new URL(raw)
    return url.host
  } catch {
    return 'invalid'
  }
}

export function registerAdminIdentityProviderRoutes(
  app: FastifyInstance,
  deps: AdminIdentityProviderRouteDeps,
): void {
  const { db, store, oidc, audit } = deps

  app.get('/api/admin/identity-providers', async () => ({ providers: store.list() }))

  app.post('/api/admin/identity-providers', async (request, reply) => {
    const body = request.body as Record<string, unknown> | undefined
    if (body === undefined || typeof body !== 'object' || Array.isArray(body)) {
      return sendInvalid(reply, 'invalid_request')
    }
    const type = body.type === undefined ? 'oidc' : body.type
    if (type !== 'oidc' && type !== 'ldap') return sendInvalid(reply, 'invalid_type')
    if (typeof body.slug !== 'string' || !SLUG_PATTERN.test(body.slug)) {
      return sendInvalid(reply, 'invalid_slug')
    }
    const name = normalizeName(body.name)
    if (name === null) return sendInvalid(reply, 'invalid_name')

    if (type === 'ldap') {
      if (hasAnyField(body, OIDC_ONLY_FIELDS)) return sendInvalid(reply, 'invalid_request')
      const ldap = readLdapCreateInput(body, deps.ldapAllowPlaintext)
      if (!ldap.ok) return sendInvalid(reply, ldap.error)
      const common = readCommonCreateOptions(db, body)
      if (!common.ok) return sendInvalid(reply, common.error)

      try {
        const created = store.createLdap({
          slug: body.slug,
          name,
          ...ldap.value,
          ...common.value,
          createdBy: request.user!.id,
          nowIso: deps.now().toISOString(),
        })
        if (created.type !== 'ldap') throw new Error('unexpected identity provider type')
        audit.record({
          kind: 'identity_provider.create',
          actorId: request.user!.id,
          target: created.slug,
          detail: {
            providerId: created.id,
            type: 'ldap',
            urlHost: urlHostOf(created.url),
            autoProvision: created.autoProvision,
            defaultRoleId: created.defaultRoleId,
          },
          after: snapshot(created),
        })
        return reply.code(201).send({ provider: created })
      } catch (error) {
        if (error instanceof IdentityProviderSlugTakenError) {
          return reply.code(409).send({ error: 'slug_taken' })
        }
        if (error instanceof SecretsKeyMissingError) return sendKeyMissing(reply)
        throw error
      }
    }

    if (hasAnyField(body, LDAP_ONLY_FIELDS)) return sendInvalid(reply, 'invalid_request')
    const issuer = readIssuer(body.issuer, oidc.allowHttp)
    if (issuer === null) return sendInvalid(reply, 'invalid_issuer')
    const clientId = normalizeClientId(body.clientId)
    if (clientId === null) return sendInvalid(reply, 'invalid_client_id')
    const clientSecret = normalizeClientSecret(body.clientSecret)
    if (clientSecret === null) return sendInvalid(reply, 'invalid_client_secret')

    let tokenAuthMethod: OidcTokenAuthMethod = 'client_secret_post'
    if (body.tokenAuthMethod !== undefined) {
      if (!isOidcTokenAuthMethod(body.tokenAuthMethod)) {
        return sendInvalid(reply, 'invalid_token_auth_method')
      }
      tokenAuthMethod = body.tokenAuthMethod
    }

    let scopes: string[] | undefined
    if (body.scopes !== undefined) {
      const normalized = normalizeScopesInput(body.scopes)
      if (normalized === null) return sendInvalid(reply, 'invalid_scopes')
      scopes = normalized
    }

    const common = readCommonCreateOptions(db, body)
    if (!common.ok) return sendInvalid(reply, common.error)

    try {
      const created = store.create({
        slug: body.slug,
        name,
        issuer,
        clientId,
        clientSecret,
        tokenAuthMethod,
        scopes,
        autoProvision: common.value.autoProvision,
        defaultRoleId: common.value.defaultRoleId,
        enabled: common.value.enabled,
        createdBy: request.user!.id,
        nowIso: deps.now().toISOString(),
      })
      if (created.type !== 'oidc') throw new Error('unexpected identity provider type')
      audit.record({
        kind: 'identity_provider.create',
        actorId: request.user!.id,
        target: created.slug,
        detail: {
          providerId: created.id,
          type: 'oidc',
          issuerHost: endpointHost(created.issuer),
          autoProvision: created.autoProvision,
          defaultRoleId: created.defaultRoleId,
        },
        after: snapshot(created),
      })
      return reply.code(201).send({ provider: created })
    } catch (error) {
      if (error instanceof IdentityProviderSlugTakenError) {
        return reply.code(409).send({ error: 'slug_taken' })
      }
      if (error instanceof SecretsKeyMissingError) return sendKeyMissing(reply)
      throw error
    }
  })

  app.patch('/api/admin/identity-providers/:providerId', async (request, reply) => {
    const id = readId((request.params as { providerId?: string }).providerId)
    if (id === null) return reply.code(404).send({ error: 'not_found' })
    const current = store.get(id)
    if (current === undefined) return reply.code(404).send({ error: 'not_found' })

    const body = request.body as Record<string, unknown> | undefined
    if (body === undefined || typeof body !== 'object' || Array.isArray(body)) {
      return sendInvalid(reply, 'invalid_request')
    }
    // type 创建后不可变：任何修改类型的尝试都拒绝。
    if (body.type !== undefined) return sendInvalid(reply, 'invalid_request')

    if (current.type === 'ldap') {
      const built = readLdapPatch(db, current, body, deps.ldapAllowPlaintext)
      if (!built.ok) return sendInvalid(reply, built.error)
      let updated: IdentityProviderSummary | undefined
      try {
        updated = store.update(id, built.value, deps.now().toISOString())
      } catch (error) {
        if (error instanceof LdapBindSecretRequiredError) {
          return sendInvalid(reply, 'invalid_ldap_bind_secret')
        }
        if (error instanceof SecretsKeyMissingError) return sendKeyMissing(reply)
        throw error
      }
      if (updated === undefined) return reply.code(404).send({ error: 'not_found' })
      if (updated.type !== 'ldap') throw new Error('unexpected identity provider type')

      audit.record({
        kind: 'identity_provider.update',
        actorId: request.user!.id,
        target: updated.slug,
        detail: {
          providerId: id,
          changed: Object.keys(built.value),
          enabled: updated.enabled,
          urlHost: urlHostOf(updated.url),
        },
        before: snapshot(current),
        after: snapshot(updated),
      })
      if (built.value.enabled !== undefined && built.value.enabled !== current.enabled) {
        audit.record({
          kind: built.value.enabled ? 'identity_provider.enable' : 'identity_provider.disable',
          actorId: request.user!.id,
          target: updated.slug,
          detail: { providerId: id },
        })
      }
      return { provider: updated }
    }

    if (hasAnyField(body, LDAP_ONLY_FIELDS)) return sendInvalid(reply, 'invalid_request')

    const patch: IdentityProviderPatch = {}
    if (body.name !== undefined) {
      const name = normalizeName(body.name)
      if (name === null) return sendInvalid(reply, 'invalid_name')
      patch.name = name
    }
    let issuerChanged = false
    if (body.issuer !== undefined) {
      const issuer = readIssuer(body.issuer, oidc.allowHttp)
      if (issuer === null) return sendInvalid(reply, 'invalid_issuer')
      patch.issuer = issuer
      issuerChanged = issuer !== current.issuer
    }
    let clientIdChanged = false
    if (body.clientId !== undefined) {
      const clientId = normalizeClientId(body.clientId)
      if (clientId === null) return sendInvalid(reply, 'invalid_client_id')
      patch.clientId = clientId
      clientIdChanged = clientId !== current.clientId
    }
    if (body.tokenAuthMethod !== undefined) {
      if (!isOidcTokenAuthMethod(body.tokenAuthMethod)) {
        return sendInvalid(reply, 'invalid_token_auth_method')
      }
      patch.tokenAuthMethod = body.tokenAuthMethod
    }
    if (body.scopes !== undefined) {
      const scopes = normalizeScopesInput(body.scopes)
      if (scopes === null) return sendInvalid(reply, 'invalid_scopes')
      patch.scopes = scopes
    }
    if (body.autoProvision !== undefined) {
      if (typeof body.autoProvision !== 'boolean') return sendInvalid(reply, 'invalid_request')
      patch.autoProvision = body.autoProvision
    }
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') return sendInvalid(reply, 'invalid_request')
      patch.enabled = body.enabled
    }
    if (body.defaultRoleId !== undefined) {
      const role = readDefaultRoleId(db, body.defaultRoleId)
      if (!role.ok) return sendInvalid(reply, 'invalid_role')
      patch.defaultRoleId = role.roleId
    }
    if (Object.keys(patch).length === 0) return sendInvalid(reply, 'invalid_request')

    const nextAutoProvision = patch.autoProvision ?? current.autoProvision
    const nextDefaultRoleId =
      patch.defaultRoleId === undefined ? current.defaultRoleId : patch.defaultRoleId
    if (nextAutoProvision && nextDefaultRoleId === null) {
      return sendInvalid(reply, 'invalid_role')
    }

    const updated = store.update(id, patch, deps.now().toISOString())
    if (updated === undefined) return reply.code(404).send({ error: 'not_found' })
    if (updated.type !== 'oidc') throw new Error('unexpected identity provider type')

    // issuer/clientId 变更后 metadata 可能已不同：清掉新旧 issuer 的 discovery 缓存。
    if (issuerChanged) {
      oidc.invalidateDiscovery(current.issuer)
      oidc.invalidateDiscovery(updated.issuer)
    }
    if (clientIdChanged) oidc.invalidateDiscovery(updated.issuer)

    audit.record({
      kind: 'identity_provider.update',
      actorId: request.user!.id,
      target: updated.slug,
      detail: {
        providerId: id,
        changed: Object.keys(patch),
        enabled: updated.enabled,
        issuerHost: endpointHost(updated.issuer),
      },
      before: snapshot(current),
      after: snapshot(updated),
    })
    if (patch.enabled !== undefined && patch.enabled !== current.enabled) {
      audit.record({
        kind: patch.enabled ? 'identity_provider.enable' : 'identity_provider.disable',
        actorId: request.user!.id,
        target: updated.slug,
        detail: { providerId: id },
      })
    }
    return { provider: updated }
  })

  app.post('/api/admin/identity-providers/:providerId/rotate-secret', async (request, reply) => {
    const id = readId((request.params as { providerId?: string }).providerId)
    if (id === null) return reply.code(404).send({ error: 'not_found' })
    const body = request.body as { clientSecret?: unknown } | undefined
    const clientSecret = normalizeClientSecret(body?.clientSecret)
    if (clientSecret === null) return sendInvalid(reply, 'invalid_client_secret')

    try {
      const rotated = store.rotateSecret(id, clientSecret, deps.now().toISOString())
      if (rotated === undefined) return reply.code(404).send({ error: 'not_found' })
      audit.record({
        kind: 'identity_provider.secret.rotate',
        actorId: request.user!.id,
        target: rotated.slug,
        detail: { providerId: id },
      })
      return { provider: rotated }
    } catch (error) {
      if (error instanceof SecretsKeyMissingError) return sendKeyMissing(reply)
      throw error
    }
  })

  app.post(
    '/api/admin/identity-providers/:providerId/rotate-bind-secret',
    async (request, reply) => {
      const id = readId((request.params as { providerId?: string }).providerId)
      if (id === null) return reply.code(404).send({ error: 'not_found' })
      const provider = store.get(id)
      if (provider === undefined || provider.type !== 'ldap') {
        return reply.code(404).send({ error: 'not_found' })
      }
      // 匿名目录没有服务账号密码可轮换。
      if (provider.bindDn === null) return sendInvalid(reply, 'invalid_request')

      const body = request.body as { bindSecret?: unknown } | undefined
      const bindSecret = normalizeBindSecret(body?.bindSecret)
      if (bindSecret === null) return sendInvalid(reply, 'invalid_ldap_bind_secret')

      try {
        const rotated = store.rotateLdapBindSecret(id, bindSecret, deps.now().toISOString())
        if (rotated === undefined) return reply.code(404).send({ error: 'not_found' })
        audit.record({
          kind: 'identity_provider.bind_secret.rotate',
          actorId: request.user!.id,
          target: rotated.slug,
          detail: { providerId: id },
        })
        return { provider: rotated }
      } catch (error) {
        if (error instanceof SecretsKeyMissingError) return sendKeyMissing(reply)
        throw error
      }
    },
  )

  app.post('/api/admin/identity-providers/:providerId/test', async (request, reply) => {
    const id = readId((request.params as { providerId?: string }).providerId)
    if (id === null) return reply.code(404).send({ error: 'not_found' })
    const provider = store.get(id)
    if (provider === undefined) return reply.code(404).send({ error: 'not_found' })

    let result: Record<string, unknown>
    if (provider.type === 'ldap') {
      try {
        const config = store.ldapConfig(id)
        if (config === undefined) {
          // 行被 CHECK 保证完整；这里只防御手工改库造成的残缺配置。
          result = { ok: false, error: 'ldap_unavailable' }
        } else {
          const tested = await deps.testLdapConnection(config)
          result = { ok: true, urlHost: tested.urlHost, baseDn: tested.baseDn, tls: tested.tls }
        }
      } catch (error) {
        // 有绑定 DN 但缺主密钥：配置层问题，给 503 而不是把「测不通」混进 200。
        if (error instanceof SecretsKeyMissingError) return sendKeyMissing(reply)
        result = {
          ok: false,
          error: error instanceof LdapError ? error.code : 'ldap_unavailable',
        }
      }
    } else {
      try {
        const metadata = await oidc.discover(provider.issuer)
        result = {
          ok: true,
          issuer: metadata.issuer,
          authorizationEndpointHost: endpointHost(metadata.authorization_endpoint),
          tokenEndpointHost: endpointHost(metadata.token_endpoint),
          jwksHost: endpointHost(metadata.jwks_uri),
        }
      } catch (error) {
        result = {
          ok: false,
          error: error instanceof OidcError ? error.code : 'oidc_network',
        }
      }
    }

    audit.record({
      kind: 'identity_provider.test',
      actorId: request.user!.id,
      target: provider.slug,
      detail: {
        providerId: id,
        ok: result.ok,
        ...(result.error === undefined ? {} : { error: result.error }),
      },
    })
    return result
  })

  app.delete('/api/admin/identity-providers/:providerId', async (request, reply) => {
    const id = readId((request.params as { providerId?: string }).providerId)
    if (id === null) return reply.code(404).send({ error: 'not_found' })
    const provider = store.get(id)
    if (provider === undefined) return reply.code(404).send({ error: 'not_found' })

    const outcome = store.delete(id)
    if (outcome === 'not_found') return reply.code(404).send({ error: 'not_found' })
    if (outcome === 'in_use') {
      return reply.code(409).send({ error: 'identity_provider_in_use' })
    }
    audit.record({
      kind: 'identity_provider.delete',
      actorId: request.user!.id,
      target: provider.slug,
      detail: {
        providerId: id,
        ...(provider.type === 'oidc' ? { issuerHost: endpointHost(provider.issuer) } : {}),
      },
      before: snapshot(provider),
    })
    return reply.code(204).send()
  })
}
