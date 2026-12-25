// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type DOMWrapper, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElMessage } from 'element-plus'
import type { ProjectDetail, ProjectSummary, UserSummary } from '@hundred-artisans/shared'
import ProjectListPage from '../src/pages/projects/ProjectListPage.vue'
import { api, ApiError } from '../src/api'
import { clearSession } from '../src/session'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listProjects: vi.fn(),
      createProject: vi.fn(),
    },
  }
})

const routerPush = vi.hoisted(() => vi.fn())
vi.mock('vue-router', () => ({ useRouter: () => ({ push: routerPush }) }))

const admin: UserSummary = {
  id: 1,
  username: 'admin',
  displayName: '管理员',
  roleId: 1,
  status: 'active',
  mustChangePassword: false,
  isAdmin: true,
}

function summary(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: 1,
    name: '默认项目',
    description: '系统默认项目',
    isSystem: true,
    accessRole: 'admin',
    memberCount: 3,
    ownerCount: 1,
    integrationEnabledCount: 2,
    integrationTotal: 7,
    updatedAt: '2026-12-05T02:00:00.000Z',
    ...overrides,
  }
}

function mountPage(): VueWrapper {
  return mount(ProjectListPage, { global: { plugins: [ElementPlus] } })
}

function buttonWithText(wrapper: VueWrapper | DOMWrapper<Element>, text: string) {
  const button = wrapper.findAll('button').find((candidate) => candidate.text().includes(text))
  if (button === undefined) throw new Error(`button containing "${text}" not found`)
  return button
}

afterEach(() => {
  clearSession()
  routerPush.mockReset()
  vi.restoreAllMocks()
  vi.mocked(api.listProjects).mockReset()
  vi.mocked(api.createProject).mockReset()
})

describe('ProjectListPage', () => {
  it('renders project cards with role, counts and recent update', async () => {
    vi.mocked(api.listProjects).mockResolvedValue({
      projects: [summary(), summary({ id: 2, name: '企业运维', isSystem: false, accessRole: 'owner' })],
    })
    const wrapper = mountPage()
    await flushPromises()

    const cards = wrapper.findAll('.project-card')
    expect(cards).toHaveLength(2)
    expect(cards[0]!.text()).toContain('默认项目')
    expect(cards[0]!.text()).toContain('管理员')
    expect(cards[0]!.text()).toContain('2 / 7')
    expect(cards[1]!.text()).toContain('企业运维')
    expect(cards[1]!.text()).toContain('项目负责人')
  })

  it('navigates to the detail page when a card is clicked', async () => {
    vi.mocked(api.listProjects).mockResolvedValue({ projects: [summary()] })
    const wrapper = mountPage()
    await flushPromises()

    await wrapper.find('.project-card').trigger('click')
    expect(routerPush).toHaveBeenCalledWith('/projects/1')
  })

  it('shows the create entry only to administrators', async () => {
    vi.mocked(api.listProjects).mockResolvedValue({ projects: [] })

    const wrapper = mountPage()
    await flushPromises()
    expect(wrapper.text()).toContain('新建项目')

    clearSession()
    const { setCurrentUser } = await import('../src/session')
    setCurrentUser({ ...admin, id: 2, username: 'bob', isAdmin: false })
    const nonAdmin = mountPage()
    await flushPromises()
    expect(nonAdmin.text()).not.toContain('新建项目')

    wrapper.unmount()
    nonAdmin.unmount()
  })

  it('creates a project from the dialog and opens it', async () => {
    vi.mocked(api.listProjects).mockResolvedValue({ projects: [] })
    vi.mocked(api.createProject).mockResolvedValue({
      project: {
        ...summary({ id: 9, name: '新项目', isSystem: false }),
        createdAt: '2026-12-05T00:00:00.000Z',
        createdBy: 1,
        canManageMembers: true,
        canManageIntegrations: true,
        canDelete: true,
      } as ProjectDetail,
    })
    const { setCurrentUser } = await import('../src/session')
    setCurrentUser(admin)
    const wrapper = mountPage()
    await flushPromises()

    await buttonWithText(wrapper, '新建项目').trigger('click')
    await flushPromises()
    const dialog = wrapper.find('.el-dialog')
    expect(dialog.exists()).toBe(true)
    await dialog.find('input').setValue('  新项目  ')
    await dialog.find('textarea').setValue('项目说明')
    await buttonWithText(dialog, '创建').trigger('click')
    await flushPromises()

    expect(api.createProject).toHaveBeenCalledWith({ name: '新项目', description: '项目说明' })
    expect(routerPush).toHaveBeenCalledWith('/projects/9')
    wrapper.unmount()
  })

  it('keeps the dialog open and explains a duplicate name', async () => {
    vi.mocked(api.listProjects).mockResolvedValue({ projects: [] })
    vi.mocked(api.createProject).mockRejectedValue(new ApiError(409, 'name_taken'))
    const error = vi.spyOn(ElMessage, 'error')
    const { setCurrentUser } = await import('../src/session')
    setCurrentUser(admin)
    const wrapper = mountPage()
    await flushPromises()

    await buttonWithText(wrapper, '新建项目').trigger('click')
    await flushPromises()
    const dialog = wrapper.find('.el-dialog')
    await dialog.find('input').setValue('重复项目')
    await buttonWithText(dialog, '创建').trigger('click')
    await flushPromises()

    expect(error).toHaveBeenCalledWith('项目名称已存在，请换一个')
    expect(wrapper.find('.el-dialog').exists()).toBe(true)
    wrapper.unmount()
  })

  it('shows a failure banner and reloads on retry', async () => {
    vi.mocked(api.listProjects)
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({ projects: [summary()] })
    const wrapper = mountPage()
    await flushPromises()

    expect(wrapper.text()).toContain('项目列表加载失败')
    await buttonWithText(wrapper, '重新加载').trigger('click')
    await flushPromises()

    expect(wrapper.findAll('.project-card')).toHaveLength(1)
    wrapper.unmount()
  })

  it('shows an empty state when the user has no projects', async () => {
    vi.mocked(api.listProjects).mockResolvedValue({ projects: [] })
    const wrapper = mountPage()
    await flushPromises()

    expect(wrapper.text()).toContain('还没有可访问的项目')
    wrapper.unmount()
  })
})
