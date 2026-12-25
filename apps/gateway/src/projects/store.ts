import type { Database } from 'better-sqlite3'
import {
  INTEGRATION_KEYS,
  type ProjectAccessRole,
  type ProjectDetail,
  type ProjectMember,
  type ProjectMemberCandidate,
  type ProjectRole,
  type ProjectSummary,
} from '@hundred-artisans/shared'
import { projectScopePredicate } from '../authz/data-scope.js'

/** 项目存储层抛出的稳定业务错误；HTTP 层只映射 code，不暴露 SQL 细节。 */
export type ProjectStoreErrorCode =
  | 'name_taken'
  | 'member_exists'
  | 'member_not_found'
  | 'last_owner'
  | 'user_not_found'
  | 'user_disabled'
  | 'org_unit_invalid'

export class ProjectStoreError extends Error {
  readonly code: ProjectStoreErrorCode

  constructor(code: ProjectStoreErrorCode, message: string) {
    super(`${code}: ${message}`)
    this.name = 'ProjectStoreError'
    this.code = code
  }
}

export interface ProjectRow {
  id: number
  name: string
  description: string
  is_system: number
  created_by: number | null
  org_unit_id: number | null
  created_at: string
  updated_at: string
}

export interface ProjectIntegrationRow {
  system_key: string
  enabled: number
  config_json: string
  updated_by: number | null
  updated_at: string
}

interface CountRow {
  member_count: number
  owner_count: number
  integration_enabled_count: number
}

interface MemberRow {
  user_id: number
  username: string
  display_name: string
  role: ProjectRole
  is_admin: number
  status: 'active' | 'disabled'
  created_at: string
}

interface AccessRow {
  role: ProjectRole
}

interface UserRow {
  id: number
  username: string
  display_name: string
  status: 'active' | 'disabled'
}

/**
 * Distinguishes the two duplicate-key constraints from other constraint
 * failures (foreign key, check). Only duplicates should become 409s; a FK or
 * CHECK violation is a server bug and must surface as a 500 instead of being
 * disguised as "name taken"/"already a member".
 */
function sqliteConstraint(error: unknown): 'unique' | 'primary_key' | null {
  if (typeof error !== 'object' || error === null) return null
  const code = (error as { code?: unknown }).code
  const message = (error as { message?: unknown }).message
  const text = typeof message === 'string' ? message : ''
  if (code === 'SQLITE_CONSTRAINT_UNIQUE') return 'unique'
  if (code === 'SQLITE_CONSTRAINT_PRIMARYKEY') return 'primary_key'
  if (code === 'SQLITE_CONSTRAINT') {
    if (text.includes('UNIQUE constraint failed')) return 'unique'
    if (text.includes('PRIMARY KEY constraint failed')) return 'primary_key'
  }
  return null
}

function isUniqueViolation(error: unknown): boolean {
  return sqliteConstraint(error) === 'unique'
}

/** project_members 的重复插入是主键冲突，名称冲突是唯一索引冲突。 */
function isDuplicateMember(error: unknown): boolean {
  return sqliteConstraint(error) !== null
}

function nowIso(): string {
  return new Date().toISOString()
}

/**
 * 项目、成员和集成配置的唯一数据库入口。
 *
 * 权限判断仍由 HTTP 层负责；这里只提供数据与少量跨行不变量（最后 owner、
 * 名称唯一、重复成员）。所有写方法不记录凭据，也不接触 tenant_state。
 */
export class ProjectStore {
  constructor(private readonly db: Database) {}

  isAdmin(userId: number): boolean {
    const row = this.db
      .prepare('select kind from roles where id = (select role_id from users where id = ?)')
      .get(userId) as { kind: string } | undefined
    return row?.kind === 'admin'
  }

  getProject(projectId: number): ProjectRow | undefined {
    return this.db.prepare('select * from projects where id = ?').get(projectId) as
      | ProjectRow
      | undefined
  }

  getProjectByName(name: string): ProjectRow | undefined {
    return this.db.prepare('select * from projects where name = ?').get(name) as
      | ProjectRow
      | undefined
  }

