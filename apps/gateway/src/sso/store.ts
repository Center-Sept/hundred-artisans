import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { Database } from 'better-sqlite3'
import type {
  IdentityProviderSummary,
  OidcTokenAuthMethod,
  UserIdentitySummary,
} from '@hundred-artisans/shared'
import { SecretsKeyMissingError } from '../secrets/store.js'

/**
 * 身份源、外部身份绑定与一次性登录 state 的持久化。
 *
 * OIDC client secret 与 LDAP 绑定密码都使用「域分离派生密钥 + AES-256-GCM」：
 * 同一主密钥、不同领域标签（见 DOMAIN_LABEL_*），AAD 分别绑定
 * `oidc-provider:<id>` / `ldap-provider:<id>`，密文被挪到别的身份源或另一类
 * 身份源下解密必然失败。主密钥缺失时所有读写对应 secret 的操作抛
 * SecretsKeyMissingError（503），列表等元数据读取不受影响，本地登录完全无关。
 * LDAP 匿名绑定不需要主密钥；只有配置了 bindDn 的身份源才依赖它。
 */

const OIDC_DOMAIN_LABEL = 'hundred-artisans-oidc-v1'
const LDAP_DOMAIN_LABEL = 'hundred-artisans-ldap-v1'
const NONCE_BYTES = 12
const OIDC_AAD_PREFIX = 'oidc-provider:'
const LDAP_AAD_PREFIX = 'ldap-provider:'

export class IdentityProviderSlugTakenError extends Error {
  override name = 'IdentityProviderSlugTakenError'
}

/** 修改 bindDn 但没给新绑定密码：路由层会提前拒绝，这里兜底。 */
export class LdapBindSecretRequiredError extends Error {
  override name = 'LdapBindSecretRequiredError'
}

interface ProviderRow {
  id: number
  slug: string
  name: string
  type: string
  issuer: string | null
  client_id: string | null
  client_secret_nonce: Buffer | null
  client_secret_ciphertext: Buffer | null
  client_secret_tag: Buffer | null
  token_auth_method: string
  scopes: string
  ldap_url: string | null
  ldap_base_dn: string | null
  ldap_bind_dn: string | null
  ldap_bind_secret_nonce: Buffer | null
  ldap_bind_secret_ciphertext: Buffer | null
  ldap_bind_secret_tag: Buffer | null
  ldap_user_filter: string | null
  ldap_attr_username: string | null
  ldap_attr_email: string | null
  ldap_attr_display_name: string | null
  ldap_ca_pem: string | null
  auto_provision: number
  default_role_id: number | null
  default_role_name: string | null
  enabled: number
  created_by: number | null
  created_at: string
  updated_at: string
}

interface SecretRow {
  nonce: Buffer
  ciphertext: Buffer
  tag: Buffer
}

interface IdentityRow {
  id: number
  user_id: number
  provider_id: number
  subject: string
  email: string | null
  display_name: string | null
  created_at: string
  last_login_at: string | null
}

interface LoginStateRow {
  state: string
  provider_id: number
  code_verifier: string
  nonce: string
  redirect_path: string | null
  created_at: string
  expires_at: string
  consumed_at: string | null
}

function parseScopes(raw: string): string[] {
  return raw.split(/\s+/).filter((scope) => scope !== '')
}

/** `openid` 是 OIDC 的必需 scope；其余去重保序。 */
export function normalizeScopes(input: readonly string[] | undefined): string[] {
  const values = (input ?? ['openid', 'profile', 'email'])
    .map((scope) => scope.trim())
    .filter((scope) => scope !== '')
  const unique = [...new Set(values)]
  if (!unique.includes('openid')) unique.unshift('openid')
  return unique
}

/**
 * 按类型生成摘要。损坏或缺字段的行返回 null（调用方跳过并告警），
 * 绝不把类型不匹配的行回退成 OIDC 返回给登录/管理接口。
 */
