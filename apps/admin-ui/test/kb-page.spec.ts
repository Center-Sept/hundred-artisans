// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import type {
  KbArticleSummary,
  KbCategory,
  OrgUnitNode,
  ProjectSummary,
  UserSummary,
} from '@hundred-artisans/shared'
import KnowledgePage from '../src/pages/kb/KnowledgePage.vue'
import KbArticleEditor from '../src/pages/kb/KbArticleEditor.vue'
import { api } from '../src/api'
import { clearSession, setCurrentUser } from '../src/session'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listKbCategories: vi.fn(),
      listKbArticles: vi.fn(),
      listMyKbArticles: vi.fn(),
      listAdminKbArticles: vi.fn(),
      createKbArticle: vi.fn(),
      listProjects: vi.fn(),
      getMyOrg: vi.fn(),
      getOrgTree: vi.fn(),
    },
  }
})

const NOW = '2026-12-10T02:00:00.000Z'
const Blank = { template: '<div />' }

function makeUser(isAdmin: boolean): UserSummary {
  return {
    id: isAdmin ? 1 : 3,
    username: isAdmin ? 'root' : 'bob',
    displayName: isAdmin ? 'Root' : 'Bob',
    roleId: isAdmin ? 1 : 2,
    status: 'active',
    mustChangePassword: false,
    isAdmin,
  }
}

function makeArticle(overrides: Partial<KbArticleSummary> = {}): KbArticleSummary {
  return {
    id: 1,
    title: '团队入职指南',
    summary: '欢迎加入团队',
    tags: ['入职'],
    scope: 'tenant',
    projectId: null,
    projectName: null,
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
    ...overrides,
  }
}

const category: KbCategory = {
  id: 4,
  slug: 'guides',
  name: '使用指南',
  description: '',
  sortOrder: 0,
  articleCount: 1,
  createdAt: NOW,
  updatedAt: NOW,
}

const project: ProjectSummary = {
  id: 9,
  name: 'Alpha',
  description: '',
  isSystem: false,
  accessRole: 'owner',
  memberCount: 1,
  ownerCount: 1,
  integrationEnabledCount: 0,
  integrationTotal: 7,
  updatedAt: NOW,
}

const unit: OrgUnitNode = {
  id: 3,
  parentId: null,
  name: '研发部',
  kind: 'department',
  sort: 0,
  status: 'active',
  memberCount: 2,
  childCount: 0,
  projectCount: 0,
  children: [],
}

let wrapper: VueWrapper | null = null

function makeRouter(): Router {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/kb', component: Blank },
      { path: '/kb/:articleId(\\d+)', component: Blank },
      { path: '/:pathMatch(.*)*', component: Blank },
    ],
  })
}

async function mountPage(): Promise<VueWrapper> {
  wrapper = mount(KnowledgePage, {
    global: { plugins: [ElementPlus, makeRouter()] },
  })
  await flushPromises()
  return wrapper
}

function baseMocks(): void {
  vi.mocked(api.listKbCategories).mockResolvedValue({ categories: [category] })
  vi.mocked(api.listKbArticles).mockResolvedValue({
    articles: [makeArticle()],
    total: 1,
    limit: 20,
    offset: 0,
  })
  vi.mocked(api.listProjects).mockResolvedValue({ projects: [] })
  vi.mocked(api.getMyOrg).mockResolvedValue({ memberships: [] })
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  clearSession()
  vi.clearAllMocks()
})

