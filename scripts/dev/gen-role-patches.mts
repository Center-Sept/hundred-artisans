#!/usr/bin/env node
/**
 * 角色 patch 生成 / 自检器（能力矩阵验证 U4）。
 *
 * 直接调用产品实现生成代表 profile 的 dsh `--patch` YAML：
 * - `buildRolePatch`：apps/gateway/src/runtime/role-patch.ts
 * - `capabilitiesFingerprint`：apps/gateway/src/runtime/docker-runtime.ts
 *   （sha256 hex 前 16 位，与容器标签 `hundred-artisans.capabilities` 的算法一致）
 *
 * profile 清单内置在本脚本里（不 import 任何测试夹具），保证本单元可独立合并。
 *
 * 运行方式（按环境二选一）：
 *   node --import tsx scripts/dev/gen-role-patches.mts --check
 *   pnpm --filter @hundred-artisans/gateway exec tsx ../../scripts/dev/gen-role-patches.mts --check
 *
 * 说明：tsx 已声明在根 devDependencies，从仓库根直接运行第一条命令即可；
 * 第二条命令是局部安装或旧 checkout 的兜底（pnpm 会把 cwd 切到 apps/gateway；
 * 脚本按自身位置解析仓库根，输出目录不受影响）。
 * 产品模块是动态加载的：在支持默认类型剥离的 Node（本仓库约定 v22.23.2）下
 * `./gen-role-patches.mts --help` 可直接打印帮助；更老的 Node 请用上面的 tsx 命令。
 *
 * 用法：
 *   gen-role-patches.mts [--check] [--out-dir DIR] [--help]
 *
 * 默认输出到 <repo>/temp/role-patches：
 *   - <profile>.yml：该 profile 的 patch 原文；
 *   - manifest.tsv：profile、文件名、sha256[:16]、mustContain / mustNotContain（JSON 数组）。
 * `skills-only` 没有可施加字段，buildRolePatch 返回 null：不生成空文件，manifest 里
 * 文件名与 sha 记为 `-`（避免 TSV 空字段在 shell 里被折叠）。
 *
 * `--check` 不写任何文件，只校验文本：
 *   - patch 非空时的 mustContain（必含）、mustNotContain（禁含）与 mustAppearInOrder（顺序）；
 *   - null profile 必须返回 null 且指纹为空串；
 *   - 非 null patch 的指纹必须匹配 /^[0-9a-f]{16}$/。
 * 全部通过打印 `PATCH_TEXT_ALL_PASS`；任一失败打印原因并 exit 1。
 *
 * 注意：`danger-full-plugin` 故意带一个不支持的 mcp server（enterprise-mail），产品会在首次遇到时
 * 向 stderr 写一条固定告警（capability_mcp_servers_unsupported，不含名字）——这是预期行为。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { CapabilityTemplate } from '../../packages/shared/src/index.js'

/** 产品实现的运行时形状；只在真正生成/校验时动态加载，让 `--help` 不依赖 tsx。 */
interface ProductRuntime {
  buildRolePatch: typeof import('../../apps/gateway/src/runtime/role-patch.js').buildRolePatch
  capabilitiesFingerprint: typeof import('../../apps/gateway/src/runtime/docker-runtime.js').capabilitiesFingerprint
}

interface ProfileSpec {
  /** manifest 与输出文件使用的稳定名字。 */
  name: string
  roleId: number
  roleName: string
  capabilities: CapabilityTemplate
  /** `null`：buildRolePatch 必须返回 null（模板没有可施加字段）。 */
  expects: 'patch' | 'null'
  /** patch 原文必须逐字包含的片段。 */
  mustContain: string[]
  /** patch 原文绝不能出现的片段。 */
  mustNotContain: string[]
  /** 这些片段必须按给定顺序出现（用于固定 MCP 行序）。 */
  mustAppearInOrder?: string[]
  /**
   * 只对 patch 原文（--check）生效、不写进 manifest 的额外断言：
   * dump 归一化后可能省略默认值或 disabled 行，放进 manifest 会造成 dump 侧假失败。
   */
  checkMustContain?: string[]
  /** 同上，反向断言（只对 patch 原文生效）。 */
  checkMustNotContain?: string[]
}

/**
 * 内置 profile 清单。片段与 buildRolePatch 的固定输出格式一一对应；
 * 真实 dsh 解析验证见 scripts/dev/verify-role-patch-dump.sh。
 */
