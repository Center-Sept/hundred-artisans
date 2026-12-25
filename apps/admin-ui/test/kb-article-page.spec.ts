// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElMessageBox } from 'element-plus'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import type { KbArticleDetail } from '@hundred-artisans/shared'
import KnowledgeArticlePage from '../src/pages/kb/KnowledgeArticlePage.vue'
import { api, ApiError } from '../src/api'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      getKbArticle: vi.fn(),
      listKbCategories: vi.fn(),
      publishKbArticle: vi.fn(),
      archiveKbArticle: vi.fn(),
      restoreKbArticle: vi.fn(),
      updateKbArticle: vi.fn(),
      listKbRevisions: vi.fn(),
      revertKbArticle: vi.fn(),
    },
  }
})

vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, confirm: vi.fn() } }
})

const NOW = '2026-12-10T02:00:00.000Z'

function makeDetail(overrides: Partial<KbArticleDetail> = {}): KbArticleDetail {
  return {
    id: 7,
    title: '发信限频说明',
    summary: '介绍发信策略',
    tags: ['限频'],
    scope: 'tenant',
    projectId: null,
    projectName: null,
    orgUnitId: null,
    orgUnitName: null,
    ownerUserId: null,
    ownerUsername: null,
    categoryId: null,
    categoryName: null,
    status: 'draft',
    version: 1,
    importSource: null,
    createdBy: 1,
    createdByUsername: 'root',
    createdAt: NOW,
    updatedAt: NOW,
    publishedAt: null,
    body: '# 标题\n正文 **加粗**',
    bodyHtml: '<h2>小节</h2><p>正文 <strong>加粗</strong></p>',
    canManage: true,
    ...overrides,
  }
}

let wrapper: VueWrapper | null = null

async function mountAt(): Promise<VueWrapper> {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/kb', component: { template: '<div />' } },
      { path: '/kb/:articleId(\\d+)', component: { template: '<div />' } },
    ],
  })
  await router.push('/kb/7')
  await router.isReady()
  wrapper = mount(KnowledgeArticlePage, {
    global: { plugins: [ElementPlus, router] },
  })
  await flushPromises()
  return wrapper
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.clearAllMocks()
})

describe('KnowledgeArticlePage', () => {
  it('renders the sanitized html body and manage actions for a manager', async () => {
    vi.mocked(api.getKbArticle).mockResolvedValue({ article: makeDetail() })
    vi.mocked(api.listKbCategories).mockResolvedValue({ categories: [] })

    const page = await mountAt()

    expect(page.text()).toContain('发信限频说明')
    expect(page.text()).toContain('介绍发信策略')
    expect(page.text()).toContain('草稿')
    expect(page.find('.kb-article__body strong').text()).toBe('加粗')
    const labels = page.findAll('button').map((button) => button.text())
    expect(labels).toContain('编辑')
    expect(labels).toContain('发布')
    expect(labels).toContain('归档')
    expect(labels).toContain('历史版本')
  })

  it('hides manage actions from a reader', async () => {
    vi.mocked(api.getKbArticle).mockResolvedValue({
      article: makeDetail({ canManage: false, status: 'published' }),
    })
    vi.mocked(api.listKbCategories).mockResolvedValue({ categories: [] })

    const page = await mountAt()

    const labels = page.findAll('button').map((button) => button.text())
    expect(labels).not.toContain('编辑')
    expect(labels).not.toContain('发布')
    expect(labels).not.toContain('历史版本')
  })

  it('publishes after confirmation and reloads the article', async () => {
    vi.mocked(api.getKbArticle).mockResolvedValue({ article: makeDetail() })
    vi.mocked(api.listKbCategories).mockResolvedValue({ categories: [] })
    vi.mocked(ElMessageBox.confirm).mockResolvedValue('confirm' as never)
    vi.mocked(api.publishKbArticle).mockResolvedValue({
      article: makeDetail({ status: 'published' }),
    })

    const page = await mountAt()
    const publish = page.findAll('button').find((button) => button.text() === '发布')
    expect(publish).toBeDefined()
    await publish!.trigger('click')
    await flushPromises()

    expect(api.publishKbArticle).toHaveBeenCalledWith(7)
    expect(vi.mocked(api.getKbArticle).mock.calls.length).toBeGreaterThan(1)
  })

  it('shows the anti-enumeration message for a 404', async () => {
    vi.mocked(api.getKbArticle).mockRejectedValue(new ApiError(404, 'article_not_found'))
    vi.mocked(api.listKbCategories).mockRejectedValue(new ApiError(404, 'article_not_found'))

    const page = await mountAt()

    expect(page.text()).toContain('文章不存在，或你没有访问权限')
    expect(page.text()).not.toContain('发信限频说明')
  })
})
