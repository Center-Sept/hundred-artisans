import { expect, test } from 'vitest'
import type { CapabilityTemplate, Role } from '../src/index'

test('domain types compile', () => {
  const caps: CapabilityTemplate = { sandboxMode: 'workspace-write' }
  const role: Role = { id: 1, parentId: null, name: '开发', kind: 'category', approverRoleId: null }
  expect(caps.sandboxMode).toBe('workspace-write')
  expect(role.kind).toBe('category')
})