function toSummary(row: ProviderRow): IdentityProviderSummary | null {
  const base = {
    id: row.id,
    slug: row.slug,
    name: row.name,
    autoProvision: row.auto_provision === 1,
    defaultRoleId: row.default_role_id,
    defaultRoleName: row.default_role_name,
    enabled: row.enabled === 1,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
  if (row.type === 'oidc') {
    if (row.issuer === null || row.client_id === null) return null
    return {
      ...base,
      type: 'oidc',
      issuer: row.issuer,
      clientId: row.client_id,
      tokenAuthMethod: row.token_auth_method as OidcTokenAuthMethod,
      scopes: parseScopes(row.scopes),
    }
  }
  if (row.type === 'ldap') {
    if (
      row.ldap_url === null ||
      row.ldap_base_dn === null ||
      row.ldap_user_filter === null ||
      row.ldap_attr_username === null
    ) {
      return null
    }
    return {
      ...base,
      type: 'ldap',
      url: row.ldap_url,
      baseDn: row.ldap_base_dn,
      bindDn: row.ldap_bind_dn,
      userFilter: row.ldap_user_filter,
      attrUsername: row.ldap_attr_username,
      attrEmail: row.ldap_attr_email,
      attrDisplayName: row.ldap_attr_display_name,
      caConfigured: row.ldap_ca_pem !== null,
    }
  }
  return null
}

function toIdentity(row: IdentityRow): UserIdentitySummary {
  return {
    id: row.id,
    userId: row.user_id,
    providerId: row.provider_id,
    subject: row.subject,
    email: row.email,
    displayName: row.display_name,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  }
}

function isUniqueViolation(error: unknown): boolean {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('code' in error) ||
    typeof (error as { code?: unknown }).code !== 'string'
  ) {
    return false
  }
  // 只认唯一约束：CHECK/NOT NULL 等其它约束失败不能被误报成 slug 冲突。
  return (
    (error as { code: string }).code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    (error as { code: string }).code === 'SQLITE_CONSTRAINT_PRIMARYKEY'
  )
}

const PROVIDER_SELECT = `
  select p.*, r.name as default_role_name
  from identity_providers p
  left join roles r on r.id = p.default_role_id
`

export interface IdentityProviderInput {
  slug: string
  name: string
  issuer: string
  clientId: string
  /** 只在创建/轮换时进入，明文永不落库、永不回显。 */
  clientSecret: string
  tokenAuthMethod?: OidcTokenAuthMethod
  scopes?: readonly string[]
  autoProvision?: boolean
  defaultRoleId?: number | null
  enabled?: boolean
  createdBy: number | null
  nowIso: string
}

export interface LdapProviderInput {
  slug: string
  name: string
  url: string
  baseDn: string
  /** null = 匿名绑定；此时 bindSecret 必须为 null。 */
  bindDn: string | null
  bindSecret: string | null
  userFilter: string
  attrUsername: string
  attrEmail: string | null
  attrDisplayName: string | null
  caPem: string | null
  autoProvision?: boolean
  defaultRoleId?: number | null
  enabled?: boolean
  createdBy: number | null
  nowIso: string
}

export interface IdentityProviderPatch {
  name?: string
  issuer?: string
  clientId?: string
  tokenAuthMethod?: OidcTokenAuthMethod
  scopes?: readonly string[]
  autoProvision?: boolean
  /** null 表示清空默认角色（自动建号将不可用）。 */
  defaultRoleId?: number | null
  enabled?: boolean
  // LDAP 专属字段；OIDC 行上出现即视为类型不匹配。
  url?: string
  baseDn?: string
  bindDn?: string | null
  /** 只写不回显；改 bindDn 时必须同时提供。 */
  bindSecret?: string
  userFilter?: string
  attrUsername?: string
  attrEmail?: string | null
  attrDisplayName?: string | null
  /** null 表示清空 CA。 */
  caPem?: string | null
}

