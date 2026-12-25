import { describe, expect, it } from 'vitest'
import {
  authorize,
  type PolicyAction,
  type PolicyLookups,
  type PolicyResource,
  type PolicySubject,
} from '../src/authz/policy'

/**
 * 授权矩阵：单一 PDP 的求值层与结论。矩阵覆盖匿名/管理员/项目成员/项目
 * owner/陌生人 × 读/写/删除/管理/导出/校验 × 全局/项目/本人/审计资源。
 */
const lookups: PolicyLookups = {
  isGlobalAdmin: (userId) => userId === 100,
  projectRole: (userId, projectId) => {
    const key = `${userId}:${projectId}`
    if (key === '1:10') return 'member'
    if (key === '2:10') return 'owner'
    if (key === '3:20') return 'member'
    return null
  },
  orgRole: (userId, unitId) => {
    const key = `${userId}:${unitId}`
    if (key === '1:30') return 'member'
    if (key === '2:30') return 'manager'
    if (key === '4:30') return 'manager'
    return null
  },
}

const admin: PolicySubject = { id: 100, roleId: 1 }
const member: PolicySubject = { id: 1, roleId: 2 }
const owner: PolicySubject = { id: 2, roleId: 2 }
const outsider: PolicySubject = { id: 9, roleId: 2 }

interface MatrixCase {
  name: string
  subject: PolicySubject | null
  action: PolicyAction
  resource: PolicyResource
  allowed: boolean
  layer?: string
  scope?: string | null
}

