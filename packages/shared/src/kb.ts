/**
 * 人读公共知识库的展示类型与输入约束。
 *
 * 文章按四级可见范围组织（租户 / 项目 / 群组 / 用户）：
 * - `tenant`：所有登录用户可读，全局管理员维护；
 * - `project`：项目成员可读，项目 owner/admin 维护（非成员一律 404）；
 * - `group`：组织单元（群组/部门）成员可读，单元 manager 或全局管理员维护；
 * - `user`：仅本人（与全局管理员）可见，本人维护。
 *
 * 文章以 Markdown 为最小单位；正文只在详情接口返回，列表只带摘要与命中片段；
 * 渲染由服务端完成（markdown-it 禁 raw HTML + sanitize-html 白名单），前端只
 * 消费已消毒的 `bodyHtml`。
 */
export const KB_SCOPES = ['tenant', 'project', 'group', 'user'] as const
export type KbScope = (typeof KB_SCOPES)[number]

export const KB_SCOPE_LABELS: Record<KbScope, string> = {
  tenant: '租户',
  project: '项目',
  group: '群组',
  user: '我的',
}

export const KB_ARTICLE_STATUSES = ['draft', 'published', 'archived'] as const
export type KbArticleStatus = (typeof KB_ARTICLE_STATUSES)[number]

export const KB_TITLE_MAX = 120
export const KB_SUMMARY_MAX = 300
export const KB_BODY_MAX = 100_000
export const KB_TAGS_MAX = 10
export const KB_TAG_MAX = 20
export const KB_SEARCH_QUERY_MAX = 50
export const KB_LIST_LIMIT_DEFAULT = 20
export const KB_LIST_LIMIT_MAX = 50
export const KB_CATEGORY_NAME_MAX = 60
export const KB_CATEGORY_DESCRIPTION_MAX = 300
/** 分类 slug 与 context 笔记 slug 同口径，便于两套导出路径保持一致。 */
export const KB_CATEGORY_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

export function isKbScope(value: unknown): value is KbScope {
  return typeof value === 'string' && (KB_SCOPES as readonly string[]).includes(value)
}

export function isKbArticleStatus(value: unknown): value is KbArticleStatus {
  return (
    typeof value === 'string' && (KB_ARTICLE_STATUSES as readonly string[]).includes(value)
  )
}

export const KB_STATUS_LABELS: Record<KbArticleStatus, string> = {
  draft: '草稿',
  published: '已发布',
  archived: '已归档',
}

export interface KbCategory {
  id: number
  slug: string
  name: string
  description: string
  sortOrder: number
  /** 当前查看者可见的已发布文章数。 */
  articleCount: number
  createdAt: string
  updatedAt: string
}

/** 列表行：不含正文，`snippet` 只在带搜索词时出现。 */
export interface KbArticleSummary {
  id: number
  title: string
  summary: string
  tags: string[]
  scope: KbScope
  projectId: number | null
  projectName: string | null
  orgUnitId: number | null
  orgUnitName: string | null
  ownerUserId: number | null
  ownerUsername: string | null
  categoryId: number | null
  categoryName: string | null
  status: KbArticleStatus
  version: number
  importSource: string | null
  createdBy: number | null
  createdByUsername: string | null
  createdAt: string
  updatedAt: string
  publishedAt: string | null
  snippet?: string
}

/** 详情：Markdown 原文 + 服务端消毒后的 HTML。 */
export interface KbArticleDetail extends KbArticleSummary {
  body: string
  bodyHtml: string
  /** 当前用户能否编辑/发布/归档这篇文章。 */
  canManage: boolean
}

/** 版本历史行：不看正文，避免顺手把历史全文带出接口。 */
export interface KbArticleRevisionSummary {
  id: number
  articleId: number
  version: number
  title: string
  summary: string
  status: KbArticleStatus
  changedBy: number | null
  changedByUsername: string | null
  createdAt: string
}

export interface KbArticleList {
  articles: KbArticleSummary[]
  total: number
  limit: number
  offset: number
}
