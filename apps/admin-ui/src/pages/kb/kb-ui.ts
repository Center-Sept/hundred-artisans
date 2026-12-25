import { ElMessage } from 'element-plus'
import {
  KB_SCOPE_LABELS,
  KB_STATUS_LABELS,
  type KbArticleStatus,
  type KbArticleSummary,
  type KbScope,
} from '@hundred-artisans/shared'
import { ApiError } from '../../api'
import { formatDateTime, type TagType } from '../projects/project-ui'

// 时间格式化与项目页保持一套实现，避免两个页面出现两种时区/格式口径。
export { formatDateTime }
export type { TagType }

/** 新建文章时可选的存放位置：可见范围 + 归属键 + 下拉文案。 */
export interface KbScopeOption {
  scope: KbScope
  label: string
  projectId?: number
  orgUnitId?: number
}

/** 编辑器提交的字段；编辑已有文章时不带 scope/归属键（范围创建后不可改）。 */
export interface KbEditorSubmit {
  scope?: KbScope
  projectId?: number
  orgUnitId?: number
  title: string
  summary: string
  body: string
  tags: string[]
  categoryId: number | null
}

/** 范围徽标文案：租户 / 项目·Alpha / 群组·研发部 / 我的·alice。 */
export function scopeBadge(
  article: Pick<KbArticleSummary, 'scope' | 'projectName' | 'orgUnitName' | 'ownerUsername'>,
): string {
  const label = KB_SCOPE_LABELS[article.scope]
  if (article.scope === 'project' && article.projectName !== null) {
    return `${label}·${article.projectName}`
  }
  if (article.scope === 'group' && article.orgUnitName !== null) {
    return `${label}·${article.orgUnitName}`
  }
  if (article.scope === 'user' && article.ownerUsername !== null) {
    return `${label}·${article.ownerUsername}`
  }
  return label
}

export function scopeTagType(scope: KbScope): TagType {
  switch (scope) {
    case 'tenant':
      return 'warning'
    case 'project':
      return 'primary'
    case 'group':
      return 'success'
    case 'user':
      return 'info'
  }
}

export function statusTagType(status: KbArticleStatus): TagType {
  if (status === 'published') return 'success'
  if (status === 'draft') return 'info'
  return 'warning'
}

export function statusLabel(status: KbArticleStatus): string {
  return KB_STATUS_LABELS[status]
}

/** 把网关的稳定错误码翻成可行动的中文提示；未知错误用调用方给的兜底文案。 */
export function toastKbError(caught: unknown, fallback: string): void {
  if (caught instanceof ApiError) {
    const messages: Record<string, string> = {
      invalid_request: '请求参数不合法',
      invalid_scope: '可见范围或归属不合法',
      invalid_status: '状态不合法',
      invalid_query: '搜索词长度需在 1–50 字符之间',
      invalid_title: '标题长度需在 1–120 字符之间',
      invalid_summary: '摘要不能超过 300 字符',
      invalid_body: '正文不能超过 100000 字符',
      invalid_tags: '标签最多 10 个，每个不超过 20 字符',
      invalid_category: '分类不存在',
      category_not_found: '分类不存在',
      category_exists: '分类标识（slug）已存在',
      article_not_found: '文章不存在或无权访问',
      article_archived: '文章已归档，请先恢复再编辑',
      revision_not_found: '版本不存在',
      unit_not_found: '组织单元不存在或无权访问',
      forbidden: '没有权限执行该操作',
      not_found: '不存在或无权访问',
    }
    ElMessage.error(messages[caught.code] ?? fallback)
    return
  }
  ElMessage.error(fallback)
}
