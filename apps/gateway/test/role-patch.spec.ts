/**
 * 角色能力 → dsh `--patch` YAML 的契约测试。
 *
 * 生成结果是纯文本：这里只断言结构/行序/关键标量，不在本机解析 YAML。
 * 真实 dsh 解析由部署验证（`dsh --profile web --patch <file> --dump-config`）兜底。
 */

import { describe, expect, test, vi } from 'vitest'
import type { CapabilityTemplate } from '@hundred-artisans/shared'
import { buildRolePatch } from '../src/runtime/role-patch.js'

function build(capabilities: CapabilityTemplate, roleId = 12, roleName?: string): string {
  const yaml = buildRolePatch({ capabilities, roleId, ...(roleName === undefined ? {} : { roleName }) })
  expect(yaml).not.toBeNull()
  return yaml!
}

function at(level: number, text: string): string {
  return `${' '.repeat(level)}${text}`
}

describe('buildRolePatch', () => {
  // 这条必须最先跑：warnOnce 是进程级去重，后面的用例会复用同一 key。
  test('unsupported MCP server names are ignored with one fixed warning and never named', () => {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const yaml = build({ mcpServers: ['enterprise-mail'], sandboxMode: 'read-only' }, 7)
      expect(yaml).not.toContain('enterprise-mail')
      expect(yaml).not.toContain('dsh-mcp-client')
      const messages = spy.mock.calls.map((call) => String(call[0])).join('')
      expect(messages).toContain('capability_mcp_servers_unsupported')
      expect(messages).not.toContain('enterprise-mail')
    } finally {
      spy.mockRestore()
    }
  })

  test('returns null when the template has no enforceable capability field (e.g. skills only)', () => {
    expect(buildRolePatch({ capabilities: { skills: ['alpha'] }, roleId: 12 })).toBeNull()
    // 全部不支持的 mcp server（以及 networkEgress/approvalRules）仍不能单独触发 patch。
    expect(
      buildRolePatch({
        capabilities: { mcpServers: ['enterprise-mail'], networkEgress: ['*.internal'], approvalRules: [] },
        roleId: 12,
      }),
    ).toBeNull()
  })

  test('enterprise-gitlab is injected as a host-level dsh-mcp-client insert', () => {
    const yaml = build({ mcpServers: ['enterprise-gitlab'] }, 9)

    expect(yaml).toContain('- insert:\n    - id: mcp-enterprise-gitlab')
    expect(yaml).toContain('      name: "@deepseek-ai/dsh-mcp-client"')
    expect(yaml).toContain('        serverName: "enterprise-gitlab"')
    expect(yaml).toContain('        transport: stdio')
    expect(yaml).toContain('        command: "node"')
    expect(yaml).toContain('        args: ["/opt/hundred-artisans/mcp/enterprise-gitlab.mjs"]')
    expect(yaml).toContain('          GITLAB_BASE_URL: "https://git.example.com"')
    expect(yaml).toContain('        cwd: "/home/artisan/workspace"')
    expect(yaml).toContain('        expandTemplates: true')
    expect(yaml).toContain('        failOnStartupError: false')
  })

  test('enterprise-oag is injected as a read-only python3 server reading the personal .oag-token', () => {
    const yaml = build({ mcpServers: ['enterprise-oag'], sandboxMode: 'workspace-write', tools: ['read'] }, 7)
    expect(yaml).toContain('- insert:\n    - id: mcp-enterprise-oag')
    expect(yaml).toContain('        serverName: "enterprise-oag"')
    expect(yaml).toContain('        command: "python3"')
    expect(yaml).toContain('        args: ["/opt/hundred-artisans/toolkit/mcp/oag_mcp.py"]')
    expect(yaml).toContain('          OAG_TOKEN_FILE: "/home/artisan/.oag-token"')
    expect(yaml).toContain('          OAG_ATTACH_ROOT: "/home/artisan/workspace"')
    // 写工具只在 ENTERPRISE_ALLOW_WRITE=1 时开放，租户内不下发这个变量。
    expect(yaml).not.toContain('ENTERPRISE_ALLOW_WRITE')
  })

  test('enterprise-ops is injected in read-only mode with kb/source/logq pointed at tenant paths', () => {
    const yaml = build({ mcpServers: ['enterprise-ops'] }, 7)
    expect(yaml).toContain('- insert:\n    - id: mcp-enterprise-ops')
    expect(yaml).toContain('        command: "python3"')
    expect(yaml).toContain('        args: ["/opt/hundred-artisans/toolkit/mcp/enterprise_ops_mcp.py"]')
    expect(yaml).toContain('          ENTERPRISE_MCP_READONLY: "1"')
    // 租户内禁止自定义探活目标，避免把内网端口扫描原语带进租户。
    expect(yaml).toContain('          ENTERPRISE_SVC_ALLOW_TARGETS: "0"')
    expect(yaml).toContain('          ENTERPRISE_KB_INDEX: "/opt/hundred-artisans/toolkit/mcp/kb_index.json"')
    expect(yaml).toContain('          ENTERPRISE_SRC_ROOT: "/home/artisan/workspace/enterprise"')
    expect(yaml).toContain('          ENTERPRISE_LOGQ_URL: "http://198.51.100.10:30991"')
  })

  test('MCP rows are emitted in canonical order regardless of template order', () => {
    const forward = build({ mcpServers: ['enterprise-gitlab', 'enterprise-oag', 'enterprise-ops'] }, 7)
    const reversed = build({ mcpServers: ['enterprise-ops', 'enterprise-oag', 'enterprise-gitlab'] }, 7)
    expect(forward).toBe(reversed)
    expect(forward.indexOf('mcp-enterprise-gitlab')).toBeLessThan(forward.indexOf('mcp-enterprise-oag'))
    expect(forward.indexOf('mcp-enterprise-oag')).toBeLessThan(forward.indexOf('mcp-enterprise-ops'))
  })

  test('MCP injection coexists with preset, sandbox and tool rows', () => {
    const yaml = build(
      {
        sandboxMode: 'workspace-write',
        approvalPolicy: 'ask',
        shell: true,
        tools: ['bash', 'read', 'write', 'edit'],
        mcpServers: ['enterprise-gitlab'],
      },
      5,
      '开发',
    )
    expect(yaml).toContain('default: "role-5"')
    expect(yaml).toContain('mode: "workspace-write"')
    expect(yaml).toContain('@deepseek-ai/dsh-tool-bash')
    expect(yaml).toContain('- insert:\n    - id: mcp-enterprise-gitlab')
    // 角色 preset insert 与 MCP insert 是各自独立的顶层项。
    expect(yaml).toContain('    - id: preset-role-5')
  })

  test('duplicate supported server names are rendered once', () => {
    const yaml = build({ mcpServers: ['enterprise-gitlab', 'enterprise-gitlab'] }, 9)
    expect(yaml.match(/mcp-enterprise-gitlab/g)).toHaveLength(1)
  })

  test('product role: read-only-ish tool face, standard preset disabled, no self-service escalation', () => {
    const yaml = build(
      {
        sandboxMode: 'workspace-write',
        approvalPolicy: 'ask',
        shell: false,
        webAccess: true,
        tools: ['read', 'write', 'edit'],
        subagents: false,
        pluginInstall: false,
      },
      12,
      '产品',
    )

    // 新会话默认进角色 preset，内置 preset 全部压制。
    expect(yaml).toContain('- id: agent-preset-registry')
    expect(yaml).toContain('    default: "role-12"')
    for (const id of ['preset-standard', 'preset-minimal', 'preset-ptc', 'preset-cordis']) {
      expect(yaml).toContain(`- id: ${id}\n  disabled: true`)
    }

    // sandbox 整行替换，必须重述 workspaceRoot。
    expect(yaml).toContain('- id: sandbox-policy\n  config:\n    mode: "workspace-write"\n    workspaceRoot: "/home/artisan/workspace"')
    expect(yaml).toContain('- id: approval\n  config:\n    policy: "ask"')

    // 权限预设选择器保留（可切到完全权限），换 preset/装插件入口仍关闭。
    expect(yaml).not.toContain('- id: ui-permission')
    expect(yaml).toContain('- id: ui-agent-preset\n  disabled: true')
    for (const id of ['plugin-manager', 'tool-plugin-manager', 'ui-plugin-manager', 'ui-settings-plugins']) {
      expect(yaml).toContain(`- id: ${id}\n  disabled: true`)
    }

    // 工具面：有读/写，无 bash / fs-search / subagent，有 web。
    expect(yaml).toContain(at(14, 'read: true'))
    expect(yaml).toContain(at(14, 'readImage: true'))
    expect(yaml).toContain(at(14, 'write: true'))
    expect(yaml).toContain(at(14, 'edit: true'))
    expect(yaml).toContain(at(14, 'applyPatch: false'))
    expect(yaml).not.toContain('@deepseek-ai/dsh-tool-bash')
    expect(yaml).not.toContain('@deepseek-ai/dsh-tool-fs-search')
    expect(yaml).not.toContain('- id: delegation')
    expect(yaml).toContain('@deepseek-ai/dsh-tool-web')

    // 角色 preset 的形状与显示名。
    expect(yaml).toContain('    - id: preset-role-12')
    expect(yaml).toContain('        id: "role-12"')
    expect(yaml).toContain('        name: "产品"')
    expect(yaml).toContain('        order: 1')
  })

  test('developer role: bash, fs search and delegation are mounted', () => {
    const yaml = build(
      {
        sandboxMode: 'danger-full-access',
        approvalPolicy: 'never',
        shell: true,
        subagents: true,
        tools: ['bash', 'grep', 'read', 'glob'],
        webAccess: false,
      },
      5,
      '后端开发',
    )

    expect(yaml).toContain('default: "role-5"')
    expect(yaml).toContain('mode: "danger-full-access"')
    expect(yaml).toContain('policy: "never"')
    expect(yaml).toContain('@deepseek-ai/dsh-tool-bash')
    expect(yaml).toContain('@deepseek-ai/dsh-tool-fs-search')
    expect(yaml).toContain('- id: delegation')
    expect(yaml).toContain('@deepseek-ai/dsh-tool-subagent')
    expect(yaml).toContain('@deepseek-ai/dsh-tool-workflow')
    expect(yaml).not.toContain('@deepseek-ai/dsh-tool-web')
  })

  test('read-only role with approvalPolicy never emits matching values and no undefined literals', () => {
    const yaml = build({ sandboxMode: 'read-only', approvalPolicy: 'never', tools: ['read'] }, 3, '只读')

    expect(yaml).toContain('    mode: "read-only"')
    expect(yaml).toContain('    workspaceRoot: "/home/artisan/workspace"')
    expect(yaml).toContain('    policy: "never"')
    expect(yaml).toContain(at(14, 'write: false'))
    expect(yaml).toContain(at(14, 'edit: false'))
    expect(yaml).not.toContain('@deepseek-ai/dsh-tool-bash')
    expect(yaml).not.toContain('@deepseek-ai/dsh-tool-fs-search')
    expect(yaml).not.toContain('undefined')
    expect(yaml).not.toContain('null')
  })

  test('read-only roles never get an approval path, even if the template asks for ask', () => {
    const yaml = build({ sandboxMode: 'read-only', approvalPolicy: 'ask', tools: ['read'] }, 3)
    expect(yaml).toContain('    policy: "never"')
    // 只读角色也不给权限预设选择器，避免自助升权。
    expect(yaml).toContain('- id: ui-permission\n  disabled: true')
  })

  test('approvalPolicy defaults to ask when the patch is generated for another field', () => {
    const yaml = build({ sandboxMode: 'workspace-write' }, 8)
    expect(yaml).toContain('    policy: "ask"')
  })

  test('pluginInstall true keeps the plugin manager rows enabled', () => {
    const yaml = build({ pluginInstall: true, sandboxMode: 'workspace-write' }, 9)
    expect(yaml).not.toContain('- id: plugin-manager\n  disabled: true')
    expect(yaml).not.toContain('- id: tool-plugin-manager\n  disabled: true')
    // 换 preset 仍然关闭；权限预设选择器不受插件安装开关影响。
    expect(yaml).not.toContain('- id: ui-permission')
    expect(yaml).toContain('- id: ui-agent-preset\n  disabled: true')
  })

  test('unknown tool names are ignored and never appear in the output', () => {
    const yaml = build({ tools: ['read', 'teleport', 'apply_patch'] }, 4)
    expect(yaml).not.toContain('teleport')
    expect(yaml).not.toContain('apply_patch')
    expect(yaml).toContain(at(14, 'read: true'))
  })

  test('output is deterministic for the same input', () => {
    const capabilities: CapabilityTemplate = {
      sandboxMode: 'workspace-write',
      approvalPolicy: 'ask',
      shell: true,
      webAccess: true,
      subagents: true,
      tools: ['read', 'write', 'edit', 'bash', 'grep', 'glob'],
      pluginInstall: false,
    }
    expect(buildRolePatch({ capabilities, roleId: 6, roleName: '开发' })).toBe(
      buildRolePatch({ capabilities, roleId: 6, roleName: '开发' }),
    )
  })

  test('role name is optional and falls back to a role-id label', () => {
    const yaml = build({ sandboxMode: 'read-only' }, 42)
    expect(yaml).toContain('        name: "角色 42"')
  })
})