  accessFor(userId: number, projectId: number): ProjectAccessRole | null {
    if (this.isAdmin(userId)) {
      return this.getProject(projectId) === undefined ? null : 'admin'
    }
    const row = this.db
      .prepare('select role from project_members where project_id = ? and user_id = ?')
      .get(projectId, userId) as AccessRow | undefined
    return row?.role ?? null
  }

  listFor(userId: number): ProjectSummary[] {
    const isAdmin = this.isAdmin(userId)
    // 数据范围落 SQL：非管理员只列出本人加入的项目（project scope），
    // 管理员为 all（不加条件）。left join 仅用于返回 my_role。
    const scope = isAdmin ? null : projectScopePredicate('project', userId)
    const rows = this.db
      .prepare(
        `select p.*,
                (select count(*) from project_members m where m.project_id = p.id) as member_count,
                (select count(*) from project_members m where m.project_id = p.id and m.role = 'owner') as owner_count,
                (select count(*) from project_integrations i where i.project_id = p.id and i.enabled = 1) as integration_enabled_count,
                pm.role as my_role
         from projects p
         left join project_members pm on pm.project_id = p.id and pm.user_id = ?
         where ${scope === null ? '1 = 1' : scope.sql}
         order by p.is_system desc, p.name collate nocase, p.id`,
      )
      .all(userId, ...(scope === null ? [] : scope.params)) as Array<
      ProjectRow & CountRow & { my_role: ProjectRole | null }
    >

    return rows.map((row) => this.toSummary(row, isAdmin ? 'admin' : (row.my_role as ProjectRole)))
  }

  detailFor(userId: number, projectId: number): ProjectDetail | null {
    const project = this.getProject(projectId)
    if (project === undefined) return null
    const accessRole = this.accessFor(userId, projectId)
    if (accessRole === null) return null
    const counts = this.counts(projectId)
    const orgUnit =
      project.org_unit_id === null
        ? null
        : (this.db
            .prepare('select name from org_units where id = ?')
            .get(project.org_unit_id) as { name: string } | undefined)
    return {
      ...this.toSummary({ ...project, ...counts }, accessRole),
      createdAt: project.created_at,
      createdBy: project.created_by,
      orgUnitId: project.org_unit_id,
      orgUnitName: orgUnit?.name ?? null,
      canManageMembers: accessRole === 'admin' || accessRole === 'owner',
      canManageIntegrations: accessRole === 'admin' || accessRole === 'owner',
      canDelete: accessRole === 'admin' && project.is_system === 0,
    }
  }

