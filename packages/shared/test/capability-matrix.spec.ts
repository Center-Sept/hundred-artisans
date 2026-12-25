/**
 * `resolveCapabilities` 的能力矩阵测试。
 *
 * 覆盖 `CapabilityTemplate` 全部 11 个字段的继承规则：
 * - 父值继承：后代不写该字段时沿用最近祖先的值；
 * - 子值覆盖 + 三层链最深祖先优先：根 → 中间 → 叶子，最近叶子上的定义胜出；
 * - 数组整体替换，绝不拼接；
 * - 子级显式 `undefined` 不擦除父值（与「字段未配置」等价）。
 *
 * 同时用 `fixtures/capability-matrix.ts` 的 6 个 profile 校验整棵角色树的解析结果。
 */

import { describe, expect, test } from 'vitest'
import { resolveCapabilities } from '../src/index'
import type { CapabilityTemplate, RoleKind, RoleWithCapabilities } from '../src/index'
import { capabilityMatrixProfiles } from './fixtures/capability-matrix'

function role(
  id: number,
  parentId: number | null,
  capabilities: CapabilityTemplate,
  kind: RoleKind = 'subrole',
): RoleWithCapabilities {
  return { id, parentId, name: `role-${id}`, kind, approverRoleId: parentId, capabilities }
}

/** 用动态字段名构造只含一个字段的能力模板。 */
function withField(field: keyof CapabilityTemplate, value: unknown): CapabilityTemplate {
  return { [field]: value } as CapabilityTemplate
}

interface FieldCase {
  field: keyof CapabilityTemplate
  rootValue: unknown
  middleValue: unknown
  leafValue: unknown
}

/** 11 个字段各取一组互不相同的值，数组值特意设计成有交集，便于发现「拼接」实现。 */
const FIELD_MATRIX: FieldCase[] = [
  {
    field: 'tools',
    rootValue: ['read'],
    middleValue: ['read', 'write'],
    leafValue: ['bash', 'grep'],
  },
  {
    field: 'mcpServers',
    rootValue: ['enterprise-gitlab'],
    middleValue: ['enterprise-gitlab', 'enterprise-oag'],
    leafValue: ['enterprise-ops'],
  },
  {
    field: 'skills',
    rootValue: ['enterprise-lifecycle'],
    middleValue: ['enterprise-lifecycle', 'enterprise-deploy'],
    leafValue: ['enterprise-ticket'],
  },
  {
    field: 'sandboxMode',
    rootValue: 'read-only',
    middleValue: 'workspace-write',
    leafValue: 'danger-full-access',
  },
  {
    field: 'approvalPolicy',
    rootValue: 'ask',
    middleValue: 'never',
    leafValue: 'ask',
  },
  {
    field: 'pluginInstall',
    rootValue: false,
    middleValue: true,
    leafValue: false,
  },
  {
    field: 'webAccess',
    rootValue: false,
    middleValue: true,
    leafValue: false,
  },
  {
    field: 'subagents',
    rootValue: false,
    middleValue: true,
    leafValue: false,
  },
  {
    field: 'shell',
    rootValue: false,
    middleValue: true,
    leafValue: false,
  },
  {
    field: 'networkEgress',
    rootValue: ['10.0.0.0/8'],
    middleValue: ['10.0.0.0/8', '192.168.0.0/16'],
    leafValue: ['172.16.0.0/12'],
  },
  {
    field: 'approvalRules',
    rootValue: ['rule-root'],
    middleValue: ['rule-middle'],
    leafValue: ['rule-leaf'],
  },
]

describe('resolveCapabilities — profile fixtures', () => {
  for (const profile of capabilityMatrixProfiles) {
    test(`${profile.name}: resolves the role tree to the expected template`, () => {
      expect(resolveCapabilities(profile.roles, profile.roleId)).toEqual(profile.expectedResolved)
    })
  }
})