const PROFILES: readonly ProfileSpec[] = [
  {
    name: 'read-only-auditor',
    roleId: 11,
    roleName: '只读审计',
    capabilities: {
      sandboxMode: 'read-only',
      approvalPolicy: 'ask',
      tools: ['read'],
    },
    expects: 'patch',
    mustContain: [
      'policy: "never"',
      'workspaceRoot: "/home/artisan/workspace"',
      '- id: ui-permission\n  disabled: true',
    ],
    mustNotContain: [
      '@deepseek-ai/dsh-tool-bash',
      'tool-fs-search',
      'tool-web',
      '- id: delegation',
      'mcp-enterprise-',
    ],
    checkMustContain: ['mode: "read-only"', 'read: true', 'write: false', 'edit: false', 'default: "role-11"'],
  },
  {
    name: 'product-writer',
    roleId: 12,
    roleName: '产品文档',
    capabilities: {
      sandboxMode: 'workspace-write',
      approvalPolicy: 'ask',
      shell: false,
      webAccess: true,
      tools: ['read', 'write', 'edit'],
      subagents: false,
      pluginInstall: false,
    },
    expects: 'patch',
    mustContain: [
      '@deepseek-ai/dsh-tool-web',
      '- id: ui-agent-preset\n  disabled: true',
      '- id: plugin-manager\n  disabled: true',
      '- id: tool-plugin-manager\n  disabled: true',
      '- id: ui-plugin-manager\n  disabled: true',
      '- id: ui-settings-plugins\n  disabled: true',
      'applyPatch: false',
    ],
    mustNotContain: [
      '@deepseek-ai/dsh-tool-bash',
      '@deepseek-ai/dsh-tool-fs-search',
      '- id: delegation',
    ],
    checkMustContain: [
      'mode: "workspace-write"',
      'policy: "ask"',
      'read: true',
      'write: true',
      'edit: true',
      'default: "role-12"',
    ],
    // 非只读角色保留权限预设选择器（不给 `- id: ui-permission` 行）。
    checkMustNotContain: ['- id: ui-permission'],
  },
  {
    name: 'developer',
    roleId: 13,
    roleName: '后端开发',
    capabilities: {
      sandboxMode: 'danger-full-access',
      approvalPolicy: 'never',
      shell: true,
      subagents: true,
      tools: ['bash', 'grep', 'read', 'glob'],
      mcpServers: ['enterprise-gitlab', 'enterprise-oag', 'enterprise-ops'],
    },
    expects: 'patch',
    mustContain: [
      'mode: "danger-full-access"',
      'policy: "never"',
      '@deepseek-ai/dsh-tool-bash',
      '@deepseek-ai/dsh-tool-fs-search',
      '- id: delegation',
      'mcp-enterprise-gitlab',
      'mcp-enterprise-oag',
      'mcp-enterprise-ops',
    ],
    mustNotContain: ['@deepseek-ai/dsh-tool-web'],
    mustAppearInOrder: ['mcp-enterprise-gitlab', 'mcp-enterprise-oag', 'mcp-enterprise-ops'],
    checkMustContain: [
      'default: "role-13"',
      '- id: preset-standard\n  disabled: true',
      '- id: preset-minimal\n  disabled: true',
      '- id: preset-ptc\n  disabled: true',
      '- id: preset-cordis\n  disabled: true',
      'read: true',
      'write: false',
      'edit: false',
    ],
    checkMustNotContain: ['- id: ui-permission'],
  },
  {
    name: 'danger-full-plugin',
    roleId: 14,
    roleName: '插件全权',
    capabilities: {
      sandboxMode: 'danger-full-access',
      pluginInstall: true,
      // 不支持的 server：产品必须忽略它，且 patch 里不能泄露这个名字。
      mcpServers: ['enterprise-mail'],
    },
    expects: 'patch',
    mustContain: ['mode: "danger-full-access"'],
    mustNotContain: ['enterprise-mail'],
    checkMustContain: ['default: "role-14"'],
    // pluginInstall: true 时插件管理入口必须保持启用；非只读角色保留权限选择器。
    checkMustNotContain: [
      '- id: plugin-manager\n  disabled: true',
      '- id: tool-plugin-manager\n  disabled: true',
      '- id: ui-plugin-manager\n  disabled: true',
      '- id: ui-settings-plugins\n  disabled: true',
      '- id: ui-permission',
    ],
  },
  {
    name: 'skills-only',
    roleId: 15,
    roleName: '技能角色',
    capabilities: {
      skills: ['enterprise-deploy', 'team-report'],
    },
    expects: 'null',
    mustContain: [],
    mustNotContain: [],
  },
]

