/**
 * 角色能力矩阵夹具：6 个代表性角色 profile（角色树 + 解析结果 + patch 期望）。
 *
 * 共享包与网关两侧的矩阵测试共用这一份数据：
 * - `packages/shared/test/capability-matrix.spec.ts` 验证 `resolveCapabilities`
 *   的继承/覆盖/数组替换行为与 `expectedResolved` 一致；
 * - `apps/gateway/test/role-capability-matrix.spec.ts` 把同一份解析结果交给
 *   `buildRolePatch`，验证关键行与 `expectedPatch` 一致。
 *
 * 夹具只描述「期望」，不复制产品实现：`expectedResolved` 是角色树按
 * 最近祖先优先合并后的完整能力模板；`expectedPatch.mustContain` /
 * `mustNotContain` 是 patch 文本里必须出现/绝不出现的关键行。
 */

import type { CapabilityTemplate, RoleKind, RoleWithCapabilities } from '../../src/index'

export interface CapabilityMatrixPatchExpectation {
  /** patch 文本里必须逐字出现的行（含缩进，用 \n 连接的多行片段也合法）。 */
  mustContain: string[]
  /** patch 文本里绝不出现的行/名字（负例与禁忌项）。 */
  mustNotContain: string[]
}

export interface CapabilityMatrixProfile {
  name: string
  /** 角色树；`roleId` 指向要解析的叶子角色。 */
  roles: RoleWithCapabilities[]
  roleId: number
  /** `resolveCapabilities(roles, roleId)` 的精确期望值。 */
  expectedResolved: CapabilityTemplate
  /** `buildRolePatch` 的期望；`null` 表示该角色没有任何可施加字段。 */
  expectedPatch: CapabilityMatrixPatchExpectation | null
}

const at = (level: number, text: string): string => `${' '.repeat(level)}${text}`
const lines = (...items: string[]): string => items.join('\n')

/** plugin-manager 系四行：只有 pluginInstall === true 时不禁用。 */
export const PLUGIN_MANAGER_IDS = [
  'plugin-manager',
  'tool-plugin-manager',
  'ui-plugin-manager',
  'ui-settings-plugins',
] as const

const PLUGIN_MANAGER_DISABLED_LINES = PLUGIN_MANAGER_IDS.map((id) =>
  lines(`- id: ${id}`, '  disabled: true'),
)

function role(
  id: number,
  parentId: number | null,
  name: string,
  kind: RoleKind,
  capabilities: CapabilityTemplate,
): RoleWithCapabilities {
  return { id, parentId, name, kind, approverRoleId: parentId, capabilities }
}

