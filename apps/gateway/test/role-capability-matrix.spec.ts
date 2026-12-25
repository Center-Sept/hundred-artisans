/**
 * 角色能力矩阵 → `buildRolePatch` / `capabilitiesFingerprint` 的契约测试。
 *
 * 数据来自 `packages/shared/test/fixtures/capability-matrix.ts`：对 6 个 profile 先走
 * `resolveCapabilities`（与网关真实调用一致），再交给 `buildRolePatch`，断言：
 * - 每个 profile 的关键行（sandbox + workspaceRoot、approval、工具行、插件/权限 UI 行）；
 * - MCP 只输出受支持 server，按 enterprise-gitlab → enterprise-oag → enterprise-ops 固定顺序且去重；
 * - `capabilitiesFingerprint` 对同一 patch 稳定、对 MCP 顺序不敏感、对角色变化敏感。
 *
 * 生成结果是纯文本：这里只断言结构/行序/关键标量，不在本机解析 YAML。
 * 真实 dsh 解析由部署验证（`dsh --profile web --patch <file> --dump-config`）兜底。
 */

import { describe, expect, test, vi } from 'vitest'
import { resolveCapabilities } from '@hundred-artisans/shared'
import type { CapabilityTemplate } from '@hundred-artisans/shared'
import { capabilitiesFingerprint } from '../src/runtime/docker-runtime.js'
import { buildRolePatch } from '../src/runtime/role-patch.js'
import type { CapabilityMatrixProfile } from '../../../packages/shared/test/fixtures/capability-matrix.js'
import {
  PLUGIN_MANAGER_IDS,
  capabilityMatrixProfiles,
} from '../../../packages/shared/test/fixtures/capability-matrix.js'

const SUPPORTED_MCP = ['enterprise-gitlab', 'enterprise-oag', 'enterprise-ops'] as const

/** 与网关运行路径一致：先解析角色树，再生成 patch。 */
function buildFor(profile: CapabilityMatrixProfile): string | null {
  return buildRolePatch({
    capabilities: resolveCapabilities(profile.roles, profile.roleId),
    roleId: profile.roleId,
    roleName: profile.name,
  })
}

function requirePatch(profile: CapabilityMatrixProfile): string {
  const yaml = buildFor(profile)
  expect(yaml, `${profile.name} should produce a patch`).not.toBeNull()
  return yaml!
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

const PATCHED_PROFILES = capabilityMatrixProfiles.filter(
  (profile) => profile.expectedPatch !== null,
)

describe('buildRolePatch — capability matrix', () => {
  // 这条必须最先跑：warnOnce 是进程级去重，后面的 profile 用例会再次带上 enterprise-mail。
  // 同时取一份全新的模块实例，避免 `--sequence.shuffle` / `--no-isolate` 下同一 worker
  // 里别的文件先消耗掉告警，让「只告警一次」的断言变成顺序依赖。
  test('unsupported MCP names warn once, are never printed, and never reach the patch', async () => {
    await vi.resetModules()
    const { buildRolePatch: buildFresh } = await import('../src/runtime/role-patch.js')

    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const first = buildFresh({
        capabilities: { mcpServers: ['enterprise-mail'], sandboxMode: 'read-only' },
        roleId: 7,
      })
      expect(first).not.toBeNull()
      expect(first).not.toContain('enterprise-mail')
      expect(first).not.toContain('dsh-mcp-client')

      // 第二次仍带不支持的名字：不得重复告警。
      const second = buildFresh({
        capabilities: { mcpServers: ['enterprise-mail'] },
        roleId: 8,
      })
      expect(second).toBeNull()

      const messages = spy.mock.calls.map((call) => String(call[0])).join('')
      expect(messages.match(/capability_mcp_servers_unsupported/g)).toHaveLength(1)
      expect(messages).not.toContain('enterprise-mail')

      // 本文件其余用例用的是顶部静态导入的实例，它的 warned 集合与 fresh 实例独立。
      // 在这里顺手消耗掉，避免后面的 profile 用例把同一条固定告警打进测试输出。
      buildRolePatch({ capabilities: { mcpServers: ['enterprise-mail'] }, roleId: 9 })
    } finally {
      spy.mockRestore()
    }
  })

  for (const profile of capabilityMatrixProfiles) {
    test(`${profile.name}: resolves to the fixture's expected capabilities`, () => {
      expect(resolveCapabilities(profile.roles, profile.roleId)).toEqual(profile.expectedResolved)
    })

    test(`${profile.name}: ${
      profile.expectedPatch === null ? 'has no enforceable field and yields no patch' : 'emits the expected key rows'
    }`, () => {
      const capabilities = resolveCapabilities(profile.roles, profile.roleId)
      const yaml = buildRolePatch({
        capabilities,
        roleId: profile.roleId,
        roleName: profile.name,
      })

      if (profile.expectedPatch === null) {
        expect(yaml).toBeNull()
        return
      }

      expect(yaml).not.toBeNull()
      for (const expected of profile.expectedPatch.mustContain) {
        expect(yaml!, `must contain ${JSON.stringify(expected)}`).toContain(expected)
      }
      for (const forbidden of profile.expectedPatch.mustNotContain) {
        expect(yaml!, `must not contain ${JSON.stringify(forbidden)}`).not.toContain(forbidden)
      }
    })
  }
})

