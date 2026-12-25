/**
 * 外部身份登录的共享账号服务（OIDC 与 LDAP 共用）。
 *
 * 只负责：按 (providerId, subject) 找绑定、必要时自动建号、加载本地用户、
 * MFA 策略判断、落地路径与 UserSummary 映射。会话发放、身份源协议与
 * 固定错误码仍留在各自的服务层（SsoService / LdapAuthService），
 * 这样两个入口的审计与错误映射不会被抽层改变。
 */

import { randomBytes } from 'node:crypto'
import type { Database } from 'better-sqlite3'
import type { UserIdentitySummary, UserStatus, UserSummary } from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import type { MfaRequirement } from '../config.js'
import { hashPassword } from '../auth/password.js'
import type { ProjectStore } from '../projects/store.js'
import type { IdentityProviderStore } from './store.js'

export interface UserRow {
  id: number
  username: string
  display_name: string
  role_id: number
  status: UserStatus
  must_change_password: number
  role_kind: string | null
}

export interface ProvisionedUser {
  userId: number
  identity: UserIdentitySummary
  /** false 表示并发登录已先行建号/绑定，本次复用了既有账号。 */
  created: boolean
}

export interface ExternalAccountProvider {
  id: number
  type: 'oidc' | 'ldap'
  autoProvision: boolean
  defaultRoleId: number | null
}

export interface ExternalAccountInput {
  provider: ExternalAccountProvider
  /** 审计里的登录来源；OIDC 用 'sso'，LDAP 用 'ldap'。 */
  via: 'sso' | 'ldap'
  subject: string
  /** 已归一化的用户名候选（deriveUsernameBase 的输出）。 */
  usernameBase: string
  email: string | null
  displayName: string | null
}

export interface ExternalAccountServiceDeps {
  db: Database
  store: IdentityProviderStore
  projects: ProjectStore
  audit?: AuditLog
  now: () => Date
  mfaRequired?: MfaRequirement
}

const USER_SELECT = `select u.id, u.username, u.display_name, u.role_id, u.status,
       u.must_change_password, r.kind as role_kind
  from users u left join roles r on r.id = u.role_id`

function isUniqueViolation(error: unknown): boolean {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('code' in error) ||
    typeof (error as { code?: unknown }).code !== 'string'
  ) {
    return false
  }
  return (
    (error as { code: string }).code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    (error as { code: string }).code === 'SQLITE_CONSTRAINT_PRIMARYKEY'
  )
}

/**
 * 用户名归一化为 `^[a-z0-9][a-z0-9._-]*$`（≤28 字符，给冲突后缀留空间）；
 * 太短或全是非法字符时退化为随机 `sso-xxxxxxxx`，保证一定能建号。
 * 传入已被 deriveUsernameBase 归一化过的值也是幂等的。
 */
export function normalizeUsernameBase(preferred: string, email: string | null): string {
  const raw =
    preferred !== ''
      ? preferred
      : email !== null && email.includes('@')
        ? email.slice(0, email.indexOf('@'))
        : (email ?? '')
  let candidate = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[^a-z0-9]+$/, '')
  if (candidate.length > 28) candidate = candidate.slice(0, 28).replace(/[^a-z0-9]+$/, '')
  if (candidate.length < 3) return `sso-${randomBytes(4).toString('hex')}`
  return candidate
}

/** 第 N 次冲突的后缀：base、base-2、base-3…；总长不超过 32。 */
export function candidateUsername(base: string, attempt: number): string {
  if (attempt === 0) return base
  const suffix = `-${attempt + 1}`
  return `${base.slice(0, 32 - suffix.length)}${suffix}`
}

export class ExternalAccountService {
  readonly #db: Database
  readonly #store: IdentityProviderStore
  readonly #projects: ProjectStore
  readonly #audit: AuditLog | undefined
  readonly #now: () => Date
  readonly #mfaRequired: MfaRequirement

  constructor(deps: ExternalAccountServiceDeps) {
    this.#db = deps.db
    this.#store = deps.store
    this.#projects = deps.projects
    this.#audit = deps.audit
    this.#now = deps.now
    this.#mfaRequired = deps.mfaRequired ?? 'off'
  }

