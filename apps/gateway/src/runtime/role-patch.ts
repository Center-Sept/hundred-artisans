/**
 * 角色能力 → dsh `--patch` YAML。
 *
 * dsh 的工具面由 agent preset 的 `plugins` 行决定，sandbox / approval 是 host 行的
 * config；本模块把 `CapabilityTemplate` 中能在 dsh 表达的部分生成一份固定行序的
 * 顶层 sequence 补丁，由入口脚本作为第二个 `--patch` 加载（后写覆盖模型 patch）。
 *
 * 不引入 YAML 依赖：字符串标量一律用 `JSON.stringify()`（JSON 双引号字符串是合法的
 * YAML 标量），避免转义与注入问题。preset 行结构照抄运行时镜像内的
 * `dsh-web-app/presets/standard.patch.yml`（0.2.2-rc.5），包名/行 id 已在该镜像核对。
 *
 * 本期 `mcpServers` 只认 `SUPPORTED_MCP_SERVERS` 里的 server（enterprise-gitlab / enterprise-oag /
 * enterprise-ops），其余名字忽略并写一条固定告警（不含名字）；`networkEgress` / `approvalRules`
 * 仍不映射。有值时只写一条固定告警（不含任何值），见 docs/runtime/known-limits.md。
 */

import type { ApprovalPolicy, CapabilityTemplate } from '@hundred-artisans/shared'

export interface RolePatchInput {
  capabilities: CapabilityTemplate
  roleId: number
  roleName?: string
}

/** 必须在覆盖 sandbox-policy 时重述：整行 config 替换，不写会回退成 process.cwd()。 */
const WORKSPACE_ROOT = '/home/artisan/workspace'

const UNMAPPED_FIELDS_WARNING =
  'gateway: role capability fields networkEgress/approvalRules are not enforced yet (capability_fields_unmapped)\n'
const UNKNOWN_TOOLS_WARNING =
  'gateway: role capability tools contain unrecognized names; ignoring them (capability_tools_unrecognized)\n'
const UNSUPPORTED_MCP_WARNING =
  'gateway: role capability mcpServers contains unsupported servers; ignoring them (capability_mcp_servers_unsupported)\n'

/** 进程内只告警一次，避免每个反代请求刷同一条日志。 */
const warned = new Set<string>()
function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return
  warned.add(key)
  process.stderr.write(message)
}

/** `tools` 允许的名字；其余忽略并告警（不打印名字）。 */
const KNOWN_TOOLS = new Set(['read', 'write', 'edit', 'grep', 'glob', 'bash'])

/**
 * 网关已能供给的 MCP server。只有在这里登记的名字才会生成 `dsh-mcp-client` 行；
 * 其余名字忽略并告警，不打印名字。
 */
export const SUPPORTED_MCP_SERVERS = new Set(['enterprise-gitlab', 'enterprise-oag', 'enterprise-ops'])

/**
 * 固定输出顺序：能力指纹（patch sha256）要稳定，不能随模板里数组顺序变化而触发无谓重建。
 */
const MCP_SERVER_ORDER = ['enterprise-gitlab', 'enterprise-oag', 'enterprise-ops']

/** JSON 字符串即合法的 YAML 双引号标量。 */
function q(value: string): string {
  return JSON.stringify(value)
}

function indent(level: number): string {
  return ' '.repeat(level)
}

function pushSimplePlugin(lines: string[], id: string, name: string): void {
  lines.push(`${indent(10)}- id: ${id}`, `${indent(12)}name: ${q(name)}`)
}

/**
 * host 顶层 MCP client 行。一个 server 一行 `@deepseek-ai/dsh-mcp-client`，按
 * MCP_SERVER_ORDER 的固定顺序输出。凭据来源都是租户 home 内的个人文件（网关写入）：
 * - enterprise-gitlab：`.git-credentials` 里的 GitLab PAT；
 * - enterprise-oag：`.oag-token`（个人 OAG PAT）；写工具默认关闭；
 * - enterprise-ops：`.enterprise-deploy.env`（个人 dev 运维配置），只读模式，logq 指向宿主 IP。
 */