describe('buildRolePatch — per-profile row invariants', () => {
  test('the fixture contains both patchable and skills-only profiles', () => {
    expect(PATCHED_PROFILES.length).toBeGreaterThan(0)
    expect(capabilityMatrixProfiles.some((profile) => profile.expectedPatch === null)).toBe(true)
  })

  test('sandbox-policy restates workspaceRoot for every role that sets a mode', () => {
    for (const profile of PATCHED_PROFILES) {
      const { sandboxMode } = profile.expectedResolved
      if (sandboxMode === undefined) continue
      const yaml = requirePatch(profile)
      expect(yaml, profile.name).toContain(`    mode: ${JSON.stringify(sandboxMode)}`)
      expect(yaml, profile.name).toContain('    workspaceRoot: "/home/artisan/workspace"')
    }
  })

  test('approval policy is forced to never for read-only roles and otherwise follows the template', () => {
    for (const profile of PATCHED_PROFILES) {
      const { sandboxMode, approvalPolicy } = profile.expectedResolved
      const expected = sandboxMode === 'read-only' ? 'never' : (approvalPolicy ?? 'ask')
      expect(requirePatch(profile), profile.name).toContain(`    policy: ${JSON.stringify(expected)}`)
    }
  })

  test('ui-agent-preset is disabled for every patched role', () => {
    for (const profile of PATCHED_PROFILES) {
      expect(requirePatch(profile), profile.name).toContain('- id: ui-agent-preset\n  disabled: true')
    }
  })

  test('ui-permission is disabled only for read-only sandbox roles', () => {
    for (const profile of PATCHED_PROFILES) {
      const yaml = requirePatch(profile)
      const readOnly = profile.expectedResolved.sandboxMode === 'read-only'
      expect(yaml.includes('- id: ui-permission'), profile.name).toBe(readOnly)
      if (readOnly) {
        expect(yaml, profile.name).toContain('- id: ui-permission\n  disabled: true')
      }
    }
  })

  test('plugin-manager rows are disabled unless pluginInstall is true', () => {
    for (const profile of PATCHED_PROFILES) {
      const yaml = requirePatch(profile)
      const shouldDisable = profile.expectedResolved.pluginInstall !== true
      for (const id of PLUGIN_MANAGER_IDS) {
        const row = `- id: ${id}\n  disabled: true`
        expect(yaml.includes(row), `${profile.name}: ${id} disabled=${shouldDisable}`).toBe(shouldDisable)
      }
    }
  })

  test('tool face follows tools / shell / webAccess / subagents', () => {
    for (const profile of PATCHED_PROFILES) {
      const caps = profile.expectedResolved
      const yaml = requirePatch(profile)
      const toolSet = new Set(caps.tools ?? ['read'])

      expect(yaml.includes('@deepseek-ai/dsh-tool-bash'), profile.name).toBe(
        caps.shell === true || toolSet.has('bash'),
      )
      expect(yaml.includes('@deepseek-ai/dsh-tool-fs-search'), profile.name).toBe(
        toolSet.has('grep') || toolSet.has('glob'),
      )
      expect(yaml.includes('@deepseek-ai/dsh-tool-web'), profile.name).toBe(caps.webAccess === true)
      expect(yaml.includes('- id: delegation'), profile.name).toBe(caps.subagents === true)

      for (const tool of ['read', 'write', 'edit'] as const) {
        expect(yaml, `${profile.name}: tool-fs.${tool}`).toContain(
          `${' '.repeat(14)}${tool}: ${toolSet.has(tool)}`,
        )
      }
      // readImage 必须跟随 read：没有 read 的角色不能被单独放宽读图能力。
      expect(yaml, `${profile.name}: tool-fs.readImage`).toContain(
        `${' '.repeat(14)}readImage: ${toolSet.has('read')}`,
      )
    }
  })
})

describe('buildRolePatch — tool face edge cases', () => {
  test('sandbox-policy is omitted when the template does not set a sandbox mode', () => {
    const yaml = buildRolePatch({ capabilities: { tools: ['read'] }, roleId: 3 })
    expect(yaml).not.toBeNull()
    expect(yaml).not.toContain('- id: sandbox-policy')
    expect(yaml).not.toContain('undefined')
  })

  test('bash is mounted from tools alone, without shell: true', () => {
    const yaml = buildRolePatch({ capabilities: { tools: ['bash'] }, roleId: 4 })
    expect(yaml).not.toBeNull()
    expect(yaml).toContain('@deepseek-ai/dsh-tool-bash')
    expect(yaml).toContain(`${' '.repeat(14)}read: false`)
  })

  test('fs-search is mounted for grep or glob independently', () => {
    for (const tool of ['grep', 'glob'] as const) {
      const yaml = buildRolePatch({ capabilities: { tools: ['read', tool] }, roleId: 5 })
      expect(yaml, tool).not.toBeNull()
      expect(yaml, tool).toContain('@deepseek-ai/dsh-tool-fs-search')
    }

    const withoutSearch = buildRolePatch({ capabilities: { tools: ['read'] }, roleId: 5 })
    expect(withoutSearch).not.toBeNull()
    expect(withoutSearch).not.toContain('@deepseek-ai/dsh-tool-fs-search')
  })
})