const CASES: MatrixCase[] = [
  // 匿名
  { name: 'anon 全局', subject: null, action: 'read', resource: { type: 'global' }, allowed: false },
  { name: 'anon 项目', subject: null, action: 'read', resource: { type: 'project', projectId: 10 }, allowed: false },
  { name: 'anon 本人', subject: null, action: 'write', resource: { type: 'self', ownerId: 1 }, allowed: false },
  { name: 'anon 审计', subject: null, action: 'read', resource: { type: 'audit', actorId: null }, allowed: false },
  // 管理员：任意资源、任意动作
  { name: 'admin 全局', subject: admin, action: 'manage', resource: { type: 'global' }, allowed: true, layer: 'global', scope: 'all' },
  { name: 'admin 全局读', subject: admin, action: 'read', resource: { type: 'global' }, allowed: true, layer: 'global' },
  { name: 'admin 非成员项目', subject: admin, action: 'write', resource: { type: 'project', projectId: 99 }, allowed: true, layer: 'global' },
  { name: 'admin 项目删除', subject: admin, action: 'delete', resource: { type: 'project', projectId: 10 }, allowed: true, layer: 'global' },
  { name: 'admin 他人本人资源', subject: admin, action: 'write', resource: { type: 'self', ownerId: 1 }, allowed: true, layer: 'global' },
  { name: 'admin 审计全量读', subject: admin, action: 'read', resource: { type: 'audit', actorId: null }, allowed: true, layer: 'global' },
  { name: 'admin 审计校验', subject: admin, action: 'verify', resource: { type: 'audit', actorId: 1 }, allowed: true, layer: 'global' },
  { name: 'admin 审计导出', subject: admin, action: 'export', resource: { type: 'audit', actorId: null }, allowed: true, layer: 'global' },
  // 项目成员：可读，写/删除/管理/导出拒绝
  { name: 'member 读项目', subject: member, action: 'read', resource: { type: 'project', projectId: 10 }, allowed: true, layer: 'project', scope: 'project' },
  { name: 'member 写项目', subject: member, action: 'write', resource: { type: 'project', projectId: 10 }, allowed: false },
  { name: 'member 管理成员', subject: member, action: 'manage', resource: { type: 'project', projectId: 10 }, allowed: false },
  { name: 'member 删除项目', subject: member, action: 'delete', resource: { type: 'project', projectId: 10 }, allowed: false },
  { name: 'member 导出项目', subject: member, action: 'export', resource: { type: 'project', projectId: 10 }, allowed: false },
  // 项目 owner：读/写/管理/删除/导出
  { name: 'owner 读项目', subject: owner, action: 'read', resource: { type: 'project', projectId: 10 }, allowed: true, layer: 'project' },
  { name: 'owner 写项目', subject: owner, action: 'write', resource: { type: 'project', projectId: 10 }, allowed: true, layer: 'project' },
  { name: 'owner 管理成员', subject: owner, action: 'manage', resource: { type: 'project', projectId: 10 }, allowed: true, layer: 'project' },
  { name: 'owner 删除项目', subject: owner, action: 'delete', resource: { type: 'project', projectId: 10 }, allowed: true, layer: 'project' },
  { name: 'owner 导出项目', subject: owner, action: 'export', resource: { type: 'project', projectId: 10 }, allowed: true, layer: 'project' },
  // 非成员：读取也拒绝（路由映射为 404，避免枚举）
  { name: 'outsider 读项目', subject: outsider, action: 'read', resource: { type: 'project', projectId: 10 }, allowed: false },
  { name: 'outsider 写项目', subject: outsider, action: 'write', resource: { type: 'project', projectId: 10 }, allowed: false },
  { name: 'member 读别的项目', subject: member, action: 'read', resource: { type: 'project', projectId: 20 }, allowed: false },
  // 本人资源
  { name: 'self 读自己', subject: member, action: 'read', resource: { type: 'self', ownerId: 1 }, allowed: true, layer: 'owner', scope: 'self' },
  { name: 'self 写自己', subject: member, action: 'write', resource: { type: 'self', ownerId: 1 }, allowed: true, layer: 'owner' },
  { name: 'self 读他人', subject: member, action: 'read', resource: { type: 'self', ownerId: 2 }, allowed: false },
  { name: 'self 删他人', subject: member, action: 'delete', resource: { type: 'self', ownerId: 2 }, allowed: false },
  // 审计
  { name: '本人读自己审计', subject: member, action: 'read', resource: { type: 'audit', actorId: 1 }, allowed: true, layer: 'owner', scope: 'self' },
  { name: '本人读他人审计', subject: member, action: 'read', resource: { type: 'audit', actorId: 2 }, allowed: false },
  { name: '本人读系统审计', subject: member, action: 'read', resource: { type: 'audit', actorId: null }, allowed: false },
  { name: '本人导出审计', subject: member, action: 'export', resource: { type: 'audit', actorId: 1 }, allowed: false },
  { name: '本人校验审计', subject: member, action: 'verify', resource: { type: 'audit', actorId: 1 }, allowed: false },
  // 全局控制台
  { name: '普通用户管理控制台', subject: member, action: 'read', resource: { type: 'global' }, allowed: false },
  { name: '普通用户管理写', subject: member, action: 'manage', resource: { type: 'global' }, allowed: false },
  // 组织：成员只读，负责人可管理，陌生人拒绝
  { name: 'org 成员读单元', subject: member, action: 'read', resource: { type: 'org', unitId: 30 }, allowed: true, layer: 'org', scope: 'org' },
  { name: 'org 成员管理单元', subject: member, action: 'manage', resource: { type: 'org', unitId: 30 }, allowed: false },
  { name: 'org 负责人读单元', subject: owner, action: 'read', resource: { type: 'org', unitId: 30 }, allowed: true, layer: 'org' },
  { name: 'org 负责人管理成员', subject: owner, action: 'manage', resource: { type: 'org', unitId: 30 }, allowed: true, layer: 'org' },
  { name: 'org 祖先负责人管理子树', subject: { id: 4, roleId: 2 }, action: 'manage', resource: { type: 'org', unitId: 30 }, allowed: true, layer: 'org' },
  { name: 'org 陌生人读单元', subject: outsider, action: 'read', resource: { type: 'org', unitId: 30 }, allowed: false },
  { name: 'admin 任意单元', subject: admin, action: 'manage', resource: { type: 'org', unitId: 99 }, allowed: true, layer: 'global' },
]

describe('authorize matrix', () => {
  it.each(CASES)('$name', ({ subject, action, resource, allowed, layer, scope }) => {
    const decision = authorize(lookups, subject, action, resource)
    expect(decision.allowed).toBe(allowed)
    if (!allowed) {
      expect(decision.scope).toBeNull()
      expect(decision.layer).toBe('none')
      expect(['unauthenticated', 'insufficient_role', 'not_member']).toContain(decision.reason)
    } else if (layer !== undefined) {
      expect(decision.layer).toBe(layer)
    }
    if (allowed && scope !== undefined) expect(decision.scope).toBe(scope)
  })

  it('distinguishes not_member from insufficient_role', () => {
    expect(
      authorize(lookups, outsider, 'read', { type: 'project', projectId: 10 }).reason,
    ).toBe('not_member')
    expect(
      authorize(lookups, member, 'write', { type: 'project', projectId: 10 }).reason,
    ).toBe('insufficient_role')
    expect(
      authorize(lookups, outsider, 'read', { type: 'org', unitId: 30 }).reason,
    ).toBe('not_member')
    expect(
      authorize(lookups, member, 'manage', { type: 'org', unitId: 30 }).reason,
    ).toBe('insufficient_role')
  })
})