function pushMcpServers(lines: string[], servers: string[]): void {
  const wanted = MCP_SERVER_ORDER.filter((server) => servers.includes(server))
  if (wanted.length === 0) return

  const rows: Record<string, { id: string; command: string; args: string[]; env?: Record<string, string> }> = {
    'enterprise-gitlab': {
      id: 'mcp-enterprise-gitlab',
      command: 'node',
      args: ['/opt/hundred-artisans/mcp/enterprise-gitlab.mjs'],
      env: { GITLAB_BASE_URL: process.env.HA_GITLAB_BASE_URL ?? 'https://git.example.com' },
    },
    'enterprise-oag': {
      id: 'mcp-enterprise-oag',
      command: 'python3',
      args: ['/opt/hundred-artisans/toolkit/mcp/oag_mcp.py'],
      env: {
        OAG_TOKEN_FILE: '/home/artisan/.oag-token',
        OAG_ATTACH_ROOT: WORKSPACE_ROOT,
      },
    },
    'enterprise-ops': {
      id: 'mcp-enterprise-ops',
      command: 'python3',
      args: ['/opt/hundred-artisans/toolkit/mcp/enterprise_ops_mcp.py'],
      env: {
        ENTERPRISE_MCP_READONLY: '1',
        ENTERPRISE_SVC_ALLOW_TARGETS: '0',
        ENTERPRISE_KB_INDEX: '/opt/hundred-artisans/toolkit/mcp/kb_index.json',
        ENTERPRISE_SRC_ROOT: `${WORKSPACE_ROOT}/enterprise`,
        ENTERPRISE_LOGQ_URL: process.env.HA_LOGQ_URL ?? 'http://198.51.100.10:30991',
      },
    },
  }

  lines.push('- insert:')
  for (const server of wanted) {
    const row = rows[server]
    lines.push(
      `${indent(4)}- id: ${row.id}`,
      `${indent(6)}name: ${q('@deepseek-ai/dsh-mcp-client')}`,
      `${indent(6)}config:`,
      `${indent(8)}serverName: ${q(server)}`,
      `${indent(8)}transport: stdio`,
      `${indent(8)}command: ${q(row.command)}`,
      `${indent(8)}args: [${row.args.map(q).join(', ')}]`,
    )
    if (row.env) {
      lines.push(`${indent(8)}env:`)
      for (const [key, value] of Object.entries(row.env)) {
        lines.push(`${indent(10)}${key}: ${q(value)}`)
      }
    }
    lines.push(
      `${indent(8)}cwd: ${q(WORKSPACE_ROOT)}`,
      `${indent(8)}expandTemplates: true`,
      `${indent(8)}failOnStartupError: false`,
    )
  }
}

