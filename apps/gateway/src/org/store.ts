import type { Database } from 'better-sqlite3'
import type {
  MyOrgMembership,
  OrgBoundProject,
  OrgMembershipCandidate,
  OrgMembershipRole,
  OrgMembershipView,
  OrgUnitKind,
  OrgUnitNode,
  OrgUnitStatus,
  OrgUnitSummary,
} from '@hundred-artisans/shared'

/**
 * 组织存储层：组织单元树、任职记录与组织角色查询。
 *
 * 这里只管数据与跨行不变量（同父重名、移动成环、主岗唯一、有效期不重叠、
 * 归档前清空），HTTP 层负责授权与输入归一化。所有时间比较用绑定参数，绝不
 * 用 `datetime('now')`——库里的时间是 `toISOString()` 的 T/Z 格式，字符串
 * 排序与 SQLite 的空格格式不一致。
 */

export type OrgStoreErrorCode =
  | 'unit_not_found'
  | 'unit_archived'
  | 'parent_not_found'
  | 'parent_archived'
  | 'parent_cycle'
  | 'name_taken'
  | 'unit_has_children'
  | 'unit_has_members'
  | 'unit_has_projects'
  | 'user_not_found'
  | 'user_disabled'
  | 'membership_not_found'
  | 'membership_ended'
  | 'membership_overlap'
  | 'invalid_effective_range'

export class OrgStoreError extends Error {
  readonly code: OrgStoreErrorCode

  constructor(code: OrgStoreErrorCode, message: string) {
    super(`${code}: ${message}`)
    this.name = 'OrgStoreError'
    this.code = code
  }
}

interface UnitRow {
  id: number
  parent_id: number | null
  name: string
  kind: OrgUnitKind
  path: string
  depth: number
  sort: number
  status: OrgUnitStatus
  created_at: string
  updated_at: string
}

interface UnitSummaryRow extends UnitRow {
  member_count: number
  child_count: number
  project_count: number
}

interface MembershipRow {
  id: number
  user_id: number
  org_unit_id: number
  title: string
  role: OrgMembershipRole
  is_primary: number
  effective_from: string
  effective_to: string | null
  created_at: string
  updated_at: string
}

interface MembershipViewRow extends MembershipRow {
  username: string
  display_name: string
  user_status: 'active' | 'disabled'
}

interface UserRow {
  id: number
  username: string
  display_name: string
  status: 'active' | 'disabled'
}

interface RoleRow {
  role: OrgMembershipRole
  path: string
}

export interface CreateUnitInput {
  parentId: number | null
  name: string
  kind: OrgUnitKind
  sort?: number
}

export interface UpdateUnitInput {
  name?: string
  kind?: OrgUnitKind
  sort?: number
}

export interface AssignMembershipInput {
  userId: number
  unitId: number
  title?: string
  role?: OrgMembershipRole
  isPrimary?: boolean
  effectiveFrom: string
  effectiveTo: string | null
}

export interface UpdateMembershipInput {
  title?: string
  role?: OrgMembershipRole
  isPrimary?: boolean
}

function nowIso(): string {
  return new Date().toISOString()
}

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  const message = (error as { message?: unknown }).message
  return (
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    (typeof message === 'string' && message.includes('UNIQUE constraint failed'))
  )
}

/** 活动任职：已生效且未结束。 */
function activeClause(column = ''): string {
  const prefix = column === '' ? '' : `${column}.`
  return `${prefix}effective_from <= ? and (${prefix}effective_to is null or ${prefix}effective_to > ?)`
}

export class OrgStore {
  constructor(private readonly db: Database) {}

  isAdmin(userId: number): boolean {
    const row = this.db
      .prepare('select kind from roles where id = (select role_id from users where id = ?)')
      .get(userId) as { kind: string } | undefined
    return row?.kind === 'admin'
  }

  /** 活动单元摘要（不含归档）；按 depth/sort/name 排序，供建树使用。 */
  listUnits(now = nowIso()): OrgUnitSummary[] {
    const rows = this.db
      .prepare(
        `select u.*,
                (select count(*) from user_org_memberships m
                 where m.org_unit_id = u.id and ${activeClause('m')}) as member_count,
                (select count(*) from org_units c
                 where c.parent_id = u.id and c.status = 'active') as child_count,
                (select count(*) from projects p where p.org_unit_id = u.id) as project_count
         from org_units u
         where u.status = 'active'
         order by u.depth, u.sort, u.name collate nocase, u.id`,
      )
      .all(now, now) as UnitSummaryRow[]
    return rows.map((row) => this.toSummary(row))
  }

