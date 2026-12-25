/**
 * 授权数据范围（PDP 的通用词汇）。
 *
 * - `self`：只作用于主体自己产生的数据（如本人的审计事件、个人凭据）。
 * - `project`：作用于主体所属项目内的数据。
 * - `org`：组织范围。当前版本还没有组织模型（方案依赖关系里 org 属 P1），
 *   求值时没有可用的组织归属，按「不匹配任何行」处理，而不是退回更宽的
 *   范围——宁可少给，不可多给。
 * - `all`：全局（全局管理员）。
 */
export type DataScope = 'self' | 'project' | 'org' | 'all'

/** 从宽到窄排列，仅供展示与测试使用。 */
export const DATA_SCOPES: readonly DataScope[] = ['all', 'org', 'project', 'self']

/** 判断范围 `scope` 是否至少覆盖 `required`（all ⊃ org ⊃ project ⊃ self）。 */
export function scopeCovers(scope: DataScope, required: DataScope): boolean {
  return DATA_SCOPES.indexOf(scope) <= DATA_SCOPES.indexOf(required)
}
