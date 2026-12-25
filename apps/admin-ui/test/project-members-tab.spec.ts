// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElMessage, ElMessageBox, ElSelect } from 'element-plus'
import type { ProjectDetail, ProjectMember } from '@hundred-artisans/shared'
import MembersTab from '../src/pages/projects/MembersTab.vue'
import { api } from '../src/api'
import { formatDateTime } from '../src/pages/projects/project-ui'

vi.mock('../src/api')

/** jsdom has no ResizeObserver; Element Plus tables observe their container. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

/** Longer than the tab's 300ms debounce, with headroom for slow CI machines. */
const SEARCH_WAIT_MS = 350
const PROJECT_ID = 11

let mountedWrappers: VueWrapper[] = []

function makeProject(overrides: Partial<ProjectDetail> = {}): ProjectDetail {
  return {
    id: PROJECT_ID,
    name: '统一邮件',
    description: '',
    isSystem: false,
    accessRole: 'owner',
    memberCount: 2,
    ownerCount: 1,
    integrationEnabledCount: 0,
    integrationTotal: 7,
    updatedAt: '2026-12-01T08:00:00.000Z',
    createdAt: '2026-11-01T08:00:00.000Z',
    createdBy: 1,
    canManageMembers: true,
    canManageIntegrations: true,
    canDelete: false,
    orgUnitId: null,
    orgUnitName: null,
    ...overrides,
  }
}

function makeMember(
  userId: number,
  username: string,
  overrides: Partial<ProjectMember> = {},
): ProjectMember {
  return {
    userId,
    username,
    displayName: username,
    role: 'member',
    isAdmin: false,
    status: 'active',
    createdAt: '2026-12-01T08:00:00.000Z',
    ...overrides,
  }
}

function mountTab(project: ProjectDetail): VueWrapper {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = ResizeObserverStub
  }
  const wrapper = mount(MembersTab, {
    props: { project },
    global: { plugins: [ElementPlus] },
  })
  mountedWrappers.push(wrapper)
  return wrapper
}

afterEach(() => {
  for (const wrapper of mountedWrappers) {
    wrapper.unmount()
  }
  mountedWrappers = []
  vi.restoreAllMocks()
})

beforeEach(() => {
  vi.resetAllMocks()
})

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function buttonWithText(wrapper: VueWrapper, text: string) {
  const button = wrapper.findAll('button').find((candidate) => candidate.text().includes(text))
  if (button === undefined) throw new Error(`button containing "${text}" not found`)
  return button
}

function bodyRows(wrapper: VueWrapper) {
  return wrapper.findAll('.el-table__row')
}

function rowOf(wrapper: VueWrapper, username: string) {
  const row = bodyRows(wrapper).find((candidate) => candidate.text().includes(username))
  if (row === undefined) throw new Error(`row containing "${username}" not found`)
  return row
}

function dialogByTitle(wrapper: VueWrapper, title: string) {
  const dialog = wrapper.findAll('.el-dialog').find((candidate) => candidate.text().includes(title))
  if (dialog === undefined) throw new Error(`dialog "${title}" not found`)
  return dialog
}

function dialogButton(wrapper: VueWrapper, title: string, label: string) {
  const button = dialogByTitle(wrapper, title)
    .findAll('button')
    .find((candidate) => candidate.text().trim() === label)
  if (button === undefined) throw new Error(`button "${label}" in dialog "${title}" not found`)
  return button
}

/** The add dialog's remote-search select is the only one with `remote`. */
function remoteSelectOf(wrapper: VueWrapper) {
  const select = wrapper.findAllComponents(ElSelect).find((candidate) => candidate.props('remote') === true)
  if (select === undefined) throw new Error('remote select not found')
  return select
}

/**
 * Element Plus exposes the remote lookup as the `remoteMethod` *prop*, not an
 * emitted event; driving it through the prop exercises the same handler the
 * select calls while the user types.
 */
function remoteSearchOf(wrapper: VueWrapper): (query: string) => void {
  const remoteMethod = remoteSelectOf(wrapper).props('remoteMethod')
  if (typeof remoteMethod !== 'function') throw new Error('remoteMethod prop not found')
  return remoteMethod as (query: string) => void
}