const FINGERPRINT_RE = /^[0-9a-f]{16}$/

/** 仓库根：scripts/dev/ 往上两级；用脚本位置而不是 cwd，pnpm exec 切目录也不受影响。 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

interface CliOptions {
  check: boolean
  outDir: string
  help: boolean
}

const USAGE = `gen-role-patches.mts — 生成/校验角色能力 dsh --patch YAML

用法:
  gen-role-patches.mts [--check] [--out-dir DIR]
  gen-role-patches.mts --help

运行（二选一）:
  node --import tsx scripts/dev/gen-role-patches.mts --check
  pnpm --filter @hundred-artisans/gateway exec tsx ../../scripts/dev/gen-role-patches.mts --check

选项:
  --check          只校验文本，不写文件；成功打印 PATCH_TEXT_ALL_PASS
  --out-dir DIR    patch 与 manifest.tsv 的输出目录（默认 <repo>/temp/role-patches）
  -h, --help       显示本帮助

输出:
  每个非 null profile 写成 <out-dir>/<profile>.yml；manifest.tsv 每行:
  profile <TAB> filename <TAB> sha256[:16] <TAB> mustContain(JSON) <TAB> mustNotContain(JSON)
  null profile 不生成文件：filename 与 sha 都是 "-"。
`

function parseCli(argv: string[]): CliOptions {
  let check = false
  let outDir = join(REPO_ROOT, 'temp', 'role-patches')
  let help = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check') {
      check = true
    } else if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg === '--out-dir') {
      i += 1
      const value = argv[i]
      if (value === undefined || value === '' || value.startsWith('-')) {
        throw new Error('--out-dir requires a value before the next option (use --out-dir=DIR for paths starting with "-")')
      }
      outDir = resolveCliPath(value)
    } else if (arg.startsWith('--out-dir=')) {
      const value = arg.slice('--out-dir='.length)
      if (value === '') throw new Error('--out-dir requires a value')
      outDir = resolveCliPath(value)
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }

  return { check, outDir, help }
}

/** 相对路径按仓库根解析（不是 cwd），与默认输出目录的语义保持一致。 */
function resolveCliPath(value: string): string {
  return isAbsolute(value) ? value : resolve(REPO_ROOT, value)
}

/** 返回该 profile 的问题列表；空数组表示通过。 */
function validateProfile(spec: ProfileSpec, yaml: string | null, runtime: ProductRuntime): string[] {
  const problems: string[] = []

  if (spec.expects === 'null') {
    if (yaml !== null) problems.push('expected buildRolePatch() to return null, got a patch')
    if (runtime.capabilitiesFingerprint(undefined) !== '') {
      problems.push('capabilitiesFingerprint(undefined) must be an empty string')
    }
    return problems
  }

  if (yaml === null) {
    problems.push('expected a patch, got null')
    return problems
  }
  if (yaml.trim() === '') problems.push('patch text is empty')

  for (const fragment of spec.mustContain) {
    if (!yaml.includes(fragment)) {
      problems.push(`missing required fragment: ${JSON.stringify(fragment)}`)
    }
  }
  for (const fragment of spec.mustNotContain) {
    if (yaml.includes(fragment)) {
      problems.push(`found forbidden fragment: ${JSON.stringify(fragment)}`)
    }
  }
  // check-only 断言只针对 patch 原文；dump 归一化可能省略默认值/disabled 行，故不进 manifest。
  for (const fragment of spec.checkMustContain ?? []) {
    if (!yaml.includes(fragment)) {
      problems.push(`missing required fragment (check-only): ${JSON.stringify(fragment)}`)
    }
  }
  for (const fragment of spec.checkMustNotContain ?? []) {
    if (yaml.includes(fragment)) {
      problems.push(`found forbidden fragment (check-only): ${JSON.stringify(fragment)}`)
    }
  }
  if (spec.mustAppearInOrder !== undefined) {
    let previous = -1
    for (const marker of spec.mustAppearInOrder) {
      const at = yaml.indexOf(marker)
      if (at < 0) {
        problems.push(`missing ordered marker: ${JSON.stringify(marker)}`)
      } else if (at <= previous) {
        problems.push(`ordered marker out of order: ${JSON.stringify(marker)}`)
      } else {
        previous = at
      }
    }
  }

  const fingerprint = runtime.capabilitiesFingerprint(yaml)
  if (!FINGERPRINT_RE.test(fingerprint)) {
    problems.push(`capabilitiesFingerprint is not 16 hex chars: ${JSON.stringify(fingerprint)}`)
  }
  return problems
}

