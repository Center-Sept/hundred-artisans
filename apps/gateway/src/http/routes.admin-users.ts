import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Database } from 'better-sqlite3'
import type { UserStatus, UserSummary } from '@hundred-artisans/shared'
import type { SessionStore } from '../auth/sessions.js'
import type { AuditLog } from '../audit.js'
import type { TenantService } from '../runtime/tenant-service.js'
import {
  PasswordPolicyError,
  assertPasswordPolicy,
  hashPassword,
} from '../auth/password.js'
import { normalizeUsername, USERNAME_MAX_LENGTH } from '../username.js'
import { ProjectStore } from '../projects/store.js'

export interface AdminUserRouteDeps {
  db: Database
  sessions: SessionStore
  audit: AuditLog
  now: () => Date
  /**
   * 停用用户时要同时停掉其租户容器（spec §5.1：访问被阻断、容器停止、数据保留）；
   * 删除用户时先停再删容器（home 卷保留）。未配置租户运行时的部署（纯 API 开发）可以不传。
   */
  tenants?: Pick<TenantService, 'stopForUser' | 'removeForUser'>
}

interface UserRow {
  id: number
  username: string
  display_name: string
  role_id: number
  status: UserStatus
  must_change_password: number
}

interface UserListRow extends UserRow {
  role_name: string
  last_login_at: string | null
}

interface RoleRow {
  id: number
  name: string
  kind: string
}

const USER_COLUMNS =
  'id, username, display_name, role_id, status, must_change_password'

function toSummary(row: UserRow): UserSummary {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    roleId: row.role_id,
    status: row.status,
    mustChangePassword: row.must_change_password === 1,
  }
}

function loadUser(db: Database, id: number): UserRow | undefined {
  return db.prepare(`select ${USER_COLUMNS} from users where id = ?`).get(id) as UserRow | undefined
}

function loadRole(db: Database, id: number): RoleRow | undefined {
  return db.prepare('select id, name, kind from roles where id = ?').get(id) as RoleRow | undefined
}

/** Counts users whose current role has kind `admin` and who are active. */
function countActiveAdmins(db: Database): number {
  const row = db
    .prepare(
      `select count(*) as count from users u
       join roles r on r.id = u.role_id
       where r.kind = 'admin' and u.status = 'active'`,
    )
    .get() as { count: number }
  return row.count
}

/** True when a unique-constraint violation surfaced from better-sqlite3. */
function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT_UNIQUE')
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function asRoleId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function asStatus(value: unknown): UserStatus | undefined {
  return value === 'active' || value === 'disabled' ? value : undefined
}

/** 只读取错误上的稳定 code（消息可能含运行时内部信息，绝不回显）。 */
function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

const INVALID_USERNAME_MESSAGE =
  `用户名必须是 1-${USERNAME_MAX_LENGTH} 位 ASCII 字母/数字/下划线/点/连字符，` +
  '以字母、数字或下划线开头，不能含空白、斜杠或 ".."'

function paramId(request: FastifyRequest): number {
  const params = request.params as { id?: unknown } | undefined
  return Number(params?.id)
}