  tree(now = nowIso()): OrgUnitNode[] {
    const nodes = new Map<number, OrgUnitNode>()
    for (const unit of this.listUnits(now)) nodes.set(unit.id, { ...unit, children: [] })
    const roots: OrgUnitNode[] = []
    for (const node of nodes.values()) {
      const parent = node.parentId === null ? undefined : nodes.get(node.parentId)
      if (parent === undefined) roots.push(node)
      else parent.children.push(node)
    }
    return roots
  }

  getUnit(unitId: number): UnitRow | undefined {
    return this.db.prepare('select * from org_units where id = ?').get(unitId) as UnitRow | undefined
  }

  unitSummary(unitId: number, now = nowIso()): OrgUnitSummary | null {
    const row = this.db
      .prepare(
        `select u.*,
                (select count(*) from user_org_memberships m
                 where m.org_unit_id = u.id and ${activeClause('m')}) as member_count,
                (select count(*) from org_units c
                 where c.parent_id = u.id and c.status = 'active') as child_count,
                (select count(*) from projects p where p.org_unit_id = u.id) as project_count
         from org_units u where u.id = ?`,
      )
      .get(now, now, unitId) as UnitSummaryRow | undefined
    return row === undefined ? null : this.toSummary(row)
  }

  createUnit(input: CreateUnitInput): OrgUnitSummary {
    const now = nowIso()
    const create = this.db.transaction(() => {
      let parent: UnitRow | null = null
      if (input.parentId !== null) {
        parent = this.getUnit(input.parentId) ?? null
        if (parent === null) throw new OrgStoreError('parent_not_found', 'parent unit does not exist')
        if (parent.status !== 'active') {
          throw new OrgStoreError('parent_archived', 'parent unit is archived')
        }
      }
      let unitId: number
      try {
        const result = this.db
          .prepare(
            `insert into org_units (parent_id, name, kind, path, depth, sort, status, created_at, updated_at)
             values (?, ?, ?, '', ?, ?, 'active', ?, ?)`,
          )
          .run(
            input.parentId,
            input.name,
            input.kind,
            parent === null ? 0 : parent.depth + 1,
            input.sort ?? 0,
            now,
            now,
          )
        unitId = Number(result.lastInsertRowid)
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new OrgStoreError('name_taken', 'a sibling unit already uses this name')
        }
        throw error
      }
      const path = `${parent?.path ?? '/'}${unitId}/`
      this.db.prepare('update org_units set path = ? where id = ?').run(path, unitId)
      return unitId
    })
    const id = create()
    return this.unitSummary(id, now)!
  }

  updateUnit(unitId: number, input: UpdateUnitInput): OrgUnitSummary {
    const unit = this.getUnit(unitId)
    if (unit === undefined) throw new OrgStoreError('unit_not_found', 'unit does not exist')
    const sets: string[] = []
    const params: Array<string | number> = []
    if (input.name !== undefined) {
      sets.push('name = ?')
      params.push(input.name)
    }
    if (input.kind !== undefined) {
      sets.push('kind = ?')
      params.push(input.kind)
    }
    if (input.sort !== undefined) {
      sets.push('sort = ?')
      params.push(input.sort)
    }
    if (sets.length === 0) return this.unitSummary(unitId)!
    sets.push('updated_at = ?')
    params.push(nowIso(), unitId)
    try {
      this.db.prepare(`update org_units set ${sets.join(', ')} where id = ?`).run(...params)
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new OrgStoreError('name_taken', 'a sibling unit already uses this name')
      }
      throw error
    }
    return this.unitSummary(unitId)!
  }

  /**
   * 移动单元及其整棵子树：新路径 = 新父路径 + 本单元 id + 原路径后缀。
   * 目标不能是自己或自己的后代（否则树会成环）。
   */
  moveUnit(unitId: number, parentId: number | null): OrgUnitSummary {
    const now = nowIso()
    const move = this.db.transaction(() => {
      const unit = this.getUnit(unitId)
      if (unit === undefined) throw new OrgStoreError('unit_not_found', 'unit does not exist')
      if (unit.status !== 'active') {
        throw new OrgStoreError('unit_archived', 'archived unit cannot be moved')
      }
      let parent: UnitRow | null = null
      if (parentId !== null) {
        parent = this.getUnit(parentId) ?? null
        if (parent === null) throw new OrgStoreError('parent_not_found', 'parent unit does not exist')
        if (parent.status !== 'active') {
          throw new OrgStoreError('parent_archived', 'parent unit is archived')
        }
        if (parent.id === unit.id || parent.path.startsWith(unit.path)) {
          throw new OrgStoreError('parent_cycle', 'cannot move a unit under itself or its subtree')
        }
      }
      const newPath = `${parent?.path ?? '/'}${unit.id}/`
      const newDepth = parent === null ? 0 : parent.depth + 1
      try {
        this.db
          .prepare(
            `update org_units
             set path = ? || substr(path, ?), depth = depth + ?, updated_at = ?
             where path like ? || '%'`,
          )
          .run(newPath, unit.path.length + 1, newDepth - unit.depth, now, unit.path)
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new OrgStoreError('name_taken', 'a sibling unit already uses this name')
        }
        throw error
      }
    })
    move()
    return this.unitSummary(unitId, now)!
  }

  /** 归档要求子树为空、没有未结束的任职、没有绑定项目；历史行全部保留。 */
  archiveUnit(unitId: number, now = nowIso()): void {
    const archive = this.db.transaction(() => {
      const unit = this.getUnit(unitId)
      if (unit === undefined) throw new OrgStoreError('unit_not_found', 'unit does not exist')
      if (unit.status !== 'active') {
        throw new OrgStoreError('unit_archived', 'unit is already archived')
      }
      const child = this.db
        .prepare("select count(*) as count from org_units where parent_id = ? and status = 'active'")
        .get(unitId) as { count: number }
      if (child.count > 0) {
        throw new OrgStoreError('unit_has_children', 'archive child units first')
      }
      // 未结束 = 没有 effective_to 或结束时间仍在未来；未来生效的任职也算。
      const member = this.db
        .prepare(
          `select count(*) as count from user_org_memberships
           where org_unit_id = ? and (effective_to is null or effective_to > ?)`,
        )
        .get(unitId, now) as { count: number }
      if (member.count > 0) {
        throw new OrgStoreError('unit_has_members', 'end all memberships before archiving')
      }
      const project = this.db
        .prepare('select count(*) as count from projects where org_unit_id = ?')
        .get(unitId) as { count: number }
      if (project.count > 0) {
        throw new OrgStoreError('unit_has_projects', 'unbind projects before archiving')
      }
      this.db
        .prepare("update org_units set status = 'archived', updated_at = ? where id = ?")
        .run(now, unitId)
    })
    archive()
  }

  /** 单元的全部任职（含历史）；默认按生效中、主岗、负责人、姓名排序。 */
  listMembers(unitId: number, now = nowIso()): OrgMembershipView[] {
    const rows = this.db
      .prepare(
        `select m.*, u.username, u.display_name, u.status as user_status
         from user_org_memberships m
         join users u on u.id = m.user_id
         where m.org_unit_id = ?
         order by
           case when ${activeClause('m')} then 0 else 1 end,
           m.is_primary desc,
           case when m.role = 'manager' then 0 else 1 end,
           u.display_name collate nocase,
           u.username,
           m.effective_from desc`,
      )
      .all(unitId, now, now) as MembershipViewRow[]
    return rows.map((row) => this.toMembershipView(row, now))
  }

  getMembership(membershipId: number, now = nowIso()): OrgMembershipView | null {
    const row = this.db
      .prepare(
        `select m.*, u.username, u.display_name, u.status as user_status
         from user_org_memberships m
         join users u on u.id = m.user_id
         where m.id = ?`,
      )
      .get(membershipId) as MembershipViewRow | undefined
    return row === undefined ? null : this.toMembershipView(row, now)
  }

  getMembershipRow(membershipId: number): MembershipRow | undefined {
    return this.db
      .prepare('select * from user_org_memberships where id = ?')
      .get(membershipId) as MembershipRow | undefined
  }

  listMyMemberships(userId: number, now = nowIso(), includeEnded = false): MyOrgMembership[] {
    const rows = this.db
      .prepare(
        `select m.*, u.name as unit_name, u.kind as unit_kind, u.path as unit_path
         from user_org_memberships m
         join org_units u on u.id = m.org_unit_id
         where m.user_id = ?
           ${includeEnded ? '' : `and ${activeClause('m')}`}
         order by m.is_primary desc, m.effective_from desc, m.id`,
      )
      .all(...(includeEnded ? [userId] : [userId, now, now])) as Array<
      MembershipRow & { unit_name: string; unit_kind: OrgUnitKind; unit_path: string }
    >
    const names = new Map<number, string>()
    for (const unit of this.db.prepare('select id, name from org_units').all() as Array<{
      id: number
      name: string
    }>) {
      names.set(unit.id, unit.name)
    }
    return rows.map((row) => ({
      id: row.id,
      orgUnitId: row.org_unit_id,
      orgUnitName: row.unit_name,
      orgUnitKind: row.unit_kind,
      unitPath: row.unit_path
        .split('/')
        .filter((part) => part !== '')
        .map((part) => names.get(Number(part)) ?? part),
      title: row.title,
      role: row.role,
      isPrimary: row.is_primary === 1,
      effectiveFrom: row.effective_from,
      effectiveTo: row.effective_to,
    }))
  }

  /**
   * 组织角色：本人对目标单元的有效任职，取「目标单元或其任一祖先」上的
   * 最强角色——祖先上的 manager 覆盖后代，manager 优先于 member。
   */
  orgRole(userId: number, unitId: number, now = nowIso()): OrgMembershipRole | null {
    const unit = this.getUnit(unitId)
    if (unit === undefined || unit.status !== 'active') return null
    const rows = this.db
      .prepare(
        `select m.role, u.path
         from user_org_memberships m
         join org_units u on u.id = m.org_unit_id
         where m.user_id = ? and u.status = 'active' and ${activeClause('m')}`,
      )
      .all(userId, now, now) as RoleRow[]
    let found: OrgMembershipRole | null = null
    for (const row of rows) {
      if (!unit.path.startsWith(row.path)) continue
      if (row.role === 'manager') return 'manager'
      found = 'member'
    }
    return found
  }

  assignMembership(input: AssignMembershipInput): OrgMembershipView {
    const now = nowIso()
    const assign = this.db.transaction(() => {
      const unit = this.getUnit(input.unitId)
      if (unit === undefined) throw new OrgStoreError('unit_not_found', 'unit does not exist')
      if (unit.status !== 'active') {
        throw new OrgStoreError('unit_archived', 'unit is archived')
      }
      const user = this.db
        .prepare('select id, username, display_name, status from users where id = ?')
        .get(input.userId) as UserRow | undefined
      if (user === undefined) {
        throw new OrgStoreError('user_not_found', 'user does not exist')
      }
      if (user.status !== 'active') {
        throw new OrgStoreError('user_disabled', 'user is disabled')
      }
      if (
        input.effectiveTo !== null &&
        input.effectiveTo <= input.effectiveFrom
      ) {
        throw new OrgStoreError('invalid_effective_range', 'effective_to must be after effective_from')
      }
      if (this.overlaps(input.userId, input.unitId, input.effectiveFrom, input.effectiveTo)) {
        throw new OrgStoreError('membership_overlap', 'an overlapping membership already exists')
      }

      const hasPrimary = this.db
        .prepare(
          `select 1 from user_org_memberships
           where user_id = ? and is_primary = 1 and (effective_to is null or effective_to > ?)
           limit 1`,
        )
        .get(input.userId, now)
      const primary = input.isPrimary === true || hasPrimary === undefined
      if (primary) {
        this.db
          .prepare('update user_org_memberships set is_primary = 0 where user_id = ? and is_primary = 1')
          .run(input.userId)
      }
      const result = this.db
        .prepare(
          `insert into user_org_memberships
             (user_id, org_unit_id, title, role, is_primary, effective_from, effective_to, created_at, updated_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.userId,
          input.unitId,
          input.title ?? '',
          input.role ?? 'member',
          primary ? 1 : 0,
          input.effectiveFrom,
          input.effectiveTo,
          now,
          now,
        )
      return Number(result.lastInsertRowid)
    })
    const id = assign()
    return this.getMembership(id, now)!
  }

  updateMembership(membershipId: number, input: UpdateMembershipInput): OrgMembershipView {
    const now = nowIso()
    const update = this.db.transaction(() => {
      const row = this.getMembershipRow(membershipId)
      if (row === undefined) {
        throw new OrgStoreError('membership_not_found', 'membership does not exist')
      }
      if (row.effective_to !== null && row.effective_to <= now) {
        throw new OrgStoreError('membership_ended', 'membership has already ended')
      }
      const sets: string[] = []
      const params: Array<string | number> = []
      if (input.title !== undefined) {
        sets.push('title = ?')
        params.push(input.title)
      }
      if (input.role !== undefined) {
        sets.push('role = ?')
        params.push(input.role)
      }
      if (input.isPrimary !== undefined) {
        if (input.isPrimary) {
          this.db
            .prepare('update user_org_memberships set is_primary = 0 where user_id = ? and is_primary = 1')
            .run(row.user_id)
        }
        sets.push('is_primary = ?')
        params.push(input.isPrimary ? 1 : 0)
      }
      if (sets.length === 0) return
      sets.push('updated_at = ?')
      params.push(now, membershipId)
      this.db
        .prepare(`update user_org_memberships set ${sets.join(', ')} where id = ?`)
        .run(...params)
    })
    update()
    return this.getMembership(membershipId, now)!
  }

  /**
   * 结束任职：只写 effective_to 与 is_primary=0，不删历史。未来生效的任职
   * 可以立即取消：结束时间写成当前时刻（早于生效时刻），表示「从未生效」。
   * 结束主岗后自动把最早的另一段生效中任职升为主岗，避免出现「有岗无主岗」。
   */
  endMembership(membershipId: number, at = nowIso()): void {
    const end = this.db.transaction(() => {
      const row = this.getMembershipRow(membershipId)
      if (row === undefined) {
        throw new OrgStoreError('membership_not_found', 'membership does not exist')
      }
      const now = nowIso()
      if (row.effective_to !== null && row.effective_to <= now) {
        throw new OrgStoreError('membership_ended', 'membership has already ended')
      }
      const effectiveTo = at
      this.db
        .prepare(
          `update user_org_memberships
           set effective_to = ?, is_primary = 0, updated_at = ?
           where id = ?`,
        )
        .run(effectiveTo, now, membershipId)

      if (row.is_primary === 1) {
        const next = this.db
          .prepare(
            `select id from user_org_memberships
             where user_id = ? and id != ?
               and effective_from <= ? and (effective_to is null or effective_to > ?)
             order by effective_from, id
             limit 1`,
          )
          .get(row.user_id, membershipId, now, now) as { id: number } | undefined
        if (next !== undefined) {
          this.db
            .prepare('update user_org_memberships set is_primary = 1 where id = ?')
            .run(next.id)
        }
      }
    })
    end()
  }

  listProjects(unitId: number): OrgBoundProject[] {
    const rows = this.db
      .prepare('select id, name, is_system from projects where org_unit_id = ? order by name collate nocase, id')
      .all(unitId) as Array<{ id: number; name: string; is_system: number }>
    return rows.map((row) => ({ id: row.id, name: row.name, isSystem: row.is_system === 1 }))
  }

  /** 候选只给最小字段；只返回 active、当前不在该单元任职的用户。 */
  searchCandidates(unitId: number, query: string, now = nowIso()): OrgMembershipCandidate[] {
    const needle = query.trim().toLowerCase()
    if (needle.length < 2) return []
    const rows = this.db
      .prepare(
        `select u.id, u.username, u.display_name
         from users u
         where u.status = 'active'
           and (instr(lower(u.username), ?) > 0 or instr(lower(u.display_name), ?) > 0)
           and not exists (
             select 1 from user_org_memberships m
             where m.org_unit_id = ? and m.user_id = u.id and ${activeClause('m')}
           )
         order by u.username
         limit 10`,
      )
      .all(needle, needle, unitId, now, now) as Array<{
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

  /** 项目绑定目标校验：单元必须存在且活动。 */
  assertActiveUnit(unitId: number): UnitRow {
    const unit = this.getUnit(unitId)
    if (unit === undefined) throw new OrgStoreError('unit_not_found', 'unit does not exist')
    if (unit.status !== 'active') throw new OrgStoreError('unit_archived', 'unit is archived')
    return unit
  }

  private overlaps(
    userId: number,
    unitId: number,
    from: string,
    to: string | null,
  ): boolean {
    const row = this.db
      .prepare(
        `select 1 from user_org_memberships
         where user_id = ? and org_unit_id = ?
           and effective_from < ? and (effective_to is null or effective_to > ?)
         limit 1`,
      )
      .get(userId, unitId, to ?? '9999-12-31T23:59:59.999Z', from)
    return row !== undefined
  }

  private toSummary(row: UnitSummaryRow): OrgUnitSummary {
    return {
      id: row.id,
      parentId: row.parent_id,
      name: row.name,
      kind: row.kind,
      sort: row.sort,
      status: row.status,
      memberCount: row.member_count,
      childCount: row.child_count,
      projectCount: row.project_count,
    }
  }

  private toMembershipView(row: MembershipViewRow, now: string): OrgMembershipView {
    return {
      id: row.id,
      userId: row.user_id,
      username: row.username,
      displayName: row.display_name,
      userStatus: row.user_status,
      title: row.title,
      role: row.role,
      isPrimary: row.is_primary === 1,
      effectiveFrom: row.effective_from,
      effectiveTo: row.effective_to,
      active: row.effective_from <= now && (row.effective_to === null || row.effective_to > now),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }
}