interface BuiltProfile {
  spec: ProfileSpec
  yaml: string | null
  fingerprint: string
}

function buildAll(runtime: ProductRuntime): BuiltProfile[] {
  return PROFILES.map((spec) => {
    const yaml = runtime.buildRolePatch({
      capabilities: spec.capabilities,
      roleId: spec.roleId,
      roleName: spec.roleName,
    })
    return {
      spec,
      yaml,
      fingerprint: yaml === null ? '' : runtime.capabilitiesFingerprint(yaml),
    }
  })
}

function runCheck(built: BuiltProfile[], runtime: ProductRuntime): void {
  let failed = 0
  for (const { spec, yaml, fingerprint } of built) {
    const problems = validateProfile(spec, yaml, runtime)
    if (problems.length === 0) {
      const state = yaml === null ? 'no patch' : `sha256:${fingerprint}`
      console.log(`PASS ${spec.name} (${state})`)
      continue
    }
    failed += 1
    console.log(`FAIL ${spec.name}`)
    for (const problem of problems) console.log(`  - ${problem}`)
  }

  if (failed > 0) {
    console.error(`PATCH_TEXT_FAIL (${failed}/${built.length} profiles failed)`)
    process.exitCode = 1
    return
  }
  console.log('PATCH_TEXT_ALL_PASS')
}

function runWrite(built: BuiltProfile[], outDir: string, runtime: ProductRuntime): void {
  // 先整体校验再落盘：生成侧契约不成立时宁可失败，也不写出有问题的 patch。
  const failures: string[] = []
  for (const { spec, yaml } of built) {
    const problems = validateProfile(spec, yaml, runtime)
    if (problems.length > 0) {
      failures.push(`FAIL ${spec.name}: ${problems.join('; ')}`)
    }
  }
  if (failures.length > 0) {
    for (const line of failures) console.error(line)
    console.error('PATCH_TEXT_FAIL (nothing was written)')
    process.exitCode = 1
    return
  }

  mkdirSync(outDir, { recursive: true })

  const manifest: string[] = ['profile\tfilename\tsha256_16\tmustContain\tmustNotContain']
  for (const { spec, yaml, fingerprint } of built) {
    const mustContain = JSON.stringify(spec.mustContain)
    const mustNotContain = JSON.stringify(spec.mustNotContain)

    if (yaml === null) {
      manifest.push(`${spec.name}\t-\t-\t${mustContain}\t${mustNotContain}`)
      console.log(`[no patch] ${spec.name}`)
      continue
    }

    const filename = `${spec.name}.yml`
    const target = join(outDir, filename)
    writeFileSync(target, yaml, 'utf8')
    manifest.push(`${spec.name}\t${filename}\t${fingerprint}\t${mustContain}\t${mustNotContain}`)
    console.log(`[patch] ${spec.name} -> ${target} (sha256:${fingerprint})`)
  }

  const manifestPath = join(outDir, 'manifest.tsv')
  writeFileSync(manifestPath, `${manifest.join('\n')}\n`, 'utf8')
  console.log(`wrote ${built.length} profiles to ${outDir}`)
  console.log(`manifest: ${manifestPath}`)
}

/**
 * 动态加载产品实现：`--help` 在 import 之前返回，直接 `./gen-role-patches.mts --help`
 * （没有 tsx）也能工作；真正生成/校验时再加载，失败时给出可执行的替代命令。
 */
async function loadRuntime(): Promise<ProductRuntime> {
  try {
    const [rolePatch, dockerRuntime] = await Promise.all([
      import('../../apps/gateway/src/runtime/role-patch.js'),
      import('../../apps/gateway/src/runtime/docker-runtime.js'),
    ])
    return {
      buildRolePatch: rolePatch.buildRolePatch,
      capabilitiesFingerprint: dockerRuntime.capabilitiesFingerprint,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(
      `cannot load product modules (${message}); run via tsx, e.g. ` +
        `"node --import tsx scripts/dev/gen-role-patches.mts" or ` +
        `"pnpm --filter @hundred-artisans/gateway exec tsx ../../scripts/dev/gen-role-patches.mts"`,
    )
  }
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(USAGE)
    return
  }

  const runtime = await loadRuntime()
  const built = buildAll(runtime)
  if (options.check) {
    runCheck(built, runtime)
  } else {
    runWrite(built, options.outDir, runtime)
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`gen-role-patches: ${message}`)
  process.exitCode = 1
})