  /**
   * 解析外部身份到本地账号：
   * 1. 已有 (provider, subject) 绑定 → 直接复用；
   * 2. 未开启自动建号 / 默认角色缺失或为管理员 → null（调用方提示先绑定）；
   * 3. 否则在同一事务里建用户 + 默认项目成员 + 身份绑定，并审计 user.create。
   * 不做邮箱/用户名自动关联：账号合并必须显式绑定。
   */
  async resolve(input: ExternalAccountInput): Promise<ProvisionedUser | null> {
    const existing = this.#store.findIdentity(input.provider.id, input.subject)
    if (existing !== undefined) {
      return { userId: existing.userId, identity: existing, created: false }
    }
    if (!input.provider.autoProvision) return null

    const roleId = input.provider.defaultRoleId
    if (roleId === null) return null
    const role = this.#db.prepare('select kind from roles where id = ?').get(roleId) as
      | { kind: string }
      | undefined
    if (role === undefined || role.kind === 'admin') return null

    // 外部账号没有本地口令：写一个随机 32 字节的 argon2 哈希，明文从未存在过。
    const passwordHash = await hashPassword(randomBytes(32).toString('base64url'))
    const base = normalizeUsernameBase(input.usernameBase, input.email)
    const nowIso = this.#now().toISOString()

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const username = candidateUsername(base, attempt)
      if (this.#usernameExists(username)) continue
      try {
        const userId = this.#db.transaction((): number => {
          const info = this.#db
            .prepare(`
              insert into users
                (username, display_name, role_id, password_hash, status, created_at, must_change_password)
              values (?, ?, ?, ?, 'active', ?, 0)
            `)
            .run(username, input.displayName ?? username, roleId, passwordHash, nowIso)
          const createdId = Number(info.lastInsertRowid)
          this.#projects.addDefaultMember(createdId, 'member')
          this.#store.linkIdentity({
            userId: createdId,
            providerId: input.provider.id,
            subject: input.subject,
            email: input.email,
            displayName: input.displayName,
            nowIso,
          })
          return createdId
        })()
        const identity = this.#store.findIdentity(input.provider.id, input.subject)!
        this.#audit?.record({
          kind: 'user.create',
          actorId: null,
          target: username,
          detail: {
            userId,
            roleId,
            via: input.via,
            providerId: input.provider.id,
          },
          after: {
            id: userId,
            username,
            displayName: input.displayName ?? username,
            roleId,
            status: 'active',
          },
        })
        return { userId, identity, created: true }
      } catch (error) {
        if (!isUniqueViolation(error)) throw error
        // 并发登录可能已被另一个请求建好绑定：直接复用赢家的账号。
        const winner = this.#store.findIdentity(input.provider.id, input.subject)
        if (winner !== undefined) {
          return { userId: winner.userId, identity: winner, created: false }
        }
        // 否则是用户名冲突，换后缀重试。
      }
    }
    return null
  }

  loadUser(userId: number): UserRow | undefined {
    return this.#db.prepare(`${USER_SELECT} where u.id = ?`).get(userId) as UserRow | undefined
  }

  mfaRequirementFor(row: UserRow): boolean {
    if (this.#mfaRequired === 'all') return true
    return this.#mfaRequired === 'admins' && row.role_kind === 'admin'
  }

  /**
   * 与 admin-ui `loginLanding`（apps/admin-ui/src/navigation.ts）保持同一落地规则：
   * - 改密 / 强制 MFA 绑定优先；
   * - 管理员保留 `redirect ?? '/users'`；
   * - 普通用户默认 `/home`；本人工作区（`/t/<username>` 或其子路径）直达，裸
   *   `/t/<username>` 规范为带尾斜杠的 `/t/<username>/`（网关本身也会 308）；
   *   其它 `/t/` 路径绝不进入，回 `/home`；其它同源安全路径（路由层已做
   *   `sanitizeRedirect` 校验）原样保留。
   */
  landingPath(row: UserRow, redirectPath: string | null, enrollmentRequired: boolean): string {
    if (row.must_change_password === 1) return '/change-password'
    if (enrollmentRequired) return '/mfa-setup'
    if (row.role_kind === 'admin') return redirectPath ?? '/users'
    if (redirectPath === null) return '/home'
    const own = `/t/${row.username}`
    if (redirectPath === own) return `${own}/`
    if (redirectPath.startsWith(`${own}/`)) return redirectPath
    if (redirectPath.startsWith('/t/')) return '/home'
    return redirectPath
  }

  toUserSummary(row: UserRow): UserSummary {
    return {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      roleId: row.role_id,
      status: row.status,
      mustChangePassword: row.must_change_password === 1,
      isAdmin: row.role_kind === 'admin',
    }
  }

  markLogin(userId: number, nowIso: string): void {
    this.#db.prepare('update users set last_login_at = ? where id = ?').run(nowIso, userId)
  }

  #usernameExists(username: string): boolean {
    return (
      this.#db.prepare('select 1 as hit from users where username = ?').get(username) !== undefined
    )
  }
}
