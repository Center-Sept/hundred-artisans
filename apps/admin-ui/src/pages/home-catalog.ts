/**
 * 用户首页的中文展示映射。
 *
 * 接口只返回稳定的英文标识（技能、MCP 服务、样例类别、凭据 kind）；展示层
 * 统一在这里翻译成中文。未知标识一律回退显示原名，避免新增能力或凭据时页面
 * 出现空白。
 */

import type { StarterCategory, TenantState } from '@hundred-artisans/shared'
import { SECRET_KINDS, type SecretKind } from '../api'
import { cardFor } from './secret-cards'

export const SKILL_LABELS: Readonly<Record<string, string>> = {
  'enterprise-lifecycle': '需求/方案文档',
  'enterprise-code-scan': '上线前扫描',
  'enterprise-deploy': '部署/日志',
  'enterprise-ticket': 'OAG 工单',
  'enterprise-launch-merge': '上线合并邮件',
  'tencent-docs': '腾讯文档',
  'tencent-meeting-mcp': '腾讯会议',
}

export const MCP_SERVER_LABELS: Readonly<Record<string, string>> = {
  'enterprise-gitlab': 'GitLab 只读',
  'enterprise-oag': 'OAG 工单只读',
  'enterprise-ops': '运维只读',
}

export const STARTER_CATEGORY_LABELS: Readonly<Record<StarterCategory, string>> = {
  inspect: '了解现状',
  develop: '开发',
  test: '测试',
  docs: '文档',
  collab: '协作',
}

export function skillLabel(name: string): string {
  return SKILL_LABELS[name] ?? name
}

export function mcpServerLabel(name: string): string {
  return MCP_SERVER_LABELS[name] ?? name
}

export function categoryLabel(category: StarterCategory | string): string {
  return (STARTER_CATEGORY_LABELS as Readonly<Record<string, string>>)[category] ?? category
}

/** 工作区状态徽标文案；null（未接入运行时或读取降级）给通用提示。 */
export function workspaceStateText(state: TenantState | null): string {
  switch (state) {
    case 'running':
      return '运行中'
    case 'starting':
      return '启动中'
    case 'error':
      return '上次启动未成功可重试'
    default:
      return '打开时自动启动'
  }
}

/** 凭据 kind → 中文标题；已知 kind 复用「我的密钥」卡片标题，未知回退原名。 */
export function secretTitle(kind: string): string {
  if ((SECRET_KINDS as readonly string[]).includes(kind)) {
    try {
      return cardFor(kind as SecretKind).title
    } catch {
      return kind
    }
  }
  return kind
}
