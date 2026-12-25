import type { Database } from 'better-sqlite3'
import type { DataScope, ProjectAccessRole } from '@hundred-artisans/shared'

/**
 * 策略决策点（PDP）：所有管理 API 的权限判断收敛到 {@link authorize}。
 *
 * 求值顺序（前者命中即返回，且只收紧不放宽）：
 *   1. 全局角色：`roles.kind = 'admin'` 直接放行，范围 `all`；
 *   2. 组织范围：组织资源（org unit）上，成员可读、负责人（manager）可管理；
 *      负责人对子树同样生效（orgRole 查询把祖先任职纳入）；
 *   3. 项目角色：member 可读、owner 可写/管理；非成员按「不存在」处理
 *      （路由回 404，避免用 403 暴露项目 id）；
 *   4. 资源归属：`self` 资源要求主体就是所有者；审计资源允许本人读自己的
 *      事件（范围 `self`）。
 *
 * 路由守卫（requireAdmin / project-auth）与存储查询共享同一套结论；
 * UI 的按钮隐藏只是表现，不作为权限依据。
 */

/** 动作：读、写、删除、管理（成员/集成配置）、导出、校验。 */
export type PolicyAction = 'read' | 'write' | 'delete' | 'manage' | 'export' | 'verify'

/** 受保护的资源。 */
export type PolicyResource =
  | { type: 'global' }
  | { type: 'self'; ownerId: number }
  | { type: 'project'; projectId: number }
  | { type: 'audit'; actorId: number | null }
  | { type: 'org'; unitId: number }

/** 命中的求值层。 */
export type PolicyLayer = 'global' | 'org' | 'project' | 'owner' | 'none'

export type PolicyReason =
  | 'admin'
  | 'self'
  | 'project_role'
  | 'org_role'
  | 'insufficient_role'
  | 'not_member'
  | 'unauthenticated'

export interface PolicySubject {
  id: number
  roleId: number
}

export interface PolicyDecision {
  allowed: boolean
  /** 允许时命中的层；拒绝时为 `none`。 */
  layer: PolicyLayer
  /** 允许的数据范围；拒绝时为 null。 */
  scope: DataScope | null
  reason: PolicyReason
}

/**
 * 求值所需的查询能力。项目路由直接传 `ProjectStore`（它已有 isAdmin /
 * accessFor），中间件用 {@link dbLookups} 构造。
 */
export interface PolicyLookups {
  isGlobalAdmin(userId: number): boolean
  projectRole(userId: number, projectId: number): ProjectAccessRole | null
  /** 主体在目标单元（或祖先）上的有效组织角色；无归属返回 null。 */
  orgRole(userId: number, unitId: number): 'manager' | 'member' | null
}

const PROJECT_RANK: Record<ProjectAccessRole, number> = {
  member: 1,
  owner: 2,
  admin: 3,
}

/** member 可读；其余动作需要 owner（全局管理员在第一层已放行）。 */
function requiredProjectRank(action: PolicyAction): number {
  return action === 'read' ? PROJECT_RANK.member : PROJECT_RANK.owner
}

function deny(reason: PolicyReason): PolicyDecision {
  return { allowed: false, layer: 'none', scope: null, reason }
}

export function authorize(
  lookups: PolicyLookups,
  subject: PolicySubject | null,
  action: PolicyAction,
  resource: PolicyResource,
): PolicyDecision {
  if (subject === null) return deny('unauthenticated')

  // 1. 全局角色。
  if (lookups.isGlobalAdmin(subject.id)) {
    return { allowed: true, layer: 'global', scope: 'all', reason: 'admin' }
  }

  // 2. 组织范围：成员只读，负责人可管理（含子树）。
  if (resource.type === 'org') {
    const role = lookups.orgRole(subject.id, resource.unitId)
    if (role === null) return deny('not_member')
    if (action !== 'read' && role !== 'manager') return deny('insufficient_role')
    return { allowed: true, layer: 'org', scope: 'org', reason: 'org_role' }
  }

  switch (resource.type) {
    case 'global':
      // 管理控制台只有全局管理员可进。
      return deny('insufficient_role')

    case 'project': {
      // 3. 项目角色。
      const role = lookups.projectRole(subject.id, resource.projectId)
      if (role === null) return deny('not_member')
      if (PROJECT_RANK[role] < requiredProjectRank(action)) return deny('insufficient_role')
      return { allowed: true, layer: 'project', scope: 'project', reason: 'project_role' }
    }

    case 'self': {
      // 4. 资源归属。
      if (resource.ownerId !== subject.id) return deny('insufficient_role')
      return { allowed: true, layer: 'owner', scope: 'self', reason: 'self' }
    }

    case 'audit': {
      // 审计：本人可读自己的事件；导出/校验与全量读取只属于管理员（第一层）。
      if (action === 'read' && resource.actorId === subject.id) {
        return { allowed: true, layer: 'owner', scope: 'self', reason: 'self' }
      }
      return deny('insufficient_role')
    }
  }
}

interface RoleKindRow {
  kind: string
}

interface ProjectMemberRow {
  role: ProjectAccessRole
}

/** 直接查库的 lookups，供没有 ProjectStore 的守卫（如 /api/admin 前缀）使用。 */
export function dbLookups(db: Database): PolicyLookups {
  return {
    isGlobalAdmin(userId: number): boolean {
      const row = db
        .prepare('select kind from roles where id = (select role_id from users where id = ?)')
        .get(userId) as RoleKindRow | undefined
      return row?.kind === 'admin'
    },
    projectRole(userId: number, projectId: number): ProjectAccessRole | null {
      // 全局管理员由第一层处理；这里只返回成员表中的角色。
      const row = db
        .prepare('select role from project_members where project_id = ? and user_id = ?')
        .get(projectId, userId) as ProjectMemberRow | undefined
      return row?.role ?? null
    },
    orgRole(userId: number, unitId: number): 'manager' | 'member' | null {
      // 与 OrgStore.orgRole 同一语义：目标单元或其祖先上的最强有效任职。
      const now = new Date().toISOString()
      const unit = db.prepare('select path, status from org_units where id = ?').get(unitId) as
        | { path: string; status: string }
        | undefined
      if (unit === undefined || unit.status !== 'active') return null
      const rows = db
        .prepare(
          `select m.role, u.path from user_org_memberships m
           join org_units u on u.id = m.org_unit_id
           where m.user_id = ? and u.status = 'active'
             and m.effective_from <= ? and (m.effective_to is null or m.effective_to > ?)`,
        )
        .all(userId, now, now) as Array<{ role: 'manager' | 'member'; path: string }>
      let found: 'member' | null = null
      for (const row of rows) {
        if (!unit.path.startsWith(row.path)) continue
        if (row.role === 'manager') return 'manager'
        found = 'member'
      }
      return found
    },
  }
}