describe('MembersTab', () => {
  it('renders the member list read-only without any edit controls', async () => {
    vi.mocked(api.listProjectMembers).mockResolvedValue({
      members: [
        makeMember(2, 'bob', { displayName: 'Bob', status: 'disabled' }),
        makeMember(1, 'alice', { displayName: 'Alice', role: 'owner', isAdmin: true }),
      ],
    })

    const wrapper = mountTab(makeProject({ canManageMembers: false }))
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain('Alice')
    expect(text).toContain('alice')
    expect(text).toContain('负责人')
    expect(text).toContain('管理员')
    expect(text).toContain('停用')
    expect(text).toContain(formatDateTime('2026-12-01T08:00:00.000Z'))

    // Owners sort before members even though the API returned them last.
    expect(bodyRows(wrapper)).toHaveLength(2)
    expect(bodyRows(wrapper)[0].text()).toContain('alice')
    expect(bodyRows(wrapper)[1].text()).toContain('bob')

    // A plain member sees no add button, no role selects and no remove action.
    expect(text).not.toContain('添加成员')
    expect(text).not.toContain('移除')
    expect(wrapper.findAllComponents(ElSelect)).toHaveLength(0)
    expect(wrapper.findAll('button')).toHaveLength(0)
  })

  it('shows add, role and remove controls when the project is manageable', async () => {
    vi.mocked(api.listProjectMembers).mockResolvedValue({
      members: [
        makeMember(1, 'alice', { role: 'owner' }),
        makeMember(2, 'bob'),
      ],
    })

    const wrapper = mountTab(makeProject())
    await flushPromises()

    expect(buttonWithText(wrapper, '添加成员').exists()).toBe(true)
    for (const username of ['alice', 'bob']) {
      const row = rowOf(wrapper, username)
      expect(row.findComponent(ElSelect).exists()).toBe(true)
      expect(
        row.findAll('button').some((candidate) => candidate.text().trim() === '移除'),
      ).toBe(true)
    }
  })

  it('adds a member through the api after a debounced candidate search', async () => {
    const newMember = makeMember(7, 'carol', { displayName: 'Carol', role: 'owner' })
    vi.mocked(api.listProjectMembers)
      .mockResolvedValueOnce({ members: [makeMember(1, 'alice', { role: 'owner' })] })
      .mockResolvedValueOnce({
        members: [makeMember(1, 'alice', { role: 'owner' }), newMember],
      })
    vi.mocked(api.searchMemberCandidates).mockResolvedValue({
      candidates: [{ id: 7, username: 'carol', displayName: 'Carol' }],
    })
    vi.mocked(api.addProjectMember).mockResolvedValue({ member: newMember })

    const wrapper = mountTab(makeProject())
    await flushPromises()

    await buttonWithText(wrapper, '添加成员').trigger('click')
    await flushPromises()

    remoteSearchOf(wrapper)('car')
    await wait(SEARCH_WAIT_MS)
    await flushPromises()
    expect(api.searchMemberCandidates).toHaveBeenCalledWith(PROJECT_ID, 'car')

    remoteSelectOf(wrapper).vm.$emit('update:modelValue', 7)
    await flushPromises()
    const dialog = dialogByTitle(wrapper, '添加成员')
    const roleSelect = dialog
      .findAllComponents(ElSelect)
      .find((candidate: VueWrapper) => (candidate.props() as Record<string, unknown>).remote !== true)
    if (roleSelect === undefined) throw new Error('role select not found')
    roleSelect.vm.$emit('update:modelValue', 'owner')
    await flushPromises()

    await dialogButton(wrapper, '添加成员', '添加').trigger('click')
    await flushPromises()

    expect(api.addProjectMember).toHaveBeenCalledWith(PROJECT_ID, 7, 'owner')
    // Initial load plus the refresh after the successful add.
    expect(api.listProjectMembers).toHaveBeenCalledTimes(2)
    expect(wrapper.emitted('changed')).toHaveLength(1)
    expect(wrapper.text()).toContain('Carol')
  })

  it('maps member_exists inside the add dialog and keeps it open', async () => {
    vi.mocked(api.listProjectMembers).mockResolvedValue({
      members: [makeMember(1, 'alice', { role: 'owner' })],
    })
    vi.mocked(api.searchMemberCandidates).mockResolvedValue({
      candidates: [{ id: 7, username: 'carol', displayName: 'Carol' }],
    })
    vi.mocked(api.addProjectMember).mockRejectedValueOnce(
      Object.assign(new Error('exists'), { code: 'member_exists' }),
    )

    const wrapper = mountTab(makeProject())
    await flushPromises()
    await buttonWithText(wrapper, '添加成员').trigger('click')
    await flushPromises()

    remoteSearchOf(wrapper)('car')
    await wait(SEARCH_WAIT_MS)
    await flushPromises()
    remoteSelectOf(wrapper).vm.$emit('update:modelValue', 7)
    await flushPromises()

    await dialogButton(wrapper, '添加成员', '添加').trigger('click')
    await flushPromises()

    expect(dialogByTitle(wrapper, '添加成员').text()).toContain('该用户已经是项目成员')
    expect(api.listProjectMembers).toHaveBeenCalledTimes(1)
  })

  it('keeps the owner role and shows the last-owner message when demotion is rejected', async () => {
    vi.mocked(api.listProjectMembers).mockResolvedValue({
      members: [
        makeMember(1, 'alice', { role: 'owner' }),
        makeMember(2, 'bob'),
      ],
    })
    vi.mocked(api.updateProjectMemberRole).mockRejectedValueOnce(
      Object.assign(new Error('last owner'), { code: 'last_owner' }),
    )
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    const errorToast = vi.spyOn(ElMessage, 'error')
    try {
      const wrapper = mountTab(makeProject())
      await flushPromises()

      rowOf(wrapper, 'alice').findComponent(ElSelect).vm.$emit('change', 'member')
      await flushPromises()

      expect(confirm).toHaveBeenCalledTimes(1)
      expect(confirm.mock.calls[0][2]).toMatchObject({
        type: 'warning',
        confirmButtonType: 'danger',
      })
      expect(api.updateProjectMemberRole).toHaveBeenCalledWith(PROJECT_ID, 1, 'member')
      expect(errorToast).toHaveBeenCalledWith('项目至少保留一名负责人')
      // The rejected change must not stick: the row still shows the owner role.
      expect(rowOf(wrapper, 'alice').findComponent(ElSelect).props('modelValue')).toBe('owner')
    } finally {
      confirm.mockRestore()
      errorToast.mockRestore()
    }
  })

  it('shows a retry state when loading fails and recovers on retry', async () => {
    vi.mocked(api.listProjectMembers)
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({
        members: [makeMember(1, 'alice', { displayName: 'Alice', role: 'owner' })],
      })

    const wrapper = mountTab(makeProject())
    await flushPromises()

    expect(wrapper.text()).toContain('成员列表加载失败，请重试')
    await buttonWithText(wrapper, '重试').trigger('click')
    await flushPromises()

    expect(api.listProjectMembers).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('Alice')
    expect(wrapper.text()).not.toContain('成员列表加载失败')
  })

  it('debounces remote search and never queries below two characters', async () => {
    vi.mocked(api.listProjectMembers).mockResolvedValue({
      members: [makeMember(1, 'alice', { role: 'owner' })],
    })
    vi.mocked(api.searchMemberCandidates).mockResolvedValue({ candidates: [] })

    const wrapper = mountTab(makeProject())
    await flushPromises()
    await buttonWithText(wrapper, '添加成员').trigger('click')
    await flushPromises()

    const remoteSearch = remoteSearchOf(wrapper)
    remoteSearch('a')
    await wait(SEARCH_WAIT_MS)
    expect(api.searchMemberCandidates).not.toHaveBeenCalled()

    // Two rapid keystrokes collapse into one request for the final query.
    remoteSearch('ali')
    remoteSearch('alic')
    await wait(SEARCH_WAIT_MS)
    await flushPromises()
    expect(api.searchMemberCandidates).toHaveBeenCalledTimes(1)
    expect(api.searchMemberCandidates).toHaveBeenCalledWith(PROJECT_ID, 'alic')
  })
})