describe('KnowledgePage', () => {
  it('shows the four scope tabs and the readable article list to a non-admin', async () => {
    setCurrentUser(makeUser(false))
    baseMocks()

    const page = await mountPage()

    expect(page.text()).toContain('知识库')
    expect(page.text()).toContain('团队入职指南')
    expect(page.text()).toContain('使用指南')
    for (const label of ['全部', '租户', '项目', '群组', '我的']) {
      expect(page.text()).toContain(label)
    }
    // 非管理员看不到管理视图与分类维护入口。
    expect(page.text()).not.toContain('管理视图')
    expect(page.text()).not.toContain('新建分类')
    expect(api.listKbArticles).toHaveBeenCalledWith({ limit: 20, offset: 0 })
    // 无项目、无管理单元时，新建只提供「我的」这一个位置。
    expect(
      page.findComponent(KbArticleEditor).props('scopeOptions').map((option) => option.scope),
    ).toEqual(['user'])
  })

  it('loads personal drafts from /api/kb/mine on the 我的 tab', async () => {
    setCurrentUser(makeUser(false))
    baseMocks()
    vi.mocked(api.listMyKbArticles).mockResolvedValue({
      articles: [
        makeArticle({ id: 2, title: '我的草稿', scope: 'user', ownerUsername: 'bob', status: 'draft' }),
      ],
      total: 1,
      limit: 20,
      offset: 0,
    })

    const page = await mountPage()
    const tab = page.findAll('.el-tabs__item').find((item) => item.text() === '我的')
    expect(tab).toBeDefined()
    await tab!.trigger('click')
    await flushPromises()

    expect(api.listMyKbArticles).toHaveBeenCalledWith({
      q: undefined,
      categoryId: undefined,
      limit: 20,
      offset: 0,
    })
    expect(page.text()).toContain('我的草稿')
    expect(page.text()).toContain('草稿')
  })

  it('passes the search term and resets pagination', async () => {
    setCurrentUser(makeUser(false))
    baseMocks()

    const page = await mountPage()
    await page.find('.kb-page__search input').setValue('入职')
    const search = page.findAll('button').find((button) => button.text() === '搜索')
    expect(search).toBeDefined()
    await search!.trigger('click')
    await flushPromises()

    expect(api.listKbArticles).toHaveBeenLastCalledWith({ q: '入职', limit: 20, offset: 0 })
  })

  it('lets an admin switch to the all-status management view', async () => {
    setCurrentUser(makeUser(true))
    baseMocks()
    vi.mocked(api.listProjects).mockResolvedValue({ projects: [project] })
    vi.mocked(api.getOrgTree).mockResolvedValue({ tree: [unit] })
    vi.mocked(api.listAdminKbArticles).mockResolvedValue({
      articles: [makeArticle({ id: 8, title: '还没发布的草稿', status: 'draft' })],
      total: 1,
      limit: 20,
      offset: 0,
    })

    const page = await mountPage()
    expect(page.text()).toContain('管理视图')
    expect(page.text()).toContain('新建分类')
    // 管理员可选的存放位置覆盖四级：我的 / 租户 / 项目 / 群组。
    expect(
      page.findComponent(KbArticleEditor).props('scopeOptions').map((option) => option.scope),
    ).toEqual(['user', 'tenant', 'project', 'group'])

    await page.find('.el-switch').trigger('click')
    await flushPromises()

    expect(api.listAdminKbArticles).toHaveBeenCalledWith({ limit: 20, offset: 0 })
    expect(page.text()).toContain('还没发布的草稿')
    expect(page.text()).toContain('草稿')
  })

  it('creates a personal article through the editor', async () => {
    setCurrentUser(makeUser(false))
    baseMocks()
    vi.mocked(api.createKbArticle).mockResolvedValue({ article: makeArticle({ scope: 'user' }) })

    const page = await mountPage()
    const open = page.findAll('button').find((button) => button.text() === '新建文章')
    expect(open).toBeDefined()
    await open!.trigger('click')

    page.findComponent(KbArticleEditor).vm.$emit('submit', {
      scope: 'user',
      title: '新笔记',
      summary: '',
      body: '正文',
      tags: [],
      categoryId: null,
    })
    await flushPromises()

    expect(api.createKbArticle).toHaveBeenCalledWith({
      scope: 'user',
      title: '新笔记',
      summary: '',
      body: '正文',
      tags: [],
      categoryId: null,
    })
  })
})