export const capabilityMatrixProfiles: CapabilityMatrixProfile[] = [
  {
    // 管理类角色只有 skills：resolve 只返回 skills，buildRolePatch 必须返回 null。
    name: 'skills-only-admin',
    roles: [
      role(100, null, '管理员', 'admin', {}),
      role(101, 100, '技能管理员', 'admin', {
        skills: [
          'enterprise-lifecycle',
          'enterprise-code-scan',
          'enterprise-deploy',
          'enterprise-ticket',
          'enterprise-launch-merge',
        ],
      }),
    ],
    roleId: 101,
    expectedResolved: {
      skills: [
        'enterprise-lifecycle',
        'enterprise-code-scan',
        'enterprise-deploy',
        'enterprise-ticket',
        'enterprise-launch-merge',
      ],
    },
    expectedPatch: null,
  },
  {
    // 只读审计：模板写 ask，但网关必须强制 never，并禁用权限预设选择器。
    name: 'read-only-auditor',
    roles: [
      role(200, null, '审计类目', 'category', {
        sandboxMode: 'read-only',
        approvalPolicy: 'ask',
      }),
      role(201, 200, '只读审计员', 'subrole', {
        tools: ['read'],
      }),
    ],
    roleId: 201,
    expectedResolved: {
      sandboxMode: 'read-only',
      approvalPolicy: 'ask',
      tools: ['read'],
    },
    expectedPatch: {
      mustContain: [
        lines(
          '- id: sandbox-policy',
          '  config:',
          '    mode: "read-only"',
          '    workspaceRoot: "/home/artisan/workspace"',
        ),
        lines('- id: approval', '  config:', '    policy: "never"'),
        lines('- id: ui-permission', '  disabled: true'),
        lines('- id: ui-agent-preset', '  disabled: true'),
        ...PLUGIN_MANAGER_DISABLED_LINES,
        at(14, 'read: true'),
        at(14, 'write: false'),
        at(14, 'edit: false'),
      ],
      mustNotContain: [
        'policy: "ask"',
        '@deepseek-ai/dsh-tool-bash',
        '@deepseek-ai/dsh-tool-fs-search',
        '@deepseek-ai/dsh-tool-web',
        '- id: delegation',
      ],
    },
  },
  {
    // 产品写作：可写工作区、保留 ask 审批、无 bash/检索/子代理、可联网。
    name: 'product-writer',
    roles: [
      role(300, null, '产品类目', 'category', {
        sandboxMode: 'workspace-write',
        approvalPolicy: 'ask',
        shell: false,
        webAccess: true,
      }),
      role(301, 300, '产品写作用户', 'subrole', {
        tools: ['read', 'write', 'edit'],
        subagents: false,
        pluginInstall: false,
      }),
    ],
    roleId: 301,
    expectedResolved: {
      sandboxMode: 'workspace-write',
      approvalPolicy: 'ask',
      shell: false,
      webAccess: true,
      tools: ['read', 'write', 'edit'],
      subagents: false,
      pluginInstall: false,
    },
    expectedPatch: {
      mustContain: [
        lines(
          '- id: sandbox-policy',
          '  config:',
          '    mode: "workspace-write"',
          '    workspaceRoot: "/home/artisan/workspace"',
        ),
        lines('- id: approval', '  config:', '    policy: "ask"'),
        lines('- id: ui-agent-preset', '  disabled: true'),
        ...PLUGIN_MANAGER_DISABLED_LINES,
        at(14, 'read: true'),
        at(14, 'write: true'),
        at(14, 'edit: true'),
        '@deepseek-ai/dsh-tool-web',
      ],
      mustNotContain: [
        '- id: ui-permission',
        '@deepseek-ai/dsh-tool-bash',
        '@deepseek-ai/dsh-tool-fs-search',
        '- id: delegation',
      ],
    },
  },
  {
    // 开发：完全访问、never 审批、bash/检索/子代理全开，三类已支持 MCP 全挂。
    name: 'developer',
    roles: [
      role(400, null, '开发类目', 'category', {
        sandboxMode: 'danger-full-access',
        approvalPolicy: 'never',
        shell: true,
      }),
      role(401, 400, '后端开发', 'subrole', {
        tools: ['bash', 'grep', 'read', 'glob'],
        subagents: true,
        mcpServers: ['enterprise-gitlab', 'enterprise-oag', 'enterprise-ops'],
      }),
    ],
    roleId: 401,
    expectedResolved: {
      sandboxMode: 'danger-full-access',
      approvalPolicy: 'never',
      shell: true,
      tools: ['bash', 'grep', 'read', 'glob'],
      subagents: true,
      mcpServers: ['enterprise-gitlab', 'enterprise-oag', 'enterprise-ops'],
    },
    expectedPatch: {
      mustContain: [
        lines(
          '- id: sandbox-policy',
          '  config:',
          '    mode: "danger-full-access"',
          '    workspaceRoot: "/home/artisan/workspace"',
        ),
        lines('- id: approval', '  config:', '    policy: "never"'),
        '@deepseek-ai/dsh-tool-bash',
        '@deepseek-ai/dsh-tool-fs-search',
        '- id: delegation',
        // 精确到 id + name 两行：`@deepseek-ai/dsh-tool-subagent` 是
        // `…-control` 的子串，单独断言包名会被 control 行满足。
        lines(
          at(14, '- id: tool-subagent'),
          at(16, 'name: "@deepseek-ai/dsh-tool-subagent"'),
        ),
        '- id: mcp-enterprise-gitlab',
        '        serverName: "enterprise-gitlab"',
        '- id: mcp-enterprise-oag',
        '        serverName: "enterprise-oag"',
        '- id: mcp-enterprise-ops',
        '        serverName: "enterprise-ops"',
        lines('- id: ui-agent-preset', '  disabled: true'),
        ...PLUGIN_MANAGER_DISABLED_LINES,
      ],
      mustNotContain: ['- id: ui-permission', '@deepseek-ai/dsh-tool-web'],
    },
  },
  {
    // 发布角色同样只有 skills：patch 必须为 null。
    name: 'release-skills-only',
    roles: [
      role(500, null, '发布类目', 'category', {}),
      role(501, 500, '发布技能用户', 'subrole', {
        skills: ['enterprise-deploy', 'enterprise-ticket', 'enterprise-launch-merge'],
      }),
    ],
    roleId: 501,
    expectedResolved: {
      skills: ['enterprise-deploy', 'enterprise-ticket', 'enterprise-launch-merge'],
    },
    expectedPatch: null,
  },
  {
    // 插件安装全开 + 完全访问；MCP 列表混入不支持的 enterprise-mail（负例）。
    name: 'danger-full-plugin',
    roles: [
      role(600, null, '插件类目', 'category', {
        pluginInstall: true,
        sandboxMode: 'danger-full-access',
        mcpServers: ['enterprise-gitlab', 'enterprise-mail', 'enterprise-ops'],
      }),
      role(601, 600, '插件全开用户', 'subrole', {}),
    ],
    roleId: 601,
    expectedResolved: {
      pluginInstall: true,
      sandboxMode: 'danger-full-access',
      mcpServers: ['enterprise-gitlab', 'enterprise-mail', 'enterprise-ops'],
    },
    expectedPatch: {
      mustContain: [
        lines(
          '- id: sandbox-policy',
          '  config:',
          '    mode: "danger-full-access"',
          '    workspaceRoot: "/home/artisan/workspace"',
        ),
        // 未声明 approvalPolicy 时回落 ask（非只读角色）。
        lines('- id: approval', '  config:', '    policy: "ask"'),
        '- id: mcp-enterprise-gitlab',
        '        serverName: "enterprise-gitlab"',
        '- id: mcp-enterprise-ops',
        '        serverName: "enterprise-ops"',
        lines('- id: ui-agent-preset', '  disabled: true'),
      ],
      mustNotContain: [
        ...PLUGIN_MANAGER_DISABLED_LINES,
        'enterprise-mail',
        '- id: mcp-enterprise-oag',
        '- id: ui-permission',
        '@deepseek-ai/dsh-tool-bash',
        '@deepseek-ai/dsh-tool-fs-search',
        '@deepseek-ai/dsh-tool-web',
        '- id: delegation',
      ],
    },
  },
]
