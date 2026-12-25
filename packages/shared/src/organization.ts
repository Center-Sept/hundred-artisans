/**
 * 组织模型的共享契约：组织单元树、任职记录与「我的岗位」。
 *
 * 组织单元只有四种类型；任职角色只区分成员与负责人（manager）。负责人对
 * 本单元及其子树有管理权，成员只读。时间一律 ISO 8601；API 也接受
 * `YYYY-MM-DD`，网关会把它展开成当天起止时刻。
 */

export const ORG_UNIT_KINDS = ['group', 'company', 'department', 'virtual'] as const
export type OrgUnitKind = (typeof ORG_UNIT_KINDS)[number]

export const ORG_UNIT_KIND_LABELS: Record<OrgUnitKind, string> = {
  group: '集团',
  company: '公司',
  department: '部门',
  virtual: '虚拟组',
}

export const ORG_MEMBERSHIP_ROLES = ['member', 'manager'] as const
export type OrgMembershipRole = (typeof ORG_MEMBERSHIP_ROLES)[number]

export type OrgUnitStatus = 'active' | 'archived'

/** 树/列表里的单元摘要；不含成员名单。 */
export interface OrgUnitSummary {
  id: number
  parentId: number | null
  name: string
  kind: OrgUnitKind
  sort: number
  status: OrgUnitStatus
  /** 活动任职人数（含多岗重复计数，按行）。 */
  memberCount: number
  childCount: number
  projectCount: number
}

export interface OrgUnitNode extends OrgUnitSummary {
  children: OrgUnitNode[]
}

/** 单元详情里展示的成员行；只有有权读该单元的人能拿到。 */
export interface OrgMembershipView {
  id: number
  userId: number
  username: string
  displayName: string
  userStatus: 'active' | 'disabled'
  title: string
  role: OrgMembershipRole
  isPrimary: boolean
  effectiveFrom: string
  effectiveTo: string | null
  /** 以服务端当前时间计算，前端不再自行判断。 */
  active: boolean
  createdAt: string
  updatedAt: string
}

/** 单元详情：基本信息 + 成员 + 绑定项目 + 服务端计算的操作能力。 */
export interface OrgUnitDetail {
  unit: OrgUnitSummary
  members: OrgMembershipView[]
  projects: OrgBoundProject[]
  canManageMembers: boolean
  canManageUnit: boolean
}

export interface OrgBoundProject {
  id: number
  name: string
  isSystem: boolean
}

/** `/api/me/org` 返回的当前用户岗位（默认只看生效中的）。 */
export interface MyOrgMembership {
  id: number
  orgUnitId: number
  orgUnitName: string
  orgUnitKind: OrgUnitKind
  /** 从根到该单元的名称路径，例如 `企业 / 研发中心 / 平台组`。 */
  unitPath: string[]
  title: string
  role: OrgMembershipRole
  isPrimary: boolean
  effectiveFrom: string
  effectiveTo: string | null
}

export interface OrgMembershipCandidate {
  id: number
  username: string
  displayName: string
}