function pushPresetPlugins(
  lines: string[],
  options: {
    read: boolean
    write: boolean
    edit: boolean
    search: boolean
    bash: boolean
    web: boolean
    subagents: boolean
    displayName: string
  },
): void {
  const { read, write, edit, search, bash, web, subagents, displayName } = options

  lines.push(
    `${indent(10)}- id: persona`,
    `${indent(12)}name: ${q('@deepseek-ai/dsh-persona')}`,
    `${indent(12)}config:`,
    `${indent(14)}prefix: ${q(`You are an assistant on this enterprise workspace, acting in the "${displayName}" role.`)}`,
  )
  lines.push(
    `${indent(10)}- id: agent-instructions`,
    `${indent(12)}name: ${q('@deepseek-ai/dsh-agent-instructions')}`,
    `${indent(12)}config:`,
    `${indent(14)}maxBytes: 65536`,
  )
  pushSimplePlugin(lines, 'time-context', '@deepseek-ai/dsh-time-context')

  if (bash) {
    pushSimplePlugin(lines, 'tool-bash', '@deepseek-ai/dsh-tool-bash')
  }

  lines.push(
    `${indent(10)}- id: tool-fs`,
    `${indent(12)}name: ${q('@deepseek-ai/dsh-tool-fs')}`,
    `${indent(12)}config:`,
    `${indent(14)}read: ${read}`,
    `${indent(14)}readImage: ${read}`,
    `${indent(14)}write: ${write}`,
    `${indent(14)}edit: ${edit}`,
    // apply_patch 固定关闭：角色模板没有对应字段，宁可少给。
    `${indent(14)}applyPatch: false`,
  )

  if (search) {
    lines.push(
      `${indent(10)}- id: tool-fs-search`,
      `${indent(12)}name: ${q('@deepseek-ai/dsh-tool-fs-search')}`,
      `${indent(12)}config:`,
      `${indent(14)}sampleOverCapGlobResults: false`,
    )
  }

  // skill 目录来自 $DSH_HOME/skills 与 $DSH_AGENTS_HOME/skills（现有 HA_SKILLS 机制保留）。
  pushSimplePlugin(lines, 'skill-filesystem', '@deepseek-ai/dsh-skill-filesystem')
  pushSimplePlugin(lines, 'tool-skill', '@deepseek-ai/dsh-tool-skill')

  lines.push(
    `${indent(10)}- id: compaction`,
    `${indent(12)}name: cordis:group`,
    `${indent(12)}group: true`,
    `${indent(12)}isolate:`,
    `${indent(14)}compaction: true`,
    `${indent(14)}toolResultPruner: true`,
    `${indent(12)}config:`,
    `${indent(14)}- id: compaction-basic`,
    `${indent(16)}name: ${q('@deepseek-ai/dsh-compaction-basic')}`,
    `${indent(14)}- id: command-compact`,
    `${indent(16)}name: ${q('@deepseek-ai/dsh-command-compact')}`,
    `${indent(14)}- id: tool-result-pruner`,
    `${indent(16)}name: ${q('@deepseek-ai/dsh-compaction-tool-result-pruner')}`,
    `${indent(16)}config:`,
    `${indent(18)}thresholdChars: 8192`,
    `${indent(18)}headChars: 4096`,
    `${indent(18)}tailChars: 1024`,
  )

  if (subagents) {
    lines.push(
      `${indent(10)}- id: delegation`,
      `${indent(12)}name: cordis:group`,
      `${indent(12)}group: true`,
      `${indent(12)}isolate:`,
      `${indent(14)}workflowEngine: true`,
      `${indent(12)}config:`,
      `${indent(14)}- id: tool-subagent-control`,
      `${indent(16)}name: ${q('@deepseek-ai/dsh-tool-subagent-control')}`,
      `${indent(16)}config:`,
      `${indent(18)}interrupt: false`,
      `${indent(14)}- id: tool-subagent`,
      `${indent(16)}name: ${q('@deepseek-ai/dsh-tool-subagent')}`,
      `${indent(16)}config:`,
      `${indent(18)}provider: spawn`,
      `${indent(18)}toolName: subagent`,
      `${indent(18)}modelSelection: true`,
      `${indent(18)}modelDiscovery: true`,
      `${indent(14)}- id: tool-subagent-fork`,
      `${indent(16)}name: ${q('@deepseek-ai/dsh-tool-subagent')}`,
      `${indent(16)}config:`,
      `${indent(18)}provider: fork`,
      `${indent(18)}toolName: subagent_fork`,
      `${indent(14)}- id: workflow-ptc`,
      `${indent(16)}name: ${q('@deepseek-ai/dsh-workflow-ptc')}`,
      `${indent(16)}config:`,
      `${indent(18)}provider: spawn`,
      `${indent(14)}- id: tool-workflow`,
      `${indent(16)}name: ${q('@deepseek-ai/dsh-tool-workflow')}`,
    )
  }

  if (web) {
    lines.push(
      `${indent(10)}- id: tool-web`,
      `${indent(12)}name: ${q('@deepseek-ai/dsh-tool-web')}`,
      `${indent(12)}config:`,
      `${indent(14)}fetch: true`,
      `${indent(14)}searchTimeoutMs: 60000`,
    )
  }
}

/**
 * 生成角色 patch；没有可施加字段时返回 `null`（例如管理员角色只有 `skills`）。
 *
 * 只读函数：唯一的副作用是首次遇到未映射字段/未识别工具名时写一条固定告警。
 */
