/**
 * 用户首页的静态起步样例目录。
 *
 * 样例只依赖角色解析后的有效能力（skills / mcpServers / shell / webAccess）做纯函数
 * 匹配；管理员在角色页调整能力后，`GET /api/me/home` 下一次请求即可看到变化，无需改
 * 代码。目录本身保持确定性：固定类别顺序 + 目录顺序，`needsSecrets` 只允许使用
 * 「我的密钥」页已支持的 6 种凭据 kind。文案与凭据说明由管理台展示层负责。
 */

import type { StarterCategory, StarterSample } from '@hundred-artisans/shared'
import { SECRET_KINDS, type SecretKind } from '../secrets/crypto.js'

export interface StarterCapabilities {
  skills?: readonly string[] | undefined
  mcpServers?: readonly string[] | undefined
  shell?: boolean | undefined
  webAccess?: boolean | undefined
}

/** 能力谓词：只读检查当前用户解析后的有效能力。 */
export type StarterRequirement = (capabilities: StarterCapabilities) => boolean

export interface StarterSampleDef {
  id: string
  title: string
  prompt: string
  category: StarterCategory
  needsSecrets: readonly SecretKind[]
  requires: StarterRequirement
}

/** 样例在响应中的固定类别顺序；同类内保持目录书写顺序。 */
export const STARTER_CATEGORY_ORDER: readonly StarterCategory[] = [
  'inspect',
  'test',
  'develop',
  'docs',
  'collab',
]

/** 无条件展示的通用样例 id：任何角色（包括没有 role 行）都能看到。 */
export const UNIVERSAL_STARTER_SAMPLE_ID = 'what-can-do'

export const STARTER_SAMPLE_LIMIT = 6

export function hasSkill(name: string): StarterRequirement {
  return (capabilities) =>
    Array.isArray(capabilities.skills) && capabilities.skills.includes(name)
}

export function hasMcp(name: string): StarterRequirement {
  return (capabilities) =>
    Array.isArray(capabilities.mcpServers) && capabilities.mcpServers.includes(name)
}

export const hasShell: StarterRequirement = (capabilities) => capabilities.shell === true

function anyRequirement(...requirements: StarterRequirement[]): StarterRequirement {
  return (capabilities) => requirements.some((requirement) => requirement(capabilities))
}

const always: StarterRequirement = () => true