describe('buildRolePatch — MCP rows', () => {
  test('renders only supported servers once each, in canonical order', () => {
    for (const profile of PATCHED_PROFILES) {
      const yaml = requirePatch(profile)
      const requested = profile.expectedResolved.mcpServers ?? []

      expect(yaml, profile.name).not.toContain('enterprise-mail')

      for (const name of SUPPORTED_MCP) {
        const expected = requested.includes(name) ? 1 : 0
        expect(occurrences(yaml, `- id: mcp-${name}`), `${profile.name}: ${name}`).toBe(expected)
      }

      const positions = SUPPORTED_MCP.map((name) => yaml.indexOf(`- id: mcp-${name}`)).filter(
        (index) => index >= 0,
      )
      expect(positions, profile.name).toEqual([...positions].sort((a, b) => a - b))
    }
  })

  test('duplicate template names collapse to one row each and keep canonical order', () => {
    const yaml = buildRolePatch({
      capabilities: {
        sandboxMode: 'workspace-write',
        mcpServers: ['enterprise-ops', 'enterprise-gitlab', 'enterprise-ops', 'enterprise-gitlab'],
      },
      roleId: 7,
    })
    expect(yaml).not.toBeNull()

    expect(occurrences(yaml!, '- id: mcp-enterprise-gitlab')).toBe(1)
    expect(occurrences(yaml!, '- id: mcp-enterprise-ops')).toBe(1)
    expect(yaml).not.toContain('mcp-enterprise-oag')
    expect(yaml!.indexOf('mcp-enterprise-gitlab')).toBeLessThan(yaml!.indexOf('mcp-enterprise-ops'))
  })
})

describe('capabilitiesFingerprint — stability', () => {
  const baseCapabilities: CapabilityTemplate = {
    sandboxMode: 'workspace-write',
    approvalPolicy: 'ask',
    tools: ['read', 'write'],
    mcpServers: ['enterprise-gitlab', 'enterprise-oag', 'enterprise-ops'],
  }

  function buildYaml(
    capabilities: CapabilityTemplate,
    roleId = 42,
    roleName = 'writer',
  ): string {
    const yaml = buildRolePatch({ capabilities, roleId, roleName })
    expect(yaml).not.toBeNull()
    return yaml!
  }

  test('same input yields the same patch text and the same 16-hex fingerprint', () => {
    const first = buildYaml(baseCapabilities)
    const second = buildYaml(baseCapabilities)

    expect(second).toBe(first)
    const fingerprint = capabilitiesFingerprint(first)
    expect(fingerprint).toBe(capabilitiesFingerprint(second))
    expect(fingerprint).toMatch(/^[0-9a-f]{16}$/)
  })

  test('mcpServers order does not change the patch or the fingerprint', () => {
    const reordered = buildYaml({
      ...baseCapabilities,
      mcpServers: ['enterprise-ops', 'enterprise-gitlab', 'enterprise-oag'],
    })

    expect(reordered).toBe(buildYaml(baseCapabilities))
    expect(capabilitiesFingerprint(reordered)).toBe(capabilitiesFingerprint(buildYaml(baseCapabilities)))
  })

  test('sandboxMode, roleId and roleName changes all change the fingerprint', () => {
    const base = capabilitiesFingerprint(buildYaml(baseCapabilities))

    const sandboxChanged = capabilitiesFingerprint(
      buildYaml({ ...baseCapabilities, sandboxMode: 'danger-full-access' }),
    )
    const roleIdChanged = capabilitiesFingerprint(buildYaml(baseCapabilities, 43))
    const roleNameChanged = capabilitiesFingerprint(buildYaml(baseCapabilities, 42, 'writer-2'))

    expect(sandboxChanged).not.toBe(base)
    expect(roleIdChanged).not.toBe(base)
    expect(roleNameChanged).not.toBe(base)
  })

  test('undefined and empty patch text both fingerprint to the empty string', () => {
    expect(capabilitiesFingerprint(undefined)).toBe('')
    expect(capabilitiesFingerprint('')).toBe('')
  })

  test('skills-only profiles produce no patch, so their fingerprint is empty', () => {
    const skillsOnlyProfiles = capabilityMatrixProfiles.filter(
      (profile) => profile.expectedPatch === null,
    )
    expect(skillsOnlyProfiles.length).toBeGreaterThan(0)

    for (const profile of skillsOnlyProfiles) {
      expect(buildFor(profile), profile.name).toBeNull()
      expect(capabilitiesFingerprint(buildFor(profile) ?? undefined), profile.name).toBe('')
    }
  })
})
