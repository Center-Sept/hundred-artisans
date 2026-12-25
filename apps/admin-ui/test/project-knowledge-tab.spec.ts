// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createMemoryHistory, createRouter } from 'vue-router'
import type {
  KbArticleSummary,
  KbCategory,
  ProjectAccessRole,
  ProjectDetail,
} from '@hundred-artisans/shared'
import KnowledgeTab from '../src/pages/projects/KnowledgeTab.vue'
import KbArticleEditor from '../src/pages/kb/KbArticleEditor.vue'
import { api } from '../src/api'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listKbArticles: vi.fn(),
      listKbCategories: vi.fn(),
      createKbArticle: vi.fn(),
    },
  }
})

const NOW = '2026-12-10T02:00:00.000Z'

function makeProject(accessRole: ProjectAccessRole): ProjectDetail {
  return {
    id: 5,
    name: '团队 dsh',
    description: '',
    isSystem: false,
    accessRole,
    memberCount: 3,
    ownerCount: 1,
    integrationEnabledCount: 0,
    integrationTotal: 7,
    updatedAt: NOW,
    createdAt: NOW,
    createdBy: 1,
    canManageMembers: accessRole !== 'member',
    canManageIntegrations: accessRole !== 'member',
    canDelete: false,
    orgUnitId: null,
    orgUnitName: null,
  }
}

const projectArticle: KbArticleSummary = {
  id: 12,
  title: 'Alpha 环境说明',
  summary: '测试环境入口',
  tags: ['环境'],
  scope: 'project',
  projectId: 5,
  projectName: '团队 dsh',
  orgUnitId: null,
  orgUnitName: null,
  ownerUserId: null,
  ownerUsername: null,
  categoryId: null,
  categoryName: null,
  status: 'published',
  version: 1,
  importSource: null,
  createdBy: 1,
  createdByUsername: 'root',
  createdAt: NOW,
  updatedAt: NOW,
  publishedAt: NOW,
}

const category: KbCategory = {
  id: 1,
  slug: 'general',
  name: '通用',
  description: '',
  sortOrder: 0,
  articleCount: 1,
  createdAt: NOW,
  updatedAt: NOW,
}

let wrapper: VueWrapper | null = null

beforeEach(() => {
  vi.mocked(api.listKbArticles).mockResolvedValue({
    articles: [projectArticle],
    total: 1,
    limit: 50,
    offset: 0,
  })
  vi.mocked(api.listKbCategories).mockResolvedValue({ categories: [category] })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.clearAllMocks()
})

async function mountTab(project: ProjectDetail): Promise<VueWrapper> {
  // KbArticleList 用 RouterLink 指向文章详情页，挂载时需要一个 router。
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/kb', component: { template: '<div />' } },
      { path: '/kb/:articleId(\\d+)', component: { template: '<div />' } },
    ],
  })
  wrapper = mount(KnowledgeTab, {
    props: { project },
    global: { plugins: [ElementPlus, router] },
  })
  await flushPromises()
  return wrapper
}

describe('Project KnowledgeTab', () => {
  it('lets an owner read drafts and create a project article', async () => {
    vi.mocked(api.createKbArticle).mockResolvedValue({ article: projectArticle })
    const page = await mountTab(makeProject('owner'))

    expect(api.listKbArticles).toHaveBeenCalledWith({
      projectId: 5,
      limit: 50,
      includeAllStatuses: true,
    })
    expect(page.text()).toContain('Alpha 环境说明')
    expect(page.findAll('button').some((button) => button.text() === '新建文章')).toBe(true)

    page.findComponent(KbArticleEditor).vm.$emit('submit', {
      scope: 'project',
      projectId: 5,
      title: '新文档',
      summary: '',
      body: '正文',
      tags: ['a'],
      categoryId: null,
    })
    await flushPromises()

    expect(api.createKbArticle).toHaveBeenCalledWith({
      scope: 'project',
      projectId: 5,
      title: '新文档',
      summary: '',
      body: '正文',
      tags: ['a'],
      categoryId: null,
    })
  })

  it('keeps a plain member read-only and requests published articles only', async () => {
    const page = await mountTab(makeProject('member'))

    expect(api.listKbArticles).toHaveBeenCalledWith({ projectId: 5, limit: 50 })
    expect(page.text()).toContain('Alpha 环境说明')
    expect(page.findAll('button').some((button) => button.text() === '新建文章')).toBe(false)
    expect(page.text()).toContain('你是项目成员')
  })
})