/** Registers the administrator user-management endpoints under /api/admin. */
export function registerAdminUserRoutes(app: FastifyInstance, deps: AdminUserRouteDeps): void {
  const { db, sessions, audit, tenants } = deps
  const projectStore = new ProjectStore(db)

  app.get('/api/admin/users', async () => {
    const rows = db
      .prepare(
        `select u.id, u.username, u.display_name, u.role_id, u.status,
                u.must_change_password, u.last_login_at, r.name as role_name
         from users u join roles r on r.id = u.role_id
         order by u.id`,
      )
      .all() as UserListRow[]

    return {
      users: rows.map((row) => ({
        ...toSummary(row),
        roleName: row.role_name,
        lastLoginAt: row.last_login_at,
      })),
    }
  })

  app.post('/api/admin/users', async (request, reply) => {
    const body = request.body as
      | { username?: unknown; displayName?: unknown; password?: unknown; roleId?: unknown }
      | undefined
    const username = normalizeUsername(body?.username)
    const displayName = asNonEmptyString(body?.displayName)
    const password = typeof body?.password === 'string' ? body.password : undefined
    const roleId = asRoleId(body?.roleId)
    if (username === null) {
      return reply.code(400).send({ error: 'invalid_username', message: INVALID_USERNAME_MESSAGE })
    }
    if (displayName === undefined || password === undefined || roleId === undefined) {
      return reply.code(400).send({ error: 'invalid_request' })
    }

    if (loadRole(db, roleId) === undefined) {
      return reply.code(400).send({ error: 'invalid_role' })
    }

    try {
      assertPasswordPolicy(password)
    } catch (error) {
      if (error instanceof PasswordPolicyError) {
        return reply.code(400).send({ error: 'password_policy' })
      }
      throw error
    }

    const existing = db.prepare('select id from users where username = ?').get(username)
    if (existing !== undefined) {
      return reply.code(409).send({ error: 'username_taken' })
    }

    const passwordHash = await hashPassword(password)
    let userId: number
    try {
      // 建号与默认项目入组同一事务：不会出现「用户已创建但不在任何项目」的中间态。
      userId = db.transaction(() => {
        const result = db
          .prepare(
            `insert into users (username, display_name, role_id, password_hash, status, must_change_password, created_at)
             values (?, ?, ?, ?, 'active', 1, ?)`,
          )
          .run(username, displayName, roleId, passwordHash, deps.now().toISOString())
        const id = Number(result.lastInsertRowid)
        projectStore.addDefaultMember(id, 'member')
        return id
      })()
    } catch (error) {
      if (isUniqueViolation(error)) {
        return reply.code(409).send({ error: 'username_taken' })
      }
      throw error
    }

    const row = loadUser(db, userId)
    if (row === undefined) {
      throw new Error(`created user ${userId} could not be read back`)
    }

    audit.record({
      kind: 'user.create',
      actorId: request.user?.id ?? null,
      target: row.username,
      detail: { userId: row.id, roleId: row.role_id },
      after: {
        username: row.username,
        displayName: row.display_name,
        roleId: row.role_id,
        status: row.status,
      },
    })

    return reply.code(201).send({ user: toSummary(row) })
  })

  app.patch('/api/admin/users/:id', async (request, reply) => {
    const id = paramId(request)
    const body = request.body as
      | { displayName?: unknown; roleId?: unknown; status?: unknown }
      | undefined

    const row = loadUser(db, id)
    if (row === undefined) {
      return reply.code(404).send({ error: 'not_found' })
    }

    if (body?.displayName !== undefined && asNonEmptyString(body.displayName) === undefined) {
      return reply.code(400).send({ error: 'invalid_request' })
    }
    const displayName = asNonEmptyString(body?.displayName) ?? row.display_name

    let roleId = row.role_id
    if (body?.roleId !== undefined) {
      const requested = asRoleId(body.roleId)
      if (requested === undefined) {
        return reply.code(400).send({ error: 'invalid_role' })
      }
      if (loadRole(db, requested) === undefined) {
        return reply.code(400).send({ error: 'invalid_role' })
      }
      roleId = requested
    }

    let status = row.status
    if (body?.status !== undefined) {
      const requested = asStatus(body.status)
      if (requested === undefined) {
        return reply.code(400).send({ error: 'invalid_status' })
      }
      status = requested
    }

    // A change that would remove the last active admin would lock everyone out.
    const currentlyActiveAdmin =
      row.status === 'active' && loadRole(db, row.role_id)?.kind === 'admin'
    const nextActiveAdmin = status === 'active' && loadRole(db, roleId)?.kind === 'admin'
    if (currentlyActiveAdmin && !nextActiveAdmin && countActiveAdmins(db) <= 1) {
      return reply.code(409).send({ error: 'last_admin' })
    }

    db.prepare('update users set display_name = ?, role_id = ?, status = ? where id = ?').run(
      displayName,
      roleId,
      status,
      id,
    )

    // Disabling a user must take effect immediately, not at session expiry.
    const disabling = row.status !== 'disabled' && status === 'disabled'
    if (status === 'disabled') {
      sessions.revokeAllForUser(id)
    }

    audit.record({
      kind: 'user.update',
      actorId: request.user?.id ?? null,
      target: row.username,
      detail: { userId: id, displayName, roleId, status },
      before: {
        displayName: row.display_name,
        roleId: row.role_id,
        status: row.status,
      },
      after: { displayName, roleId, status },
    })

    // spec §5.1：停用后访问被阻断、容器停止、数据（home 卷）保留。
    // 状态与审计已经落库；容器停止失败时如实返回 502，不能假装成功。
    // 重新启用（status=active）不会启动容器：用户下次访问 `/t/` 时按需拉起。
    if (disabling && tenants !== undefined) {
      try {
        await tenants.stopForUser(id, row.username, {
          reason: 'manual',
          actorId: request.user?.id ?? null,
        })
      } catch (error) {
        const code = errorCode(error)
        return reply.code(502).send({
          error: 'tenant_stop_failed',
          ...(code === undefined ? {} : { code }),
        })
      }
    }

    const updated = loadUser(db, id)
    if (updated === undefined) {
      return reply.code(404).send({ error: 'not_found' })
    }

    return { user: toSummary(updated) }
  })

  /**
   * 删除一个已停用、非管理员的账号。
   *
   * - body 必须是 `{ "confirm": "<username>" }` 且与目标用户名完全一致（防误删，
   *   不接受布尔值/其它字段代替）；
   * - 管理员账号、当前操作者自己、仍处于启用状态的账号一律拒绝；
   * - 先尽力停止并删除租户容器（失败只告警，不阻断删除），再在一个事务里删
   *   `users` 行；login_sessions / tenant_state / user_secrets 由外键级联清理。
   * - home 卷保留（不删卷），便于事后审计/恢复。
   */
  app.delete('/api/admin/users/:id', async (request, reply) => {
    const id = paramId(request)
    const row = loadUser(db, id)
    if (row === undefined) {
      return reply.code(404).send({ error: 'not_found' })
    }

    const body = request.body as { confirm?: unknown } | undefined
    const confirm = body?.confirm
    if (typeof confirm !== 'string' || confirm !== row.username) {
      return reply.code(400).send({ error: 'confirm_mismatch' })
    }

    if (request.user?.id === id) {
      return reply.code(400).send({ error: 'cannot_delete_self' })
    }
    if (loadRole(db, row.role_id)?.kind === 'admin') {
      return reply.code(403).send({ error: 'cannot_delete_admin' })
    }
    if (row.status !== 'disabled') {
      return reply.code(409).send({ error: 'user_not_disabled' })
    }

    const actorId = request.user?.id ?? null
    if (tenants !== undefined) {
      // Best effort: a broken Docker/tenant state must not leave the account
      // un-deletable. Only the stable error code is logged, never the message.
      try {
        await tenants.stopForUser(id, row.username, { reason: 'manual', actorId })
      } catch (error) {
        console.warn('[admin-users] 删除用户前停止租户容器失败', errorCode(error) ?? 'unknown')
      }
      try {
        await tenants.removeForUser(id, row.username)
      } catch (error) {
        console.warn('[admin-users] 删除租户容器失败', errorCode(error) ?? 'unknown')
      }
    }

    db.transaction(() => {
      db.prepare('delete from users where id = ?').run(id)
    })()

    audit.record({
      kind: 'user.delete',
      actorId,
      target: row.username,
      detail: { userId: row.id },
      before: {
        username: row.username,
        displayName: row.display_name,
        roleId: row.role_id,
        status: row.status,
      },
    })

    return reply.code(204).send()
  })

  app.post('/api/admin/users/:id/reset-password', async (request, reply) => {
    const id = paramId(request)
    const body = request.body as { newPassword?: unknown } | undefined
    const newPassword =
      typeof body?.newPassword === 'string' ? body.newPassword : undefined
    if (newPassword === undefined) {
      return reply.code(400).send({ error: 'invalid_request' })
    }

    const row = loadUser(db, id)
    if (row === undefined) {
      return reply.code(404).send({ error: 'not_found' })
    }

    try {
      assertPasswordPolicy(newPassword)
    } catch (error) {
      if (error instanceof PasswordPolicyError) {
        return reply.code(400).send({ error: 'password_policy' })
      }
      throw error
    }

    const passwordHash = await hashPassword(newPassword)
    db.prepare(
      'update users set password_hash = ?, must_change_password = 1 where id = ?',
    ).run(passwordHash, id)
    sessions.revokeAllForUser(id)

    audit.record({
      kind: 'user.reset_password',
      actorId: request.user?.id ?? null,
      target: row.username,
      detail: { userId: row.id },
    })

    return reply.code(204).send()
  })
}
