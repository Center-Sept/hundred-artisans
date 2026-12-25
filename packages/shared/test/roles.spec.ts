import { expect, test } from 'vitest'
import { RoleTreeError, assertValidApprover, resolveCapabilities } from '../src/index'
import type { Role, RoleWithCapabilities } from '../src/index'

const roles: RoleWithCapabilities[] = [
  { id: 1, parentId: null, name: '开发', kind: 'category', approverRoleId: null,
    capabilities: { tools: ['bash'], sandboxMode: 'workspace-write', shell: true, mcpServers: ['a', 'b'] } },
  { id: 2, parentId: 1, name: '开发经理', kind: 'subrole', approverRoleId: null,
    capabilities: { tools: ['bash', 'git'], mcpServers: ['a'] } },
  { id: 3, parentId: 2, name: '后端开发', kind: 'subrole', approverRoleId: 2,
    capabilities: { skills: ['java'] } }
]

test('inherits missing fields from nearest ancestor and replaces arrays', () => {
  const caps = resolveCapabilities(roles, 3)
  expect(caps.sandboxMode).toBe('workspace-write')
  expect(caps.shell).toBe(true)
  expect(caps.tools).toEqual(['bash', 'git'])      // 来自 id=2，整体替换
  expect(caps.mcpServers).toEqual(['a'])           // 来自 id=2，整体替换
  expect(caps.skills).toEqual(['java'])
})

test('rejects cycle and missing parent', () => {
  const cyclic: RoleWithCapabilities[] = [
    { id: 1, parentId: 2, name: 'a', kind: 'subrole', approverRoleId: null, capabilities: {} },
    { id: 2, parentId: 1, name: 'b', kind: 'subrole', approverRoleId: null, capabilities: {} }
  ]
  expect(() => resolveCapabilities(cyclic, 1)).toThrowError(RoleTreeError)
  const orphan: RoleWithCapabilities[] = [
    { id: 1, parentId: 99, name: 'a', kind: 'subrole', approverRoleId: null, capabilities: {} }
  ]
  expect(() => resolveCapabilities(orphan, 1)).toThrowError(/missing-parent/)
})

test('approver must be an ancestor and not self', () => {
  const flat: Role[] = [
    { id: 1, parentId: null, name: '开发', kind: 'category', approverRoleId: null },
    { id: 2, parentId: 1, name: '后端', kind: 'subrole', approverRoleId: null }
  ]
  expect(() => assertValidApprover(flat, 2, 1)).not.toThrow()
  expect(() => assertValidApprover(flat, 2, 2)).toThrowError(/self/)
  expect(() => assertValidApprover(flat, 2, null)).not.toThrow() // null = 回落管理员
})
