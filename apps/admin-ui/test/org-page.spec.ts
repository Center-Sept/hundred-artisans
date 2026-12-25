// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElMessageBox } from 'element-plus'
import type { MyOrgMembership, OrgMembershipView, OrgUnitDetail, OrgUnitNode } from '@hundred-artisans/shared'
import OrgPage from '../src/pages/OrgPage.vue'
import { api, ApiError } from '../src/api'
import { clearSession, setCurrentUser } from '../src/session'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      getOrgTree: vi.fn(),
      getMyOrg: vi.fn(),
      getOrgUnit: vi.fn(),
      listProjects: vi.fn(),
      createOrgUnit: vi.fn(),
      updateOrgUnit: vi.fn(),
      moveOrgUnit: vi.fn(),
      archiveOrgUnit: vi.fn(),
      listOrgCandidates: vi.fn(),
      addOrgMembership: vi.fn(),
      updateOrgMembership: vi.fn(),
      endOrgMembership: vi.fn(),
    },
  }
})

vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, confirm: vi.fn() } }
})

/** jsdom has no ResizeObserver; Element Plus tree/dialog internals may observe. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const originalResizeObserver = globalThis.ResizeObserver

const NOW = '2026-12-10T02:00:00.000Z'

function unit(
  id: number,
  parentId: number | null,
  name: string,
  kind: OrgUnitNode['kind'],
  memberCount: number,
  children: OrgUnitNode[] = [],
): OrgUnitNode {
  return {
    id,
    parentId,
    name,
    kind,
    sort: 0,
    status: 'active',
    memberCount,
    childCount: children.length,
    projectCount: 0,
    children,
  }
}

const tree: OrgUnitNode[] = [
  unit(1, null, '企业', 'group', 2, [unit(2, 1, '研发中心', 'company', 2)]),
]

const aliceMembership: OrgMembershipView = {
  id: 11,
  userId: 2,
  username: 'alice',
  displayName: 'Alice',
  userStatus: 'active',
  title: '平台组长',
  role: 'member',
  isPrimary: true,
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  effectiveTo: null,
  active: true,
  createdAt: NOW,
  updatedAt: NOW,
}

const bobMembership: OrgMembershipView = {
  ...aliceMembership,
  id: 12,
  userId: 3,
  username: 'bob',
  displayName: 'Bob',
  title: '',
  role: 'manager',
  isPrimary: false,
}

const myMembership: MyOrgMembership = {
  id: 21,
  orgUnitId: 2,
  orgUnitName: '研发中心',
  orgUnitKind: 'company',
  unitPath: ['企业', '研发中心'],
  title: '研发负责人',
  role: 'manager',
  isPrimary: true,
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  effectiveTo: null,
}

function detail(overrides: Partial<OrgUnitDetail> = {}): OrgUnitDetail {
  return {
    unit: tree[0]!.children[0]!,
    members: [aliceMembership, bobMembership],
    projects: [{ id: 5, name: '团队 dsh', isSystem: false }],
    canManageMembers: true,
    canManageUnit: true,
    ...overrides,
  }
}

let wrapper: VueWrapper | null = null

beforeEach(() => {
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver
  setCurrentUser({
    id: 1,
    username: 'root',
    displayName: 'Root',
    roleId: 1,
    status: 'active',
    mustChangePassword: false,
    isAdmin: true,
  })
  vi.mocked(api.getOrgTree).mockResolvedValue({ tree })
  vi.mocked(api.getMyOrg).mockResolvedValue({ memberships: [myMembership] })
  vi.mocked(api.getOrgUnit).mockResolvedValue({ unit: detail() })
  vi.mocked(api.listProjects).mockResolvedValue({ projects: [] })
  vi.mocked(ElMessageBox.confirm).mockResolvedValue('confirm' as never)
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  clearSession()
  vi.clearAllMocks()
  if (originalResizeObserver === undefined) {
    Reflect.deleteProperty(globalThis, 'ResizeObserver')
  } else {
    globalThis.ResizeObserver = originalResizeObserver
  }
})

async function mountPage(): Promise<VueWrapper> {
  wrapper = mount(OrgPage, {
    global: {
      plugins: [ElementPlus],
      stubs: { RouterLink: { template: '<a><slot /></a>' } },
    },
  })
  await flushPromises()
  return wrapper
}

function buttonTexts(page: VueWrapper): string[] {
  return page.findAll('button').map((button) => button.text())
}

async function selectUnit(page: VueWrapper, name: string): Promise<void> {
  const node = page
    .findAll('.el-tree-node__content')
    .find((candidate) => candidate.text().includes(name))
  expect(node).toBeDefined()
  await node!.trigger('click')
  await flushPromises()
}

describe('OrgPage', () => {
  it('renders the tree, my posts and the selected unit with admin capabilities', async () => {
    const page = await mountPage()

    expect(page.text()).toContain('企业')
    expect(page.text()).toContain('研发中心')
    expect(page.text()).toContain('我的岗位')
    expect(page.text()).toContain('企业 / 研发中心')
    expect(page.text()).toContain('研发负责人')
    // 主岗 tag next to the post.
    expect(page.text()).toContain('主岗')

    await selectUnit(page, '研发中心')

    expect(api.getOrgUnit).toHaveBeenCalledWith(2)
    expect(page.text()).toContain('2 名成员')
    expect(page.text()).toContain('Alice')
    expect(page.text()).toContain('@alice')
    expect(page.text()).toContain('平台组长')
    expect(page.text()).toContain('负责人')

    const labels = buttonTexts(page)
    expect(labels).toEqual(expect.arrayContaining(['新建子单元', '编辑', '移动', '归档', '添加成员']))
    expect(page.text()).toContain('团队 dsh')
    expect(page.text()).toContain('绑定只表示归属')
  })

  it('gives a unit manager member management without unit control or primary changes', async () => {
    setCurrentUser({
      id: 2,
      username: 'alice',
      displayName: 'Alice',
      roleId: 2,
      status: 'active',
      mustChangePassword: false,
      isAdmin: false,
    })
    vi.mocked(api.getOrgUnit).mockResolvedValue({
      unit: detail({ canManageMembers: true, canManageUnit: false }),
    })

    const page = await mountPage()
    await selectUnit(page, '研发中心')

    const labels = buttonTexts(page)
    expect(labels).toContain('添加成员')
    expect(labels).not.toContain('新建子单元')
    expect(labels).not.toContain('移动')
    expect(labels).not.toContain('归档')
    expect(labels).not.toContain('设为主岗')
    // 普通成员行可编辑/结束，负责人行不可代管（唯一的“编辑”来自 alice 行）。
    expect(labels.filter((label) => label === '编辑')).toHaveLength(1)
    expect(labels.filter((label) => label === '结束任职')).toHaveLength(1)
    expect(api.listProjects).not.toHaveBeenCalled()
  })

  it('reports a non-member detail as no access instead of an empty unit', async () => {
    setCurrentUser({
      id: 3,
      username: 'bob',
      displayName: 'Bob',
      roleId: 2,
      status: 'active',
      mustChangePassword: false,
      isAdmin: false,
    })
    vi.mocked(api.getOrgUnit).mockRejectedValue(new ApiError(403, 'forbidden'))

    const page = await mountPage()
    await selectUnit(page, '研发中心')

    expect(page.text()).toContain('不是该单元的成员或负责人')
    expect(page.text()).not.toContain('Alice')
  })

  it('creates a root unit from the dialog and selects it afterwards', async () => {
    vi.mocked(api.createOrgUnit).mockResolvedValue({
      unit: {
        id: 9,
        parentId: null,
        name: '新集团',
        kind: 'group',
        sort: 0,
        status: 'active',
        memberCount: 0,
        childCount: 0,
        projectCount: 0,
      },
    })

    const page = await mountPage()
    const open = page.findAll('button').find((button) => button.text() === '新建根单元')
    expect(open).toBeDefined()
    await open!.trigger('click')
    await flushPromises()

    const input = page.find('.el-dialog input')
    expect(input.exists()).toBe(true)
    await input.setValue('新集团')
    const save = page.findAll('.el-dialog button').find((button) => button.text() === '保存')
    expect(save).toBeDefined()
    await save!.trigger('click')
    await flushPromises()

    expect(api.createOrgUnit).toHaveBeenCalledWith({
      parentId: null,
      name: '新集团',
      kind: 'group',
      sort: 0,
    })
    expect(api.getOrgUnit).toHaveBeenCalledWith(9)
  })

  it('ends a membership after confirmation and reloads the unit', async () => {
    const page = await mountPage()
    await selectUnit(page, '研发中心')

    const end = page.findAll('button').find((button) => button.text() === '结束任职')
    expect(end).toBeDefined()
    await end!.trigger('click')
    await flushPromises()

    expect(ElMessageBox.confirm).toHaveBeenCalled()
    expect(api.endOrgMembership).toHaveBeenCalledWith(11)
    expect(api.getOrgUnit).toHaveBeenCalledTimes(2)
  })
})