export function buildRolePatch(input: RolePatchInput): string | null {
  const caps = input.capabilities

  const requestedMcp = caps.mcpServers ?? []
  const supportedMcp = [...new Set(requestedMcp)].filter((name) => SUPPORTED_MCP_SERVERS.has(name))
  if (requestedMcp.some((name) => !SUPPORTED_MCP_SERVERS.has(name))) {
    warnOnce('unsupported-mcp', UNSUPPORTED_MCP_WARNING)
  }

  if ((caps.networkEgress?.length ?? 0) > 0 || (caps.approvalRules?.length ?? 0) > 0) {
    warnOnce('unmapped-fields', UNMAPPED_FIELDS_WARNING)
  }

  const applicable =
    caps.sandboxMode !== undefined ||
    caps.approvalPolicy !== undefined ||
    caps.shell !== undefined ||
    caps.tools !== undefined ||
    caps.webAccess !== undefined ||
    caps.subagents !== undefined ||
    caps.pluginInstall !== undefined ||
    supportedMcp.length > 0
  if (!applicable) return null

  const tools = caps.tools
  const toolSet = new Set(tools ?? ['read'])
  if (tools !== undefined && tools.some((tool) => !KNOWN_TOOLS.has(tool))) {
    warnOnce('unknown-tools', UNKNOWN_TOOLS_WARNING)
  }

  const read = toolSet.has('read')
  const write = toolSet.has('write')
  const edit = toolSet.has('edit')
  const search = toolSet.has('grep') || toolSet.has('glob')
  const bash = caps.shell === true || toolSet.has('bash')
  const web = caps.webAccess === true
  const subagents = caps.subagents === true

  const presetId = `role-${input.roleId}`
  const displayName = input.roleName ?? `角色 ${input.roleId}`

  const lines: string[] = []
  // 1) 新会话默认进角色 preset。
  lines.push('- id: agent-preset-registry', '  config:', `    default: ${q(presetId)}`)
  // 2) 关闭所有内置 preset，避免用户从 UI 切回标准全工具组合。
  for (const id of ['preset-standard', 'preset-minimal', 'preset-ptc', 'preset-cordis']) {
    lines.push(`- id: ${id}`, '  disabled: true')
  }
  // 3) sandbox / approval：整行 config 替换，sandbox 必须重述 workspaceRoot。
  if (caps.sandboxMode !== undefined) {
    lines.push(
      '- id: sandbox-policy',
      '  config:',
      `    mode: ${q(caps.sandboxMode)}`,
      `    workspaceRoot: ${q(WORKSPACE_ROOT)}`,
    )
  }
  // 只读角色没有正当的升权理由：dsh 的 ask 由租户本人批准，等同自助升权，
  // 因此 read-only 一律 never，不信任模板里的 ask。
  const approval: ApprovalPolicy =
    caps.sandboxMode === 'read-only' ? 'never' : (caps.approvalPolicy ?? 'ask')
  lines.push('- id: approval', '  config:', `    policy: ${q(approval)}`)
  // 4) 权限预设选择器：只读角色不给（选了也没有正当用途，等同自助升权）；
  //    其余角色保留默认的启用状态，用户可在 UI 里把当前/后续会话切到完全权限，
  //    减少逐次审批。换 preset 仍然关闭——工具面由角色模板决定，不能自助切换。
  if (caps.sandboxMode === 'read-only') {
    lines.push('- id: ui-permission', '  disabled: true')
  }
  lines.push('- id: ui-agent-preset', '  disabled: true')
  if (caps.pluginInstall !== true) {
    for (const id of ['plugin-manager', 'tool-plugin-manager', 'ui-plugin-manager', 'ui-settings-plugins']) {
      lines.push(`- id: ${id}`, '  disabled: true')
    }
  }
  // 5) 角色 preset。
  lines.push(
    '- insert:',
    `    - id: preset-${presetId}`,
    `      name: ${q('@deepseek-ai/dsh-agent-preset')}`,
    '      config:',
    `        id: ${q(presetId)}`,
    `        name: ${q(displayName)}`,
    '        order: 1',
    '        plugins:',
  )
  pushPresetPlugins(lines, { read, write, edit, search, bash, web, subagents, displayName })

  // 6) 已供给的 MCP server（host 顶层，独立于 preset）。
  pushMcpServers(lines, supportedMcp)

  return `${lines.join('\n')}\n`
}
