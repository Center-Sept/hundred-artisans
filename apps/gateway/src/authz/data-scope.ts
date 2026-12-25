import type { DataScope } from '@hundred-artisans/shared'

/**
 * 把数据范围落成 SQL 谓词。所有列名/表名由调用方写死，绝不接受请求输入；
 * 返回值直接拼进 WHERE（参数全部绑定）。
 *
 * - `all` → null（不加条件）
 * - `self` → 主体本人
 * - `project` → 主体所属项目（审计按「同项目成员产生的事件」解释）
 * - `org` → 组织范围：审计是「本人 + 本人以负责人身份管理的单元子树内的成员」，
 *   项目是「主体任一有效任职单元的上、下级单元所绑定的项目」。没有组织归属时
 *   自然得到零行，不需要恒假特判。
 */
export interface ScopePredicate {
  sql: string
  params: Array<string | number>
}

/** 审计事件按 actor 过滤：self = 本人的事件；project = 与本主体同项目成员的事件。 */
export function auditScopePredicate(
  scope: DataScope,
  subjectId: number,
  now = new Date().toISOString(),
): ScopePredicate | null {
  switch (scope) {
    case 'all':
      return null
    case 'self':
      return { sql: 'actor_id = ?', params: [subjectId] }
    case 'project':
      return {
        sql: `actor_id in (
          select pm.user_id from project_members pm
          where pm.project_id in (select project_id from project_members where user_id = ?)
        )`,
        params: [subjectId],
      }
    case 'org':
      // 只有负责人能看到子树的审计；普通成员回到「只看自己」。
      return {
        sql: `(actor_id = ? or actor_id in (
          select distinct m2.user_id
          from user_org_memberships m1
          join org_units mu on mu.id = m1.org_unit_id
          join user_org_memberships m2
            on m2.org_unit_id in (
              select d.id from org_units d where d.path like mu.path || '%'
            )
          where m1.user_id = ? and m1.role = 'manager'
            and m1.effective_from <= ? and (m1.effective_to is null or m1.effective_to > ?)
            and mu.status = 'active'
            and m2.effective_from <= ? and (m2.effective_to is null or m2.effective_to > ?)
        ))`,
        params: [subjectId, subjectId, now, now, now, now],
      }
  }
}

/**
 * 项目列表按项目过滤：project = 本人加入的项目；org = 本人有效任职单元的
 * 上下级单元所绑定的项目（项目没有「本人」语义，`self` 返回恒假条件）。
 */
export function projectScopePredicate(
  scope: DataScope,
  subjectId: number,
  now = new Date().toISOString(),
): ScopePredicate | null {
  switch (scope) {
    case 'all':
      return null
    case 'project':
      return {
        sql: 'p.id in (select project_id from project_members where user_id = ?)',
        params: [subjectId],
      }
    case 'org':
      return {
        sql: `exists (
          select 1
          from org_units pu
          join user_org_memberships m on m.user_id = ?
          join org_units mu on mu.id = m.org_unit_id
          where pu.id = p.org_unit_id
            and pu.status = 'active' and mu.status = 'active'
            and m.effective_from <= ? and (m.effective_to is null or m.effective_to > ?)
            and (pu.path like mu.path || '%' or mu.path like pu.path || '%')
        )`,
        params: [subjectId, now, now],
      }
    case 'self':
      return { sql: '1 = 0', params: [] }
  }
}
