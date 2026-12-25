/**
 * 用户首页（`GET /api/me/home`）的共享类型。
 *
 * 只描述接口响应本身：角色展示信息、解析后的有效能力摘要、本人工作区状态
 * （不含 containerId）以及按能力匹配的起步样例。样例的中文展示映射留给
 * 管理台页面，不在接口层固化。
 */

import type { TenantState } from './index.js'

export type StarterCategory = 'inspect' | 'develop' | 'test' | 'docs' | 'collab'

export interface StarterSample {
  id: string
  title: string
  /** 复制给工作区的第一句提示词。 */
  prompt: string
  category: StarterCategory
  /** 需要先配置的个人凭据 kind；UI 用 /api/me/secrets 元数据标注，不展示值。 */
  needsSecrets: string[]
}

export interface MeHome {
  role: { id: number; name: string }
  capabilities: {
    skills: string[]
    mcpServers: string[]
    shell: boolean
    webAccess: boolean
  }
  /** null = 本部署未接入租户运行时，或状态读取降级；不暴露 containerId。 */
  workspace: { state: TenantState; lastActiveAt: string | null } | null
  samples: StarterSample[]
}