  /** 创建项目并把创建者写成 owner；名称冲突抛 name_taken。 */
  create(input: {
    name: string
    description: string
    createdBy: number
    orgUnitId?: number | null
  }): number {
    const create = this.db.transaction(() => {
      const now = nowIso()
      if (input.orgUnitId !== undefined && input.orgUnitId !== null) {
        this.assertOrgUnit(input.orgUnitId)
      }
      let projectId: number
      try {
        const result = this.db
          .prepare(
            `insert into projects
               (name, description, is_system, created_by, org_unit_id, created_at, updated_at)
             values (?, ?, 0, ?, ?, ?, ?)`,
          )
          .run(
            input.name,
            input.description,
            input.createdBy,
            input.orgUnitId ?? null,
            now,
            now,
          )
        projectId = Number(result.lastInsertRowid)
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ProjectStoreError('name_taken', `project name already exists`)
        }
        throw error
      }
      this.db
        .prepare(
          'insert into project_members (project_id, user_id, role, created_at) values (?, ?, ?, ?)',
        )
        .run(projectId, input.createdBy, 'owner', now)
      return projectId
    })
    return create()
  }

  update(
    projectId: number,
    input: { name?: string; description?: string; orgUnitId?: number | null },
  ): void {
    const sets: string[] = []
    const params: Array<string | number | null> = []
    if (input.name !== undefined) {
      sets.push('name = ?')
      params.push(input.name)
    }
    if (input.description !== undefined) {
      sets.push('description = ?')
      params.push(input.description)
    }
    if (input.orgUnitId !== undefined) {
      if (input.orgUnitId !== null) this.assertOrgUnit(input.orgUnitId)
      sets.push('org_unit_id = ?')
      params.push(input.orgUnitId)
    }
    if (sets.length === 0) return
    sets.push('updated_at = ?')
    params.push(nowIso(), projectId)
    try {
      this.db.prepare(`update projects set ${sets.join(', ')} where id = ?`).run(...params)
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ProjectStoreError('name_taken', 'project name already exists')
      }
      throw error
    }
  }

  delete(projectId: number): void {
    this.db.prepare('delete from projects where id = ?').run(projectId)
  }

  /** 项目绑定只接受活动组织单元；归档单元不能再接新项目。 */
  private assertOrgUnit(orgUnitId: number): void {
    const row = this.db
      .prepare('select status from org_units where id = ?')
      .get(orgUnitId) as { status: string } | undefined
    if (row === undefined || row.status !== 'active') {
      throw new ProjectStoreError('org_unit_invalid', `org unit ${orgUnitId} is not active`)
    }
  }

  listMembers(projectId: number): ProjectMember[] {
    const rows = this.db
      .prepare(
        `select pm.user_id, u.username, u.display_name, pm.role, pm.created_at,
                u.status,
                case when r.kind = 'admin' then 1 else 0 end as is_admin
         from project_members pm
         join users u on u.id = pm.user_id
         join roles r on r.id = u.role_id
         where pm.project_id = ?
         order by case when pm.role = 'owner' then 0 else 1 end,
                  u.display_name collate nocase,
                  u.username`,
      )
      .all(projectId) as MemberRow[]
    return rows.map((row) => ({
      userId: row.user_id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      isAdmin: row.is_admin === 1,
      status: row.status,
      createdAt: row.created_at,
    }))
  }

  getMember(projectId: number, userId: number): { role: ProjectRole } | undefined {
    return this.db
      .prepare('select role from project_members where project_id = ? and user_id = ?')
      .get(projectId, userId) as { role: ProjectRole } | undefined
  }

  ownerCount(projectId: number): number {
    const row = this.db
      .prepare("select count(*) as count from project_members where project_id = ? and role = 'owner'")
      .get(projectId) as { count: number }
    return row.count
  }

  addMember(projectId: number, userId: number, role: ProjectRole): ProjectMember {
    const user = this.db
      .prepare('select id, username, display_name, status from users where id = ?')
      .get(userId) as UserRow | undefined
    if (user === undefined) {
      throw new ProjectStoreError('user_not_found', `user ${userId} does not exist`)
    }
    if (user.status !== 'active') {
      throw new ProjectStoreError('user_disabled', `user ${userId} is disabled`)
    }
    try {
      this.db
        .prepare(
          'insert into project_members (project_id, user_id, role, created_at) values (?, ?, ?, ?)',
        )
        .run(projectId, userId, role, nowIso())
    } catch (error) {
      if (isDuplicateMember(error)) {
        throw new ProjectStoreError('member_exists', `user ${userId} is already a member`)
      }
      throw error
    }
    const member = this.listMembers(projectId).find((entry) => entry.userId === userId)
    if (member === undefined) throw new Error('created project member could not be read back')
    return member
  }

  /** 改成员角色；把最后一名 owner 降级时抛 last_owner。 */
  setMemberRole(projectId: number, userId: number, role: ProjectRole): ProjectMember {
    const current = this.getMember(projectId, userId)
    if (current === undefined) {
      throw new ProjectStoreError('member_not_found', `user ${userId} is not a member`)
    }
    if (current.role === 'owner' && role !== 'owner' && this.ownerCount(projectId) <= 1) {
      throw new ProjectStoreError('last_owner', 'project must keep at least one owner')
    }
    this.db
      .prepare("update project_members set role = ? where project_id = ? and user_id = ? and role != ?")
      .run(role, projectId, userId, role)
    const member = this.listMembers(projectId).find((entry) => entry.userId === userId)
    if (member === undefined) throw new Error('updated project member could not be read back')
    return member
  }

  /** 移除成员；最后一名 owner 不可移除。 */
  removeMember(projectId: number, userId: number): void {
    const current = this.getMember(projectId, userId)
    if (current === undefined) {
      throw new ProjectStoreError('member_not_found', `user ${userId} is not a member`)
    }
    if (current.role === 'owner' && this.ownerCount(projectId) <= 1) {
      throw new ProjectStoreError('last_owner', 'project must keep at least one owner')
    }
    this.db
      .prepare('delete from project_members where project_id = ? and user_id = ?')
      .run(projectId, userId)
  }

  /** 候选只返回 active、尚未入组的用户，最多 10 条；使用 instr 避免 LIKE 通配符注入。 */
  searchCandidates(projectId: number, query: string): ProjectMemberCandidate[] {
    const needle = query.trim().toLowerCase()
    if (needle.length < 2) return []
    const rows = this.db
      .prepare(
        `select u.id, u.username, u.display_name
         from users u
         where u.status = 'active'
           and (instr(lower(u.username), ?) > 0 or instr(lower(u.display_name), ?) > 0)
           and not exists (
             select 1 from project_members pm where pm.project_id = ? and pm.user_id = u.id
           )
         order by u.username
         limit 10`,
      )
      .all(needle, needle, projectId) as Array<{
      id: number
      username: string
      display_name: string
    }>
    return rows.map((row) => ({
      id: row.id,
      username: row.username,
      displayName: row.display_name,
    }))
  }

  /**
   * 把用户加入默认项目。默认项目不存在时是空操作；admin 入组为 owner，
   * 普通用户为 member。用于建号与 bootstrap 的同一事务内。
   */
  addDefaultMember(userId: number, role: ProjectRole = 'member'): void {
    this.db
      .prepare(
        `insert or ignore into project_members (project_id, user_id, role, created_at)
         select id, ?, ?, ? from projects where is_system = 1`,
      )
      .run(userId, role, nowIso())
  }

  listIntegrationRows(projectId: number): ProjectIntegrationRow[] {
    return this.db
      .prepare(
        `select system_key, enabled, config_json, updated_by, updated_at
         from project_integrations where project_id = ?`,
      )
      .all(projectId) as ProjectIntegrationRow[]
  }

  getIntegrationRow(projectId: number, systemKey: string): ProjectIntegrationRow | undefined {
    return this.db
      .prepare(
        `select system_key, enabled, config_json, updated_by, updated_at
         from project_integrations where project_id = ? and system_key = ?`,
      )
      .get(projectId, systemKey) as ProjectIntegrationRow | undefined
  }

  upsertIntegration(input: {
    projectId: number
    systemKey: string
    enabled: boolean
    configJson: string
    updatedBy: number
  }): void {
    this.db
      .prepare(
        `insert into project_integrations
           (project_id, system_key, enabled, config_json, updated_by, updated_at)
         values (?, ?, ?, ?, ?, ?)
         on conflict (project_id, system_key) do update set
           enabled = excluded.enabled,
           config_json = excluded.config_json,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.projectId,
        input.systemKey,
        input.enabled ? 1 : 0,
        input.configJson,
        input.updatedBy,
        nowIso(),
      )
  }

  private counts(projectId: number): CountRow {
    const row = this.db
      .prepare(
        `select
           (select count(*) from project_members where project_id = ?) as member_count,
           (select count(*) from project_members where project_id = ? and role = 'owner') as owner_count,
           (select count(*) from project_integrations where project_id = ? and enabled = 1) as integration_enabled_count`,
      )
      .get(projectId, projectId, projectId) as CountRow
    return row
  }

  private toSummary(
    row: ProjectRow & CountRow,
    accessRole: ProjectAccessRole,
  ): ProjectSummary {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      isSystem: row.is_system === 1,
      accessRole,
      memberCount: row.member_count,
      ownerCount: row.owner_count,
      integrationEnabledCount: row.integration_enabled_count,
      integrationTotal: INTEGRATION_KEYS.length,
      updatedAt: row.updated_at,
    }
  }
}