/** LDAP 登录/测试所需的连接配置；bindSecret 只在内存中短暂存在。 */
export interface LdapConnectionConfig {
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

export interface UserIdentityInput {
  userId: number
  providerId: number
  subject: string
  email: string | null
  displayName: string | null
  nowIso: string
}

export interface LoginStateInput {
  state: string
  providerId: number
  codeVerifier: string
  nonce: string
  redirectPath: string | null
  nowIso: string
  expiresAt: string
}

export interface LoginState {
  state: string
  providerId: number
  codeVerifier: string
  nonce: string
  redirectPath: string | null
  createdAt: string
  expiresAt: string
}

/** 登录 state 的 TTL：足够用户完成一次 IdP 登录，又限制重放窗口。 */
export const SSO_LOGIN_STATE_TTL_MS = 10 * 60 * 1000

/** OIDC 专属字段；用于判断 patch 是否串类型。 */
const OIDC_PATCH_FIELDS = [
  'issuer',
  'clientId',
  'tokenAuthMethod',
  'scopes',
] as const
const LDAP_PATCH_FIELDS = [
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

export class IdentityProviderStore {
  readonly #db: Database
  readonly #oidcKey: Buffer | null
  readonly #ldapKey: Buffer | null
  readonly #now: () => Date

  constructor(db: Database, masterKey: Buffer | null, now: () => Date = () => new Date()) {
    this.#db = db
    this.#now = now
    // 与 MFA 同法：同一主密钥、不同领域标签，OIDC 与 LDAP 密文互不可解。
    this.#oidcKey =
      masterKey === null
        ? null
        : createHash('sha256').update(masterKey).update(OIDC_DOMAIN_LABEL).digest()
    this.#ldapKey =
      masterKey === null
        ? null
        : createHash('sha256').update(masterKey).update(LDAP_DOMAIN_LABEL).digest()
  }

  /** OIDC client secret 是否可用（既有 SSO 行为依赖它）。 */
  get available(): boolean {
    return this.#oidcKey !== null
  }

  /** LDAP 绑定密码是否可用；匿名目录不依赖。 */
  get ldapAvailable(): boolean {
    return this.#ldapKey !== null
  }

  /** 某个身份源在当前密钥状态下能否真正发起登录。 */
  canUse(provider: IdentityProviderSummary): boolean {
    return provider.type === 'oidc'
      ? this.#oidcKey !== null
      : provider.bindDn === null || this.#ldapKey !== null
  }

  #requireOidcKey(): Buffer {
    if (this.#oidcKey === null) throw new SecretsKeyMissingError()
    return this.#oidcKey
  }

  #requireLdapKey(): Buffer {
    if (this.#ldapKey === null) throw new SecretsKeyMissingError()
    return this.#ldapKey
  }

  #seal(key: Buffer, aad: string, secret: string): SecretRow {
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(Buffer.from(aad))
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
    return { nonce, ciphertext, tag: cipher.getAuthTag() }
  }

  #open(key: Buffer, aad: string, row: SecretRow): string {
    const decipher = createDecipheriv('aes-256-gcm', key, row.nonce)
    decipher.setAAD(Buffer.from(aad))
    decipher.setAuthTag(row.tag)
    return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString('utf8')
  }