/** 编译期兜底：CapabilityTemplate 新增字段时这里会因缺 key 而 tsc 失败。 */
const ALL_CAPABILITY_FIELDS = {
  tools: true,
  mcpServers: true,
  skills: true,
  sandboxMode: true,
  approvalPolicy: true,
  pluginInstall: true,
  webAccess: true,
  subagents: true,
  shell: true,
  networkEgress: true,
  approvalRules: true,
} satisfies Record<keyof CapabilityTemplate, true>

describe('CapabilityTemplate field inheritance matrix', () => {
  test('the matrix covers every CapabilityTemplate field', () => {
    const covered = new Set(FIELD_MATRIX.map((item) => item.field))
    const expected = Object.keys(ALL_CAPABILITY_FIELDS) as Array<keyof CapabilityTemplate>

    expect(covered.size).toBe(expected.length)
    expect([...covered].sort()).toEqual([...expected].sort())
  })

  for (const { field, rootValue, middleValue, leafValue } of FIELD_MATRIX) {
    test(`${field}: parent value is inherited when descendants leave the field undefined`, () => {
      const roles = [
        role(1, null, withField(field, rootValue), 'category'),
        role(2, 1, {}),
        role(3, 2, {}),
      ]

      const resolved = resolveCapabilities(roles, 3)

      expect(resolved[field]).toEqual(rootValue)
      // 整棵树只声明了一个字段，解析结果也只应包含它。
      expect(Object.keys(resolved)).toEqual([field])
    })

    test(`${field}: the deepest ancestor wins (middle overrides root)`, () => {
      const roles = [
        role(1, null, withField(field, rootValue), 'category'),
        role(2, 1, withField(field, middleValue), 'subrole'),
        role(3, 2, {}),
      ]

      expect(resolveCapabilities(roles, 3)[field]).toEqual(middleValue)
    })

    test(`${field}: the leaf overrides the middle; arrays are replaced wholesale`, () => {
      const roles = [
        role(1, null, withField(field, rootValue), 'category'),
        role(2, 1, withField(field, middleValue), 'subrole'),
        role(3, 2, withField(field, leafValue), 'subrole'),
      ]

      // toEqual 已隐含「不是拼接」：拼接结果会带上祖先的元素。
      expect(resolveCapabilities(roles, 3)[field]).toEqual(leafValue)
    })
  }

  test('an explicitly undefined field on a child never erases the inherited value', () => {
    for (const { field, rootValue } of FIELD_MATRIX) {
      const roles = [
        role(1, null, withField(field, rootValue), 'category'),
        role(2, 1, withField(field, undefined), 'subrole'),
        role(3, 2, withField(field, undefined), 'subrole'),
      ]

      expect(resolveCapabilities(roles, 3)[field]).toEqual(rootValue)
    }
  })

  test('an empty array explicitly clears the inherited array instead of falling back', () => {
    const roles = [
      role(1, null, { skills: ['enterprise-lifecycle'], tools: ['read', 'bash'] }, 'category'),
      role(2, 1, { skills: [], tools: [] }, 'subrole'),
    ]

    // `[]` 是已定义的值：不能被当作「未配置」而继续继承父级授权。
    expect(resolveCapabilities(roles, 2)).toEqual({ skills: [], tools: [] })
  })

  test('field write order does not affect the resolved capabilities', () => {
    // 同一棵三层角色树，只改变 capabilities 对象的字段书写顺序，结果必须一致。
    const first = [
      role(1, null, { tools: ['read'], shell: true }, 'category'),
      role(2, 1, { shell: false, sandboxMode: 'workspace-write' }, 'subrole'),
      role(3, 2, { approvalPolicy: 'never', tools: ['bash'] }, 'subrole'),
    ]
    const second = [
      role(1, null, { shell: true, tools: ['read'] }, 'category'),
      role(2, 1, { sandboxMode: 'workspace-write', shell: false }, 'subrole'),
      role(3, 2, { tools: ['bash'], approvalPolicy: 'never' }, 'subrole'),
    ]
    const expected = {
      tools: ['bash'],
      shell: false,
      sandboxMode: 'workspace-write',
      approvalPolicy: 'never',
    }

    expect(resolveCapabilities(first, 3)).toEqual(expected)
    expect(resolveCapabilities(second, 3)).toEqual(expected)
  })
})