export const STARTER_SAMPLES: readonly StarterSampleDef[] = [
  {
    id: UNIVERSAL_STARTER_SAMPLE_ID,
    title: '先让助手介绍能做什么',
    prompt: '请先介绍一下你现在能帮我做什么，以及开始前需要准备什么。',
    category: 'inspect',
    needsSecrets: [],
    requires: always,
  },
  {
    id: 'ops-dev-logs',
    title: '查看 dev 环境日志',
    prompt: '帮我查看 dev 环境最近的日志，定位报错原因并给出排查结论。',
    category: 'inspect',
    needsSecrets: ['deploy-env'],
    requires: hasMcp('enterprise-ops'),
  },
  {
    id: 'ops-nacos-config',
    title: '列出 Nacos 配置项',
    prompt: '帮我列出 dev 环境 Nacos 配置的 dataId 和 group（只读，不要修改）。',
    category: 'inspect',
    needsSecrets: ['deploy-env'],
    requires: hasMcp('enterprise-ops'),
  },
  {
    id: 'deploy-status',
    title: '查看部署状态与最近发布',
    prompt: '帮我查看最近一次发布的部署状态和发布记录（只读）。',
    category: 'inspect',
    needsSecrets: ['deploy-env'],
    requires: hasSkill('enterprise-deploy'),
  },
  {
    id: 'code-scan',
    title: '按工单做上线前增量扫描',
    prompt: '按工单号做一次上线前增量扫描，只输出扫描报告，不修改代码。',
    category: 'test',
    needsSecrets: ['gitlab-pat'],
    requires: hasSkill('enterprise-code-scan'),
  },
  {
    id: 'gitlab-code-search',
    title: '查找仓库实现与最近提交',
    prompt: '帮我在 GitLab 仓库中找到相关功能的实现位置，并查看最近提交。',
    category: 'develop',
    needsSecrets: ['gitlab-pat'],
    requires: hasMcp('enterprise-gitlab'),
  },
  {
    id: 'oag-ticket-release',
    title: '查询 OAG 工单上线内容',
    prompt: '帮我查询 OAG 工单里的「上线版本及上线内容」（只读）。',
    category: 'develop',
    needsSecrets: ['oag-pat'],
    requires: anyRequirement(hasMcp('enterprise-oag'), hasSkill('enterprise-ticket')),
  },
  {
    id: 'lifecycle-docs',
    title: '整理需求 / 方案文档',
    prompt: '帮我把手头的讨论整理成一份需求 / 方案文档。',
    category: 'docs',
    needsSecrets: [],
    requires: hasSkill('enterprise-lifecycle'),
  },
  {
    id: 'tencent-docs-summary',
    title: '总结腾讯文档要点',
    prompt: '帮我总结这份腾讯文档的要点，并列出待办事项。',
    category: 'docs',
    needsSecrets: [],
    requires: hasSkill('tencent-docs'),
  },
  {
    id: 'launch-merge-mail',
    title: '生成上线合并邮件草稿',
    prompt: '根据工单的上线内容生成上线合并邮件草稿，只生成草稿，不要发送。',
    category: 'collab',
    needsSecrets: ['oag-pat'],
    requires: hasSkill('enterprise-launch-merge'),
  },
  {
    id: 'tencent-meeting-today',
    title: '查看当天会议',
    prompt: '帮我查看今天的会议安排。',
    category: 'collab',
    needsSecrets: ['tencent-meeting-token'],
    requires: hasSkill('tencent-meeting-mcp'),
  },
  {
    id: 'tencent-meeting-minutes',
    title: '获取最近会议智能纪要',
    prompt: '帮我获取最近一场会议的智能纪要和待办事项。',
    category: 'collab',
    needsSecrets: ['tencent-meeting-token'],
    requires: hasSkill('tencent-meeting-mcp'),
  },
]

const CATEGORY_RANK = new Map(
  STARTER_CATEGORY_ORDER.map((category, index) => [category, index] as const),
)

/** 不变量：样例声明的凭据需求必须是「我的密钥」支持的现有 kind。 */
export function isStarterSecretKind(value: unknown): value is SecretKind {
  return typeof value === 'string' && (SECRET_KINDS as readonly string[]).includes(value)
}

function toStarterSample(def: StarterSampleDef): StarterSample {
  return {
    id: def.id,
    title: def.title,
    prompt: def.prompt,
    category: def.category,
    needsSecrets: [...def.needsSecrets],
  }
}

/**
 * 选出当前能力可用的样例：过滤满足 `requires` 的条目（通用样例无条件保留），按固定
 * 类别顺序 + 目录顺序排序后截断到 `limit`（缺省 6 条）。
 */
export function selectStarterSamples(
  capabilities: StarterCapabilities = {},
  limit: number = STARTER_SAMPLE_LIMIT,
): StarterSample[] {
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0
  if (max === 0) return []

  const eligible = STARTER_SAMPLES.map((sample, index) => ({ sample, index }))
    .filter(
      ({ sample }) =>
        sample.id === UNIVERSAL_STARTER_SAMPLE_ID || sample.requires(capabilities),
    )
    .sort((a, b) => {
      const rankA = CATEGORY_RANK.get(a.sample.category) ?? Number.MAX_SAFE_INTEGER
      const rankB = CATEGORY_RANK.get(b.sample.category) ?? Number.MAX_SAFE_INTEGER
      return rankA === rankB ? a.index - b.index : rankA - rankB
    })

  const universal = eligible.filter(({ sample }) => sample.id === UNIVERSAL_STARTER_SAMPLE_ID)
  const specific = eligible.filter(({ sample }) => sample.id !== UNIVERSAL_STARTER_SAMPLE_ID)
  return [...universal, ...specific].slice(0, max).map(({ sample }) => toStarterSample(sample))
}