  #sealOidc(providerId: number, secret: string): SecretRow {
    return this.#seal(this.#requireOidcKey(), `${OIDC_AAD_PREFIX}${providerId}`, secret)
  }

  #openOidc(providerId: number, row: SecretRow): string {
    return this.#open(this.#requireOidcKey(), `${OIDC_AAD_PREFIX}${providerId}`, row)
  }

  #sealLdap(providerId: number, secret: string): SecretRow {
    return this.#seal(this.#requireLdapKey(), `${LDAP_AAD_PREFIX}${providerId}`, secret)
  }

  #openLdap(providerId: number, row: SecretRow): string {
    return this.#open(this.#requireLdapKey(), `${LDAP_AAD_PREFIX}${providerId}`, row)
  }

  #summaries(rows: ProviderRow[]): IdentityProviderSummary[] {
    const result: IdentityProviderSummary[] = []
    for (const row of rows) {
      const summary = toSummary(row)
      if (summary === null) {
        // 数据损坏或类型不匹配时宁可少返回一条，也不把它当成 OIDC 使用。
        console.warn('[sso] skipping malformed identity provider row id=%s type=%s', row.id, row.type)
        continue
      }
      result.push(summary)
    }
    return result
  }

  list(): IdentityProviderSummary[] {
    const rows = this.#db
      .prepare(`${PROVIDER_SELECT} order by p.id`)
      .all() as ProviderRow[]
    return this.#summaries(rows)
  }

  listEnabled(): IdentityProviderSummary[] {
    const rows = this.#db
      .prepare(`${PROVIDER_SELECT} where p.enabled = 1 order by p.id`)
      .all() as ProviderRow[]
    return this.#summaries(rows)
  }

  get(id: number): IdentityProviderSummary | undefined {
    const row = this.#db
      .prepare(`${PROVIDER_SELECT} where p.id = ?`)
      .get(id) as ProviderRow | undefined
    return row === undefined ? undefined : (toSummary(row) ?? undefined)
  }

  getBySlug(slug: string): IdentityProviderSummary | undefined {
    const row = this.#db
      .prepare(`${PROVIDER_SELECT} where p.slug = ?`)
      .get(slug) as ProviderRow | undefined
    return row === undefined ? undefined : (toSummary(row) ?? undefined)
  }

  /** 解密 OIDC client secret；仅登录换码与连通性测试使用，绝不返回给 HTTP 响应。 */
  secret(id: number): string | undefined {
    const row = this.#db
      .prepare(`
        select type,
               client_secret_nonce as nonce,
               client_secret_ciphertext as ciphertext,
               client_secret_tag as tag
        from identity_providers where id = ?
      `)
      .get(id) as
      | {
          type: string
          nonce: Buffer | null
          ciphertext: Buffer | null
          tag: Buffer | null
        }
      | undefined
    if (row === undefined || row.type !== 'oidc') return undefined
    if (row.nonce === null || row.ciphertext === null || row.tag === null) return undefined
    return this.#openOidc(id, { nonce: row.nonce, ciphertext: row.ciphertext, tag: row.tag })
  }

  /**
   * 与 WebhookStore.create 同法：事务内先插占位密文取自增 id，
   * 再以 id 为 AAD 加密 secret 回写；失败不会留下半个身份源。
   */
  create(input: IdentityProviderInput): IdentityProviderSummary {
    this.#requireOidcKey()
    const insert = this.#db.prepare(`
      insert into identity_providers
        (slug, name, type, issuer, client_id, client_secret_nonce,
         client_secret_ciphertext, client_secret_tag, token_auth_method, scopes,
         auto_provision, default_role_id, enabled, created_by, created_at, updated_at)
      values
        (@slug, @name, 'oidc', @issuer, @clientId, @empty, @empty, @empty,
         @tokenAuthMethod, @scopes, @autoProvision, @defaultRoleId, @enabled,
         @createdBy, @nowIso, @nowIso)
    `)
    const updateSecret = this.#db.prepare(`
      update identity_providers
      set client_secret_nonce = @nonce,
          client_secret_ciphertext = @ciphertext,
          client_secret_tag = @tag
      where id = @id
    `)
    let id: number
    try {
      const tx = this.#db.transaction((): number => {
        const info = insert.run({
          slug: input.slug,
          name: input.name,
          issuer: input.issuer,
          clientId: input.clientId,
          tokenAuthMethod: input.tokenAuthMethod ?? 'client_secret_post',
          scopes: normalizeScopes(input.scopes).join(' '),
          autoProvision: input.autoProvision === true ? 1 : 0,
          defaultRoleId: input.defaultRoleId ?? null,
          enabled: input.enabled === false ? 0 : 1,
          createdBy: input.createdBy,
          nowIso: input.nowIso,
          empty: Buffer.alloc(0),
        })
        const createdId = Number(info.lastInsertRowid)
        const sealed = this.#sealOidc(createdId, input.clientSecret)
        updateSecret.run({
          id: createdId,
          nonce: sealed.nonce,
          ciphertext: sealed.ciphertext,
          tag: sealed.tag,
        })
        return createdId
      })
      id = tx()
    } catch (error) {
      if (isUniqueViolation(error)) throw new IdentityProviderSlugTakenError()
      throw error
    }
    return this.get(id)!
  }

  /**
   * 创建 LDAP 身份源。匿名绑定（bindDn=null）不需要主密钥；
   * 配置了服务账号时与 OIDC 一样先占位、再以 id 为 AAD 加密回写。
   */
  createLdap(input: LdapProviderInput): IdentityProviderSummary {
    const bindDn = input.bindDn === '' ? null : input.bindDn
    const bindSecret = input.bindSecret === '' ? null : input.bindSecret
    if (bindDn === null && bindSecret !== null) {
      throw new Error('LDAP bind secret without bind DN')
    }
    if (bindDn !== null && bindSecret === null) throw new LdapBindSecretRequiredError()
    if (bindDn !== null) this.#requireLdapKey()

    const insert = this.#db.prepare(`
      insert into identity_providers
        (slug, name, type, ldap_url, ldap_base_dn, ldap_bind_dn,
         ldap_bind_secret_nonce, ldap_bind_secret_ciphertext, ldap_bind_secret_tag,
         ldap_user_filter, ldap_attr_username, ldap_attr_email, ldap_attr_display_name,
         ldap_ca_pem, auto_provision, default_role_id, enabled, created_by, created_at, updated_at)
      values
        (@slug, @name, 'ldap', @url, @baseDn, @bindDn,
         @secretPlaceholder, @secretPlaceholder, @secretPlaceholder,
         @userFilter, @attrUsername, @attrEmail, @attrDisplayName, @caPem,
         @autoProvision, @defaultRoleId, @enabled, @createdBy, @nowIso, @nowIso)
    `)
    const updateSecret = this.#db.prepare(`
      update identity_providers
      set ldap_bind_secret_nonce = @nonce,
          ldap_bind_secret_ciphertext = @ciphertext,
          ldap_bind_secret_tag = @tag
      where id = @id
    `)
    let id: number
    try {
      const tx = this.#db.transaction((): number => {
        const info = insert.run({
          slug: input.slug,
          name: input.name,
          url: input.url,
          baseDn: input.baseDn,
          bindDn,
          userFilter: input.userFilter,
          attrUsername: input.attrUsername,
          attrEmail: input.attrEmail,
          attrDisplayName: input.attrDisplayName,
          caPem: input.caPem,
          autoProvision: input.autoProvision === true ? 1 : 0,
          defaultRoleId: input.defaultRoleId ?? null,
          enabled: input.enabled === false ? 0 : 1,
          createdBy: input.createdBy,
          nowIso: input.nowIso,
          // 匿名绑定必须写 NULL：表 CHECK 要求「bindDn 为空 ⇔ 三段密文全空」。
          secretPlaceholder: bindDn === null ? null : Buffer.alloc(0),
        })
        const createdId = Number(info.lastInsertRowid)
        if (bindDn !== null) {
          const sealed = this.#sealLdap(createdId, bindSecret!)
          updateSecret.run({
            id: createdId,
            nonce: sealed.nonce,
            ciphertext: sealed.ciphertext,
            tag: sealed.tag,
          })
        }
        return createdId
      })
      id = tx()
    } catch (error) {
      if (isUniqueViolation(error)) throw new IdentityProviderSlugTakenError()
      throw error
    }
    return this.get(id)!
  }

  #raw(id: number): ProviderRow | undefined {
    return this.#db
      .prepare(`${PROVIDER_SELECT} where p.id = ?`)
      .get(id) as ProviderRow | undefined
  }

  update(
    id: number,
    patch: IdentityProviderPatch,
    nowIso: string,
  ): IdentityProviderSummary | undefined {
    const current = this.#raw(id)
    if (current === undefined) return undefined

    const commonAutoProvision =
      patch.autoProvision === undefined ? current.auto_provision : patch.autoProvision ? 1 : 0
    const commonDefaultRoleId =
      patch.defaultRoleId === undefined ? current.default_role_id : patch.defaultRoleId
    const commonEnabled = patch.enabled === undefined ? current.enabled : patch.enabled ? 1 : 0
    const name = patch.name ?? current.name

    if (current.type === 'oidc') {
      if (LDAP_PATCH_FIELDS.some((field) => patch[field] !== undefined)) {
        throw new Error('LDAP fields on OIDC identity provider')
      }
      this.#db
        .prepare(`
          update identity_providers
          set name = ?, issuer = ?, client_id = ?, token_auth_method = ?, scopes = ?,
              auto_provision = ?, default_role_id = ?, enabled = ?, updated_at = ?
          where id = ?
        `)
        .run(
          name,
          patch.issuer ?? current.issuer,
          patch.clientId ?? current.client_id,
          patch.tokenAuthMethod ?? current.token_auth_method,
          patch.scopes === undefined ? current.scopes : normalizeScopes(patch.scopes).join(' '),
          commonAutoProvision,
          commonDefaultRoleId,
          commonEnabled,
          nowIso,
          id,
        )
      return this.get(id)
    }

    if (current.type === 'ldap') {
      if (OIDC_PATCH_FIELDS.some((field) => patch[field] !== undefined)) {
        throw new Error('OIDC fields on LDAP identity provider')
      }
      const url = patch.url ?? current.ldap_url
      const baseDn = patch.baseDn ?? current.ldap_base_dn
      const userFilter = patch.userFilter ?? current.ldap_user_filter
      const attrUsername = patch.attrUsername ?? current.ldap_attr_username
      const attrEmail =
        patch.attrEmail === undefined ? current.ldap_attr_email : patch.attrEmail
      const attrDisplayName =
        patch.attrDisplayName === undefined
          ? current.ldap_attr_display_name
          : patch.attrDisplayName
      const caPem = patch.caPem === undefined ? current.ldap_ca_pem : patch.caPem
      const bindDn =
        patch.bindDn === undefined
          ? current.ldap_bind_dn
          : patch.bindDn === '' || patch.bindDn === null
            ? null
            : patch.bindDn

      const bindDnChanged = bindDn !== current.ldap_bind_dn
      if (bindDn !== null && bindDnChanged && patch.bindSecret === undefined) {
        throw new LdapBindSecretRequiredError()
      }
      const newSecret =
        bindDn !== null && patch.bindSecret !== undefined && patch.bindSecret !== ''
          ? patch.bindSecret
          : null

      const update = this.#db.prepare(`
        update identity_providers
        set name = ?, ldap_url = ?, ldap_base_dn = ?, ldap_bind_dn = ?,
            ldap_user_filter = ?, ldap_attr_username = ?, ldap_attr_email = ?,
            ldap_attr_display_name = ?, ldap_ca_pem = ?,
            auto_provision = ?, default_role_id = ?, enabled = ?, updated_at = ?
        where id = ?
      `)
      const updateWithSecret = this.#db.prepare(`
        update identity_providers
        set name = ?, ldap_url = ?, ldap_base_dn = ?, ldap_bind_dn = ?,
            ldap_bind_secret_nonce = ?, ldap_bind_secret_ciphertext = ?, ldap_bind_secret_tag = ?,
            ldap_user_filter = ?, ldap_attr_username = ?, ldap_attr_email = ?,
            ldap_attr_display_name = ?, ldap_ca_pem = ?,
            auto_provision = ?, default_role_id = ?, enabled = ?, updated_at = ?
        where id = ?
      `)
      const clearSecret = this.#db.prepare(`
        update identity_providers
        set name = ?, ldap_url = ?, ldap_base_dn = ?, ldap_bind_dn = null,
            ldap_bind_secret_nonce = null, ldap_bind_secret_ciphertext = null,
            ldap_bind_secret_tag = null,
            ldap_user_filter = ?, ldap_attr_username = ?, ldap_attr_email = ?,
            ldap_attr_display_name = ?, ldap_ca_pem = ?,
            auto_provision = ?, default_role_id = ?, enabled = ?, updated_at = ?
        where id = ?
      `)

      this.#db.transaction(() => {
        if (bindDn === null) {
          clearSecret.run(
            name,
            url,
            baseDn,
            userFilter,
            attrUsername,
            attrEmail,
            attrDisplayName,
            caPem,
            commonAutoProvision,
            commonDefaultRoleId,
            commonEnabled,
            nowIso,
            id,
          )
          return
        }
        if (newSecret !== null) {
          const sealed = this.#sealLdap(id, newSecret)
          updateWithSecret.run(
            name,
            url,
            baseDn,
            bindDn,
            sealed.nonce,
            sealed.ciphertext,
            sealed.tag,
            userFilter,
            attrUsername,
            attrEmail,
            attrDisplayName,
            caPem,
            commonAutoProvision,
            commonDefaultRoleId,
            commonEnabled,
            nowIso,
            id,
          )
          return
        }
        update.run(
          name,
          url,
          baseDn,
          bindDn,
          userFilter,
          attrUsername,
          attrEmail,
          attrDisplayName,
          caPem,
          commonAutoProvision,
          commonDefaultRoleId,
          commonEnabled,
          nowIso,
          id,
        )
      })()
      return this.get(id)
    }

    return undefined
  }

  /** 轮换 OIDC client secret：重新 seal 同一 provider id，旧密文被覆盖。 */
  rotateSecret(id: number, clientSecret: string, nowIso: string): IdentityProviderSummary | undefined {
    const current = this.get(id)
    if (current === undefined || current.type !== 'oidc') return undefined
    const sealed = this.#sealOidc(id, clientSecret)
    this.#db
      .prepare(`
        update identity_providers
        set client_secret_nonce = ?, client_secret_ciphertext = ?, client_secret_tag = ?,
            updated_at = ?
        where id = ?
      `)
      .run(sealed.nonce, sealed.ciphertext, sealed.tag, nowIso, id)
    return this.get(id)
  }

  /** 轮换 LDAP 服务账号密码；匿名绑定（bindDn=null）返回 undefined。 */
  rotateLdapBindSecret(
    id: number,
    bindSecret: string,
    nowIso: string,
  ): IdentityProviderSummary | undefined {
    const current = this.#raw(id)
    if (current === undefined || current.type !== 'ldap' || current.ldap_bind_dn === null) {
      return undefined
    }
    const sealed = this.#sealLdap(id, bindSecret)
    this.#db
      .prepare(`
        update identity_providers
        set ldap_bind_secret_nonce = ?, ldap_bind_secret_ciphertext = ?,
            ldap_bind_secret_tag = ?, updated_at = ?
        where id = ?
      `)
      .run(sealed.nonce, sealed.ciphertext, sealed.tag, nowIso, id)
    return this.get(id)
  }

  /**
   * LDAP 登录/测试所需的连接配置。仅对 ldap 行返回；绑定密码在内存中解密，
   * 每次调用都会重新派生/解密，不缓存明文。
   */
  ldapConfig(id: number): LdapConnectionConfig | undefined {
    const row = this.#raw(id)
    if (row === undefined || row.type !== 'ldap') return undefined
    if (
      row.ldap_url === null ||
      row.ldap_base_dn === null ||
      row.ldap_user_filter === null ||
      row.ldap_attr_username === null
    ) {
      return undefined
    }
    let bindSecret: string | null = null
    if (row.ldap_bind_dn !== null) {
      if (
        row.ldap_bind_secret_nonce === null ||
        row.ldap_bind_secret_ciphertext === null ||
        row.ldap_bind_secret_tag === null
      ) {
        throw new Error('LDAP bind secret is missing')
      }
      bindSecret = this.#openLdap(id, {
        nonce: row.ldap_bind_secret_nonce,
        ciphertext: row.ldap_bind_secret_ciphertext,
        tag: row.ldap_bind_secret_tag,
      })
    }
    return {
      url: row.ldap_url,
      baseDn: row.ldap_base_dn,
      bindDn: row.ldap_bind_dn,
      bindSecret,
      userFilter: row.ldap_user_filter,
      attrUsername: row.ldap_attr_username,
      attrEmail: row.ldap_attr_email,
      attrDisplayName: row.ldap_attr_display_name,
      caPem: row.ldap_ca_pem,
    }
  }

  identityCount(providerId: number): number {
    return (
      this.#db
        .prepare('select count(*) as c from user_identities where provider_id = ?')
        .get(providerId) as { c: number }
    ).c
  }

  /**
   * 仅当没有关联身份时允许删除；否则提示改用停用。
   * 删除会级联清掉该身份的未消费登录 state。
   */
  delete(id: number): 'deleted' | 'in_use' | 'not_found' {
    if (this.get(id) === undefined) return 'not_found'
    if (this.identityCount(id) > 0) return 'in_use'
    this.#db.prepare('delete from identity_providers where id = ?').run(id)
    return 'deleted'
  }

  // ---------- 外部身份绑定 ----------

  findIdentity(providerId: number, subject: string): UserIdentitySummary | undefined {
    const row = this.#db
      .prepare('select * from user_identities where provider_id = ? and subject = ?')
      .get(providerId, subject) as IdentityRow | undefined
    return row === undefined ? undefined : toIdentity(row)
  }

  /** 某个本地账号在指定身份源下的绑定；LDAP 第二步恢复身份时使用。 */
  findIdentityForUser(providerId: number, userId: number): UserIdentitySummary | undefined {
    const row = this.#db
      .prepare('select * from user_identities where provider_id = ? and user_id = ?')
      .get(providerId, userId) as IdentityRow | undefined
    return row === undefined ? undefined : toIdentity(row)
  }

  listIdentities(providerId: number): UserIdentitySummary[] {
    const rows = this.#db
      .prepare('select * from user_identities where provider_id = ? order by id')
      .all(providerId) as IdentityRow[]
    return rows.map(toIdentity)
  }

  linkIdentity(input: UserIdentityInput): UserIdentitySummary {
    this.#db
      .prepare(`
        insert into user_identities
          (user_id, provider_id, subject, email, display_name, created_at, last_login_at)
        values (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.userId,
        input.providerId,
        input.subject,
        input.email,
        input.displayName,
        input.nowIso,
        input.nowIso,
      )
    return this.findIdentity(input.providerId, input.subject)!
  }

  /** 每次 SSO/LDAP 登录刷新外部身份资料与最后登录时间；null 值保留旧值。 */
  touchIdentity(
    id: number,
    values: { email: string | null; displayName: string | null; nowIso: string },
  ): void {
    this.#db
      .prepare(`
        update user_identities
        set email = coalesce(?, email),
            display_name = coalesce(?, display_name),
            last_login_at = ?
        where id = ?
      `)
      .run(values.email, values.displayName, values.nowIso, id)
  }

  // ---------- 一次性登录 state ----------

  /** 插入前顺便清掉过期行：表规模由登录频率与 TTL 自然收敛，不需要后台任务。 */
  createLoginState(input: LoginStateInput): void {
    this.#db
      .prepare('delete from sso_login_states where expires_at < ?')
      .run(input.nowIso)
    this.#db
      .prepare(`
        insert into sso_login_states
          (state, provider_id, code_verifier, nonce, redirect_path, created_at, expires_at, consumed_at)
        values (?, ?, ?, ?, ?, ?, ?, null)
      `)
      .run(
        input.state,
        input.providerId,
        input.codeVerifier,
        input.nonce,
        input.redirectPath,
        input.nowIso,
        input.expiresAt,
      )
  }

  /**
   * 原子消费：只有未消费且未过期的 state 才能成功（changes === 1）。
   * 并发回调里只有一个请求能拿到 verifier，其余按无效 state 处理。
   */
  consumeLoginState(state: string, nowIso: string): LoginState | undefined {
    const info = this.#db
      .prepare(`
        update sso_login_states
        set consumed_at = ?
        where state = ? and consumed_at is null and expires_at > ?
      `)
      .run(nowIso, state, nowIso)
    if (info.changes !== 1) return undefined
    const row = this.#db
      .prepare('select * from sso_login_states where state = ?')
      .get(state) as LoginStateRow | undefined
    if (row === undefined) return undefined
    return {
      state: row.state,
      providerId: row.provider_id,
      codeVerifier: row.code_verifier,
      nonce: row.nonce,
      redirectPath: row.redirect_path,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    }
  }

  deleteExpiredLoginStates(nowIso: string): number {
    return this.#db
      .prepare('delete from sso_login_states where expires_at < ?')
      .run(nowIso).changes
  }
}
