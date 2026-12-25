// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElMessage, ElMessageBox, ElPagination, ElSelect, ElTable } from 'element-plus'
import UsersPage from '../src/pages/UsersPage.vue'
import { api, type UserListItem } from '../src/api'

vi.mock('../src/api')

// The page navigates to the audit trail with useRouter; the real router is not
// involved in these component tests.
const routerPush = vi.hoisted(() => vi.fn())
vi.mock('vue-router', () => ({ useRouter: () => ({ push: routerPush }) }))

/** jsdom has no ResizeObserver; Element Plus tables observe their container. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const NEW_PASSWORD = ['Newcomer', 'Pass', '1'].join('')
const SEARCH_PLACEHOLDER = '搜索用户名 / 显示名 / 角色名'

/** Every mounted page must be unmounted so its 15s poll timer cannot leak across tests. */
let mountedWrappers: VueWrapper[] = []

function mountPage(): VueWrapper {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = ResizeObserverStub
  }
  const wrapper = mount(UsersPage, {
    global: {
      plugins: [ElementPlus],
    },
  })
  mountedWrappers.push(wrapper)
  return wrapper
}

function unmountPage(wrapper: VueWrapper): void {
  mountedWrappers = mountedWrappers.filter((candidate) => candidate !== wrapper)
  wrapper.unmount()
}

afterEach(() => {
  for (const wrapper of mountedWrappers) {
    wrapper.unmount()
  }
  mountedWrappers = []
  vi.restoreAllMocks()
})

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

function rowButton(wrapper: VueWrapper, username: string, label: string) {
  const button = rowOf(wrapper, username)
    .findAll('button')
    .find((candidate) => candidate.text().trim() === label)
  if (button === undefined) throw new Error(`button "${label}" in row "${username}" not found`)
  return button
}

/**
 * Opens a row's "更多" dropdown and returns its teleported popper. The trigger's
 * aria-controls names the popper and aria-expanded tells whether it is already
 * open, so repeated lookups in one test never toggle the menu shut.
 */
async function openRowMenu(wrapper: VueWrapper, username: string): Promise<HTMLElement> {
  const trigger = rowOf(wrapper, username)
    .findAll('button')
    .find((candidate) => candidate.text().trim() === '更多')
  if (trigger === undefined) throw new Error(`"更多" in row "${username}" not found`)
  const triggerEl = trigger.element as HTMLElement
  if (triggerEl.getAttribute('aria-expanded') !== 'true') {
    await trigger.trigger('click')
    await flushPromises()
    // Element Plus flips the popper through its toggle timers, not just ticks.
    await new Promise((resolve) => setTimeout(resolve, 0))
    await flushPromises()
  }
  const popperId = triggerEl.getAttribute('aria-controls')
  const popper = popperId === null ? null : document.getElementById(popperId)
  if (popper === null) throw new Error(`menu popper for row "${username}" not found`)
  return popper
}

function menuItemsOf(popper: HTMLElement): HTMLElement[] {
  return Array.from(popper.querySelectorAll<HTMLElement>('.el-dropdown-menu__item'))
}

/** Opens the row menu and returns its item labels in order. */
async function rowMenuLabels(wrapper: VueWrapper, username: string): Promise<string[]> {
  const popper = await openRowMenu(wrapper, username)
  return menuItemsOf(popper).map((item) => item.textContent?.trim() ?? '')
}

/** Opens the row menu and returns the item with this label. */
async function rowMenuItem(
  wrapper: VueWrapper,
  username: string,
  label: string,
): Promise<HTMLElement> {
  const popper = await openRowMenu(wrapper, username)
  const item = menuItemsOf(popper).find((candidate) => candidate.textContent?.trim() === label)
  if (item === undefined) throw new Error(`menu item "${label}" in row "${username}" not found`)
  return item
}

function menuItemDisabled(item: HTMLElement): boolean {
  return item.getAttribute('aria-disabled') === 'true' || item.classList.contains('is-disabled')
}

/** Opens the row menu and clicks one item, the way an administrator would. */
async function clickRowMenuItem(
  wrapper: VueWrapper,
  username: string,
  label: string,
): Promise<void> {
  const item = await rowMenuItem(wrapper, username, label)
  item.click()
  await flushPromises()
}

/** Tag texts inside one row, so status assertions cannot be satisfied by action labels. */
function rowTags(wrapper: VueWrapper, username: string): string[] {
  return rowOf(wrapper, username)
    .findAll('.el-tag')
    .map((tag) => tag.text())
}

/** Emits the table's selection event directly: no checkbox geometry required. */
async function selectRows(wrapper: VueWrapper, rows: UserListItem[]): Promise<void> {
  wrapper.findComponent(ElTable).vm.$emit('selection-change', rows)
  await flushPromises()
}

function makeUser(
  id: number,
  username: string,
  overrides: Partial<UserListItem> = {},
): UserListItem {
  return {
    id,
    username,
    displayName: username,
    roleId: 2,
    status: 'active',
    mustChangePassword: false,
    roleName: '开发',
    lastLoginAt: null,
    ...overrides,
  }
}

function dialogByTitle(wrapper: VueWrapper, title: string) {
  const dialog = wrapper
    .findAll('.el-dialog')
    .find((candidate) => candidate.text().includes(title))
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

/** Mirrors the page's formatter so assertions do not depend on the CI timezone. */
function formatLocal(iso: string): string {
  const date = new Date(iso)
  const pad = (value: number) => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(api.listUsers).mockResolvedValue({
    users: [
      {
        id: 1,
        username: 'alice',
        displayName: 'Alice',
        roleId: 2,
        status: 'active',
        mustChangePassword: false,
        roleName: '开发',
        lastLoginAt: '2026-12-01T08:00:00.000Z',
      },
      {
        id: 2,
        username: 'bob',
        displayName: 'Bob',
        roleId: 3,
        status: 'disabled',
        mustChangePassword: false,
        roleName: '后端',
        lastLoginAt: null,
      },
    ],
  })
  vi.mocked(api.listRoles).mockResolvedValue({
    roles: [
      { id: 1, parentId: null, name: '管理员', kind: 'admin', approverRoleId: null, capabilities: {} },
      { id: 2, parentId: 1, name: '开发', kind: 'category', approverRoleId: null, capabilities: {} },
      { id: 3, parentId: 2, name: '后端', kind: 'subrole', approverRoleId: null, capabilities: {} },
    ],
  })
  vi.mocked(api.createUser).mockResolvedValue({
    user: {
      id: 3,
      username: 'newbie',
      displayName: 'New Bie',
      roleId: 2,
      status: 'active',
      mustChangePassword: true,
    },
  })
  vi.mocked(api.updateUser).mockResolvedValue({
    user: {
      id: 2,
      username: 'bob',
      displayName: 'Bob',
      roleId: 3,
      status: 'active',
      mustChangePassword: false,
    },
  })
  vi.mocked(api.resetPassword).mockResolvedValue(undefined)
  vi.mocked(api.listTenants).mockResolvedValue({
    tenants: [
      { userId: 1, username: 'alice', state: 'running', lastActiveAt: '2026-12-01T08:00:00.000Z' },
      { userId: 2, username: 'bob', state: 'stopped', lastActiveAt: null },
    ],
  })
  vi.mocked(api.restartTenant).mockResolvedValue({ state: 'running' })
  vi.mocked(api.stopTenant).mockResolvedValue({ state: 'stopped' })
  vi.mocked(api.deleteUser).mockResolvedValue(undefined)
})

describe('UsersPage', () => {
  it('renders the users returned by the api', async () => {
    const wrapper = mountPage()
    await flushPromises()

    expect(api.listUsers).toHaveBeenCalledTimes(1)
    const text = wrapper.text()
    expect(text).toContain('alice')
    expect(text).toContain('Alice')
    expect(text).toContain('开发')
    expect(text).toContain('bob')
    expect(text).toContain('账号状态')
    expect(text).toContain('容器状态')
    // Status tags are translated, never the raw API value; action-button labels
    // (停用 on an active row) cannot satisfy these row-scoped assertions.
    expect(rowTags(wrapper, 'alice')).toEqual(['启用', '运行中'])
    expect(rowTags(wrapper, 'bob')).toEqual(['停用', '已停止'])
    expect(text).not.toContain('disabled')
    expect(text).not.toContain('active')
    // Container actions live behind the row's 更多 menu: alice's running
    // container offers an enabled 重启; bob's stopped one offers 启动, disabled
    // because his account is disabled, and 停止 is disabled for a stopped container.
    expect(menuItemDisabled(await rowMenuItem(wrapper, 'alice', '重启'))).toBe(false)
    expect(menuItemDisabled(await rowMenuItem(wrapper, 'bob', '启动'))).toBe(true)
    expect(menuItemDisabled(await rowMenuItem(wrapper, 'bob', '停止'))).toBe(true)
  })

  it('opens the create dialog and submits without leaking the password', async () => {
    const consoleSpies = [
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'info'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'error'),
    ]
    const wrapper = mountPage()
    await flushPromises()

    await buttonWithText(wrapper, '新建用户').trigger('click')
    await flushPromises()

    await wrapper.find('input[placeholder="用户名"]').setValue('newbie')
    await wrapper.find('input[placeholder="显示名"]').setValue('New Bie')
    await wrapper.find('input[placeholder="初始密码"]').setValue(NEW_PASSWORD)

    await dialogButton(wrapper, '新建用户', '创建').trigger('click')
    await flushPromises()

    expect(api.createUser).toHaveBeenCalledWith({
      username: 'newbie',
      displayName: 'New Bie',
      password: NEW_PASSWORD,
      roleId: 2,
    })
    // The password must never reach the table or the console. It is shown only
    // in the dialog's one-time hand-off panel (covered by its own test).
    expect(wrapper.find('.el-table').text()).not.toContain(NEW_PASSWORD)

    for (const spy of consoleSpies) {
      for (const call of spy.mock.calls) {
        const serialized = call.map((argument: unknown) => String(argument)).join(' ')
        expect(serialized).not.toContain(NEW_PASSWORD)
      }
    }
  })

  it('shows create errors inside the create dialog, not on the page banner', async () => {
    vi.mocked(api.createUser).mockRejectedValueOnce(
      Object.assign(new Error('taken'), { code: 'username_taken' }),
    )
    const wrapper = mountPage()
    await flushPromises()

    await buttonWithText(wrapper, '新建用户').trigger('click')
    await flushPromises()
    await wrapper.find('input[placeholder="用户名"]').setValue('newbie')
    await wrapper.find('input[placeholder="显示名"]').setValue('New Bie')
    await wrapper.find('input[placeholder="初始密码"]').setValue(NEW_PASSWORD)
    await dialogButton(wrapper, '新建用户', '创建').trigger('click')
    await flushPromises()

    expect(api.createUser).toHaveBeenCalledTimes(1)
    expect(dialogByTitle(wrapper, '新建用户').text()).toContain('用户名已存在')
    expect(wrapper.find('.page-error').exists()).toBe(false)
  })

  it('maps the password policy error inside the create dialog', async () => {
    vi.mocked(api.createUser).mockRejectedValueOnce(
      Object.assign(new Error('policy'), { code: 'password_policy' }),
    )
    const wrapper = mountPage()
    await flushPromises()

    await buttonWithText(wrapper, '新建用户').trigger('click')
    await flushPromises()
    await wrapper.find('input[placeholder="用户名"]').setValue('newbie')
    await wrapper.find('input[placeholder="显示名"]').setValue('New Bie')
    await wrapper.find('input[placeholder="初始密码"]').setValue('short')
    await dialogButton(wrapper, '新建用户', '创建').trigger('click')
    await flushPromises()

    const text = dialogByTitle(wrapper, '新建用户').text()
    expect(text).toContain('密码不符合策略')
    expect(text).toContain('至少 10 位')
  })

  it('shows role-change errors inside the role dialog and keeps the page banner clean', async () => {
    vi.mocked(api.updateUser).mockRejectedValueOnce(
      Object.assign(new Error('last admin'), { code: 'last_admin' }),
    )
    const wrapper = mountPage()
    await flushPromises()

    await rowButton(wrapper, 'alice', '改角色').trigger('click')
    await flushPromises()
    await dialogButton(wrapper, '修改角色', '保存').trigger('click')
    await flushPromises()

    expect(api.updateUser).toHaveBeenCalledTimes(1)
    expect(dialogByTitle(wrapper, '修改角色').text()).toContain('不能移除最后一个启用的管理员账号')
    expect(wrapper.find('.page-error').exists()).toBe(false)
  })

  it('shows reset-password errors inside the reset dialog and keeps it open', async () => {
    vi.mocked(api.resetPassword).mockRejectedValueOnce(
      Object.assign(new Error('policy'), { code: 'password_policy' }),
    )
    const wrapper = mountPage()
    await flushPromises()

    await rowButton(wrapper, 'alice', '重置密码').trigger('click')
    await flushPromises()
    await wrapper.find('input[placeholder="新密码"]').setValue('short')
    await dialogButton(wrapper, '重置密码', '重置').trigger('click')
    await flushPromises()

    const dialog = dialogByTitle(wrapper, '重置密码')
    expect(dialog.text()).toContain('密码不符合策略')
    expect(dialog.text()).toContain('至少 10 位')
    expect(wrapper.find('.page-error').exists()).toBe(false)
  })

  it('shows the password policy hint under both password inputs', async () => {
    const wrapper = mountPage()
    await flushPromises()

    await buttonWithText(wrapper, '新建用户').trigger('click')
    await flushPromises()
    expect(dialogByTitle(wrapper, '新建用户').text()).toContain(
      '至少 10 位，需同时包含字母和数字',
    )

    await dialogButton(wrapper, '新建用户', '取消').trigger('click')
    await flushPromises()

    await rowButton(wrapper, 'alice', '重置密码').trigger('click')
    await flushPromises()
    expect(dialogByTitle(wrapper, '重置密码').text()).toContain(
      '至少 10 位，需同时包含字母和数字',
    )
  })

  it('maps each tenant state to its Chinese label and treats missing rows as absent', async () => {
    const makeUser = (id: number, username: string) => ({
      id,
      username,
      displayName: username,
      roleId: 2,
      status: 'active' as const,
      mustChangePassword: false,
      roleName: '开发',
      lastLoginAt: null,
    })
    vi.mocked(api.listUsers).mockResolvedValue({
      users: [
        makeUser(1, 'alice'),
        makeUser(2, 'bob'),
        makeUser(3, 'carol'),
        makeUser(4, 'dave'),
        makeUser(5, 'erin'),
        makeUser(6, 'frank'),
      ],
    })
    vi.mocked(api.listTenants).mockResolvedValue({
      tenants: [
        { userId: 1, username: 'alice', state: 'running', lastActiveAt: null },
        { userId: 2, username: 'bob', state: 'stopped', lastActiveAt: null },
        { userId: 3, username: 'carol', state: 'starting', lastActiveAt: null },
        { userId: 4, username: 'dave', state: 'error', lastActiveAt: null },
        { userId: 6, username: 'frank', state: 'created', lastActiveAt: null },
      ],
    })

    const wrapper = mountPage()
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain('运行中')
    expect(text).toContain('已停止')
    expect(text).toContain('启动中')
    expect(text).toContain('异常')
    expect(text).toContain('已创建')
    // erin has no tenant row: the gateway would report absent, and so does the page.
    expect(text).toContain('未创建')
  })

  it('formats last login times locally and falls back for empty or invalid values', async () => {
    vi.mocked(api.listUsers).mockResolvedValue({
      users: [
        {
          id: 1,
          username: 'alice',
          displayName: 'Alice',
          roleId: 2,
          status: 'active',
          mustChangePassword: false,
          roleName: '开发',
          lastLoginAt: '2026-12-01T08:00:00.000Z',
        },
        {
          id: 2,
          username: 'bob',
          displayName: 'Bob',
          roleId: 2,
          status: 'active',
          mustChangePassword: false,
          roleName: '开发',
          lastLoginAt: null,
        },
        {
          id: 3,
          username: 'carol',
          displayName: 'Carol',
          roleId: 2,
          status: 'active',
          mustChangePassword: false,
          roleName: '开发',
          lastLoginAt: 'not-a-date',
        },
      ],
    })

    const wrapper = mountPage()
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain(formatLocal('2026-12-01T08:00:00.000Z'))
    expect(text).toContain('从未登录')
    // Invalid values are shown verbatim instead of "Invalid Date".
    expect(text).toContain('not-a-date')
  })

  it('asks for confirmation before stopping a tenant and refreshes the states', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    try {
      const wrapper = mountPage()
      await flushPromises()

      await clickRowMenuItem(wrapper, 'alice', '停止')
      await flushPromises()

      expect(confirm).toHaveBeenCalledTimes(1)
      const message = String(confirm.mock.calls[0][0])
      expect(message).toContain('中断')
      expect(message).toContain('重建')
      expect(api.stopTenant).toHaveBeenCalledWith(1)
      expect(api.restartTenant).not.toHaveBeenCalled()
      // Initial load plus the refresh after the operation.
      expect(api.listTenants).toHaveBeenCalledTimes(2)
    } finally {
      confirm.mockRestore()
    }
  })

  it('does not stop a tenant when the confirmation is cancelled', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockRejectedValue(new Error('cancel'))
    try {
      const wrapper = mountPage()
      await flushPromises()

      await clickRowMenuItem(wrapper, 'alice', '停止')
      await flushPromises()

      expect(confirm).toHaveBeenCalledTimes(1)
      expect(api.stopTenant).not.toHaveBeenCalled()
      expect(wrapper.find('.page-error').exists()).toBe(false)
    } finally {
      confirm.mockRestore()
    }
  })

  it('asks for confirmation before disabling an account', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    try {
      const wrapper = mountPage()
      await flushPromises()

      await rowButton(wrapper, 'alice', '停用').trigger('click')
      await flushPromises()

      expect(confirm).toHaveBeenCalledTimes(1)
      const message = String(confirm.mock.calls[0][0])
      expect(message).toContain('强制退出')
      expect(message).toContain('容器会停止')
      expect(api.updateUser).toHaveBeenCalledWith(1, { status: 'disabled' })
    } finally {
      confirm.mockRestore()
    }
  })

  it('does not disable an account when the confirmation is cancelled', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockRejectedValue(new Error('cancel'))
    try {
      const wrapper = mountPage()
      await flushPromises()

      await rowButton(wrapper, 'alice', '停用').trigger('click')
      await flushPromises()

      expect(confirm).toHaveBeenCalledTimes(1)
      expect(api.updateUser).not.toHaveBeenCalled()
    } finally {
      confirm.mockRestore()
    }
  })

  it('reconciles the row when a disable succeeds but the container stop fails', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    const errorToast = vi.spyOn(ElMessage, 'error')
    try {
      // The gateway persists status=disabled before stopping the container.
      vi.mocked(api.updateUser).mockRejectedValueOnce(
        Object.assign(new Error('stop failed'), { code: 'tenant_stop_failed' }),
      )
      const wrapper = mountPage()
      await flushPromises()

      await rowButton(wrapper, 'alice', '停用').trigger('click')
      await flushPromises()

      expect(errorToast).toHaveBeenCalledWith('账号已停用，但租户容器停止失败，请稍后重试')
      // Row-action errors are toasts, never the page banner.
      expect(wrapper.find('.page-error').exists()).toBe(false)
      // Both lists are reloaded so the row cannot keep showing 启用/运行中.
      expect(api.listUsers).toHaveBeenCalledTimes(2)
      expect(api.listTenants).toHaveBeenCalledTimes(2)
    } finally {
      confirm.mockRestore()
      errorToast.mockRestore()
    }
  })

  it('does not claim there are no users when the list failed to load', async () => {
    vi.mocked(api.listUsers).mockRejectedValueOnce(new Error('boom'))
    const wrapper = mountPage()
    await flushPromises()

    expect(wrapper.text()).toContain('用户列表加载失败，请点击上方「重试」重新加载')
  })

  it('keeps other rows operable while one row is busy', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    // Both containers run so both rows expose an enabled 停止 action.
    vi.mocked(api.listTenants).mockResolvedValue({
      tenants: [
        { userId: 1, username: 'alice', state: 'running', lastActiveAt: null },
        { userId: 2, username: 'bob', state: 'running', lastActiveAt: null },
      ],
    })
    let release: (() => void) | undefined
    vi.mocked(api.stopTenant).mockImplementationOnce(
      () =>
        new Promise<{ state: 'stopped' }>((resolve) => {
          release = () => resolve({ state: 'stopped' })
        }),
    )
    try {
      const wrapper = mountPage()
      await flushPromises()

      await clickRowMenuItem(wrapper, 'alice', '停止')
      expect(api.stopTenant).toHaveBeenCalledTimes(1)
      // Same row: the sibling tenant action is disabled while stop is in flight.
      expect(menuItemDisabled(await rowMenuItem(wrapper, 'alice', '重启'))).toBe(true)

      // Other rows stay enabled and clicks are not silently dropped.
      expect(menuItemDisabled(await rowMenuItem(wrapper, 'bob', '停止'))).toBe(false)
      await clickRowMenuItem(wrapper, 'bob', '停止')
      expect(api.stopTenant).toHaveBeenCalledTimes(2)
      expect(api.stopTenant).toHaveBeenNthCalledWith(2, 2)

      release?.()
      await flushPromises()
      expect(menuItemDisabled(await rowMenuItem(wrapper, 'alice', '重启'))).toBe(false)
    } finally {
      confirm.mockRestore()
    }
  })

  it('shows an error toast, not the banner, when stopping a tenant fails', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    const errorToast = vi.spyOn(ElMessage, 'error')
    try {
      vi.mocked(api.stopTenant).mockRejectedValueOnce(new Error('boom'))
      const wrapper = mountPage()
      await flushPromises()

      await clickRowMenuItem(wrapper, 'alice', '停止')
      await flushPromises()

      expect(errorToast).toHaveBeenCalledWith('停止失败')
      expect(wrapper.find('.page-error').exists()).toBe(false)
    } finally {
      confirm.mockRestore()
      errorToast.mockRestore()
    }
  })

  it('refreshes after a failed restart and appends the stable error code', async () => {
    vi.mocked(api.restartTenant).mockRejectedValueOnce(
      Object.assign(new Error('boom'), { code: 'tenant_operation_failed' }),
    )
    // A failed restart persists state='error'; the refresh must surface it.
    vi.mocked(api.listTenants)
      .mockResolvedValueOnce({
        tenants: [
          { userId: 1, username: 'alice', state: 'running', lastActiveAt: null },
          { userId: 2, username: 'bob', state: 'stopped', lastActiveAt: null },
        ],
      })
      .mockResolvedValueOnce({
        tenants: [
          { userId: 1, username: 'alice', state: 'error', lastActiveAt: null },
          { userId: 2, username: 'bob', state: 'stopped', lastActiveAt: null },
        ],
      })

    const errorToast = vi.spyOn(ElMessage, 'error')
    const wrapper = mountPage()
    await flushPromises()

    await clickRowMenuItem(wrapper, 'alice', '重启')
    await flushPromises()

    expect(errorToast).toHaveBeenCalledWith('重启失败（tenant_operation_failed）')
    expect(wrapper.text()).toContain('异常')
    expect(api.listTenants).toHaveBeenCalledTimes(2)
  })

  it('filters by keyword, role and account status', async () => {
    const wrapper = mountPage()
    await flushPromises()

    const search = wrapper.find(`input[placeholder="${SEARCH_PLACEHOLDER}"]`)
    // Case-insensitive match on username, display name or role name.
    await search.setValue('ALI')
    await flushPromises()
    expect(bodyRows(wrapper)).toHaveLength(1)
    expect(bodyRows(wrapper)[0].text()).toContain('alice')

    await search.setValue('后端')
    await flushPromises()
    expect(bodyRows(wrapper)).toHaveLength(1)
    expect(bodyRows(wrapper)[0].text()).toContain('bob')

    await search.setValue('')
    await flushPromises()
    expect(bodyRows(wrapper)).toHaveLength(2)

    const selects = wrapper.findAllComponents(ElSelect)
    // Toolbar order: role filter, then account status filter.
    selects[0].vm.$emit('update:modelValue', 3)
    await flushPromises()
    expect(bodyRows(wrapper)).toHaveLength(1)
    expect(bodyRows(wrapper)[0].text()).toContain('bob')

    selects[0].vm.$emit('update:modelValue', 0)
    selects[1].vm.$emit('update:modelValue', 'disabled')
    await flushPromises()
    expect(bodyRows(wrapper)).toHaveLength(1)
    expect(bodyRows(wrapper)[0].text()).toContain('bob')
  })

  it('paginates the list and resets to page one when filters or page size change', async () => {
    const makeUser = (id: number, username: string) => ({
      id,
      username,
      displayName: username,
      roleId: 2,
      status: 'active' as const,
      mustChangePassword: false,
      roleName: '开发',
      lastLoginAt: null,
    })
    vi.mocked(api.listUsers).mockResolvedValue({
      users: Array.from({ length: 25 }, (_, index) =>
        makeUser(index + 1, `user${String(index + 1).padStart(2, '0')}`),
      ),
    })

    const wrapper = mountPage()
    await flushPromises()

    // Default page size is 20 with 10/20/50 available.
    expect(bodyRows(wrapper)).toHaveLength(20)
    const pagination = wrapper.findComponent(ElPagination)
    expect(pagination.props('pageSizes')).toEqual([10, 20, 50])
    // At 20 + pages an admin can jump straight to a page number by typing it.
    expect(pagination.props('layout')).toContain('jumper')

    pagination.vm.$emit('update:page-size', 10)
    await flushPromises()
    expect(bodyRows(wrapper)).toHaveLength(10)

    const pageTwo = wrapper.findAll('.el-pager li').find((item) => item.text() === '2')
    expect(pageTwo).toBeDefined()
    await pageTwo!.trigger('click')
    await flushPromises()
    expect(bodyRows(wrapper)).toHaveLength(10)
    expect(wrapper.text()).toContain('user11')
    expect(wrapper.text()).not.toContain('user01')

    // A filter change starts over at page one: user10..user19 fit on one page.
    await wrapper.find(`input[placeholder="${SEARCH_PLACEHOLDER}"]`).setValue('user1')
    await flushPromises()
    expect(bodyRows(wrapper)).toHaveLength(10)
    expect(bodyRows(wrapper)[0].text()).toContain('user10')
  })

  it('reloads users, roles and tenant states from the header refresh button', async () => {
    const wrapper = mountPage()
    await flushPromises()

    expect(api.listUsers).toHaveBeenCalledTimes(1)
    expect(api.listRoles).toHaveBeenCalledTimes(1)
    expect(api.listTenants).toHaveBeenCalledTimes(1)

    await buttonWithText(wrapper, '刷新').trigger('click')
    await flushPromises()

    expect(api.listUsers).toHaveBeenCalledTimes(2)
    expect(api.listRoles).toHaveBeenCalledTimes(2)
    expect(api.listTenants).toHaveBeenCalledTimes(2)
  })

  it('silently refreshes container states every 15 seconds until unmounted', async () => {
    // Only the interval is faked so flushPromises keeps working with real timeouts.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const wrapper = mountPage()
      await flushPromises()
      expect(api.listTenants).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(15_000)
      expect(api.listTenants).toHaveBeenCalledTimes(2)

      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(api.listTenants).toHaveBeenCalledTimes(2)
      hidden.mockRestore()

      await vi.advanceTimersByTimeAsync(15_000)
      expect(api.listTenants).toHaveBeenCalledTimes(3)

      unmountPage(wrapper)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(api.listTenants).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows a dismissible error banner with a retry that reloads the page data', async () => {
    vi.mocked(api.listUsers).mockRejectedValueOnce(
      Object.assign(new Error('boom'), { code: 'http_500' }),
    )
    const wrapper = mountPage()
    await flushPromises()

    const banner = wrapper.find('.page-error')
    expect(banner.exists()).toBe(true)
    expect(banner.text()).toContain('加载用户列表失败')
    expect(banner.find('.el-alert__close-btn').exists()).toBe(true)

    await buttonWithText(wrapper, '重试').trigger('click')
    await flushPromises()

    expect(api.listUsers).toHaveBeenCalledTimes(2)
    expect(wrapper.find('.page-error').exists()).toBe(false)
    expect(wrapper.text()).toContain('alice')
  })

  it('lets the admin dismiss the error banner', async () => {
    vi.mocked(api.listTenants).mockRejectedValueOnce(new Error('boom'))
    const wrapper = mountPage()
    await flushPromises()

    expect(wrapper.find('.page-error').exists()).toBe(true)
    await wrapper.find('.el-alert__close-btn').trigger('click')
    await flushPromises()
    expect(wrapper.find('.page-error').exists()).toBe(false)
  })

  it('shows a delete action only for disabled, non-admin users', async () => {
    vi.mocked(api.listUsers).mockResolvedValue({
      users: [
        {
          id: 1,
          username: 'alice',
          displayName: 'Alice',
          roleId: 2,
          status: 'active',
          mustChangePassword: false,
          roleName: '开发',
          lastLoginAt: null,
        },
        {
          id: 2,
          username: 'bob',
          displayName: 'Bob',
          roleId: 3,
          status: 'disabled',
          mustChangePassword: false,
          roleName: '后端',
          lastLoginAt: null,
        },
        {
          id: 3,
          username: 'root2',
          displayName: 'Root Two',
          roleId: 1,
          status: 'disabled',
          mustChangePassword: false,
          roleName: '管理员',
          lastLoginAt: null,
        },
      ],
    })

    const wrapper = mountPage()
    await flushPromises()

    // bob (disabled, non-admin) only: alice is active, root2 is an admin.
    expect(await rowMenuLabels(wrapper, 'alice')).not.toContain('删除')
    expect(await rowMenuLabels(wrapper, 'bob')).toContain('删除')
    expect(await rowMenuLabels(wrapper, 'root2')).not.toContain('删除')
  })

  it('prompts for the exact username and deletes through the api', async () => {
    const prompt = vi
      .spyOn(ElMessageBox, 'prompt')
      .mockResolvedValue({ value: 'bob', action: 'confirm' } as never)
    try {
      const wrapper = mountPage()
      await flushPromises()

      await clickRowMenuItem(wrapper, 'bob', '删除')
      await flushPromises()

      expect(prompt).toHaveBeenCalledTimes(1)
      expect(api.deleteUser).toHaveBeenCalledWith(2, 'bob')
      // Initial load plus the refresh after deletion.
      expect(api.listUsers).toHaveBeenCalledTimes(2)
    } finally {
      prompt.mockRestore()
    }
  })

  it('shows the mapped message as a toast when deletion is rejected by the server', async () => {
    const prompt = vi
      .spyOn(ElMessageBox, 'prompt')
      .mockResolvedValue({ value: 'bob', action: 'confirm' } as never)
    const errorToast = vi.spyOn(ElMessage, 'error')
    try {
      // Shaped like the real ApiError: the page maps the stable `code`.
      vi.mocked(api.deleteUser).mockRejectedValueOnce(
        Object.assign(new Error('rejected'), { code: 'user_not_disabled' }),
      )
      const wrapper = mountPage()
      await flushPromises()

      await clickRowMenuItem(wrapper, 'bob', '删除')
      await flushPromises()

      expect(errorToast).toHaveBeenCalledWith('用户仍处于启用状态，请先停用')
      expect(wrapper.find('.page-error').exists()).toBe(false)
    } finally {
      prompt.mockRestore()
      errorToast.mockRestore()
    }
  })

  it('shows 状态未知 instead of 未创建 when the tenants list never loaded', async () => {
    vi.mocked(api.listTenants).mockRejectedValueOnce(new Error('boom'))
    const wrapper = mountPage()
    await flushPromises()

    expect(rowTags(wrapper, 'alice')).toEqual(['启用', '状态未知'])
    expect(rowTags(wrapper, 'bob')).toEqual(['停用', '状态未知'])
    expect(wrapper.text()).not.toContain('未创建')
    // Nothing is known about the containers, so neither action may be offered.
    expect(menuItemDisabled(await rowMenuItem(wrapper, 'alice', '启动'))).toBe(true)
    expect(menuItemDisabled(await rowMenuItem(wrapper, 'alice', '停止'))).toBe(true)
    // The loading banner and its retry remain.
    expect(wrapper.find('.page-error').text()).toContain('加载运行状态失败')
  })

  it('keeps known tenant states when the silent auto-refresh fails', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const wrapper = mountPage()
      await flushPromises()
      expect(rowTags(wrapper, 'alice')).toEqual(['启用', '运行中'])

      vi.mocked(api.listTenants).mockRejectedValueOnce(new Error('boom'))
      await vi.advanceTimersByTimeAsync(15_000)

      // Stale known states beat unknown: no 状态未知, no banner either.
      expect(rowTags(wrapper, 'alice')).toEqual(['启用', '运行中'])
      expect(rowTags(wrapper, 'bob')).toEqual(['停用', '已停止'])
      expect(wrapper.text()).not.toContain('状态未知')
      expect(wrapper.find('.page-error').exists()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('labels the tenant action 启动 and disables 停止 for stopped or absent containers', async () => {
    vi.mocked(api.listUsers).mockResolvedValue({
      users: [makeUser(1, 'alice'), makeUser(2, 'bob'), makeUser(3, 'carol')],
    })
    vi.mocked(api.listTenants).mockResolvedValue({
      tenants: [
        { userId: 1, username: 'alice', state: 'running', lastActiveAt: null },
        { userId: 2, username: 'bob', state: 'stopped', lastActiveAt: null },
      ],
    })

    const wrapper = mountPage()
    await flushPromises()

    // carol has no tenant row after a successful load → 未创建.
    expect(rowTags(wrapper, 'carol')).toEqual(['启用', '未创建'])
    for (const username of ['bob', 'carol']) {
      expect(menuItemDisabled(await rowMenuItem(wrapper, username, '启动'))).toBe(false)
      expect(menuItemDisabled(await rowMenuItem(wrapper, username, '停止'))).toBe(true)
    }
    expect(menuItemDisabled(await rowMenuItem(wrapper, 'alice', '重启'))).toBe(false)
    expect(menuItemDisabled(await rowMenuItem(wrapper, 'alice', '停止'))).toBe(false)
  })

  it('shows success toasts after creating a user and toggling an account', async () => {
    const successToast = vi.spyOn(ElMessage, 'success')
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    try {
      const wrapper = mountPage()
      await flushPromises()

      await buttonWithText(wrapper, '新建用户').trigger('click')
      await flushPromises()
      await wrapper.find('input[placeholder="用户名"]').setValue('newbie')
      await wrapper.find('input[placeholder="显示名"]').setValue('New Bie')
      await wrapper.find('input[placeholder="初始密码"]').setValue(NEW_PASSWORD)
      await dialogButton(wrapper, '新建用户', '创建').trigger('click')
      await flushPromises()
      expect(successToast).toHaveBeenCalledWith('已创建用户')
      await dialogButton(wrapper, '新建用户', '完成').trigger('click')
      await flushPromises()

      await rowButton(wrapper, 'alice', '停用').trigger('click')
      await flushPromises()
      expect(successToast).toHaveBeenCalledWith('已停用账号')
    } finally {
      confirm.mockRestore()
    }
  })

  it('shows the bulk bar after selection and disables accounts sequentially', async () => {
    vi.mocked(api.listUsers).mockResolvedValue({
      users: [
        makeUser(1, 'alice'),
        makeUser(2, 'bob', { status: 'disabled', roleName: '后端' }),
        makeUser(3, 'carol'),
      ],
    })
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    const successToast = vi.spyOn(ElMessage, 'success')
    try {
      const wrapper = mountPage()
      await flushPromises()
      expect(wrapper.find('.bulk-bar').exists()).toBe(false)

      await selectRows(wrapper, [
        makeUser(1, 'alice'),
        makeUser(2, 'bob', { status: 'disabled' }),
        makeUser(3, 'carol'),
      ])

      const bar = wrapper.find('.bulk-bar')
      expect(bar.exists()).toBe(true)
      expect(bar.text()).toContain('已选 3 个用户')

      await buttonWithText(wrapper, '批量停用').trigger('click')
      await flushPromises()

      expect(confirm).toHaveBeenCalledTimes(1)
      expect(String(confirm.mock.calls[0][0])).toContain('强制退出')
      expect(String(confirm.mock.calls[0][0])).toContain('容器会停止')
      // bob is already disabled and skipped; the other two are updated in order.
      expect(api.updateUser).toHaveBeenCalledTimes(2)
      expect(api.updateUser).toHaveBeenNthCalledWith(1, 1, { status: 'disabled' })
      expect(api.updateUser).toHaveBeenNthCalledWith(2, 3, { status: 'disabled' })
      expect(successToast).toHaveBeenCalledWith('已停用 2 个账号')
      // Users and tenant states reload, then the selection is cleared.
      expect(api.listUsers).toHaveBeenCalledTimes(2)
      expect(api.listTenants).toHaveBeenCalledTimes(2)
      expect(wrapper.find('.bulk-bar').exists()).toBe(false)
    } finally {
      confirm.mockRestore()
    }
  })

  it('labels role options with their kind', async () => {
    const wrapper = mountPage()
    await flushPromises()

    await buttonWithText(wrapper, '新建用户').trigger('click')
    await flushPromises()

    // Options live in a teleported dropdown: open the dialog's select first.
    const select = dialogByTitle(wrapper, '新建用户').findComponent(ElSelect)
    await select.find('.el-select__wrapper').trigger('click')
    await flushPromises()

    const labels = Array.from(document.body.querySelectorAll('.el-select-dropdown__item')).map(
      (item) => item.textContent?.trim() ?? '',
    )
    expect(labels).toContain('管理员（管理员）')
    expect(labels).toContain('开发（分类）')
    expect(labels).toContain('后端（子角色）')
  })

  it('navigates to the audit trail filtered by the clicked user', async () => {
    const wrapper = mountPage()
    await flushPromises()

    await rowButton(wrapper, 'alice', '操作记录').trigger('click')
    await flushPromises()

    expect(routerPush).toHaveBeenCalledWith({ path: '/audit', query: { actor: '1' } })
  })

  it('shows when the container states were last refreshed', async () => {
    const wrapper = mountPage()
    // Nothing is loaded yet: the hint appears only after the first success.
    expect(wrapper.find('.toolbar-refresh-hint').exists()).toBe(false)

    await flushPromises()

    const hint = wrapper.find('.toolbar-refresh-hint')
    expect(hint.exists()).toBe(true)
    expect(hint.text()).toMatch(/容器状态更新于 \d{2}:\d{2}:\d{2}/)
    expect(hint.text()).toContain('每 15 秒自动刷新')
  })

  it('clears the keyword and both filters from the toolbar button', async () => {
    const wrapper = mountPage()
    await flushPromises()

    expect(wrapper.find('.clear-filters').exists()).toBe(false)

    const search = wrapper.find(`input[placeholder="${SEARCH_PLACEHOLDER}"]`)
    const selects = wrapper.findAllComponents(ElSelect)
    await search.setValue('ALI')
    selects[0].vm.$emit('update:modelValue', 2)
    selects[1].vm.$emit('update:modelValue', 'active')
    await flushPromises()
    expect(bodyRows(wrapper)).toHaveLength(1)

    const clear = wrapper.find('.clear-filters')
    expect(clear.exists()).toBe(true)
    await clear.trigger('click')
    await flushPromises()

    expect((search.element as HTMLInputElement).value).toBe('')
    expect(selects[0].props('modelValue')).toBe(0)
    expect(selects[1].props('modelValue')).toBe('all')
    expect(bodyRows(wrapper)).toHaveLength(2)
    expect(wrapper.find('.clear-filters').exists()).toBe(false)
  })

  it('generates a 14-character password with letters and digits into the create form', async () => {
    const wrapper = mountPage()
    await flushPromises()

    await buttonWithText(wrapper, '新建用户').trigger('click')
    await flushPromises()

    const generate = dialogByTitle(wrapper, '新建用户').find('.password-generate')
    expect(generate.exists()).toBe(true)

    const input = wrapper.find('input[placeholder="初始密码"]')
    await generate.trigger('click')
    await flushPromises()
    const first = (input.element as HTMLInputElement).value
    expect(first).toHaveLength(14)
    expect(first).toMatch(/[A-Za-z]/)
    expect(first).toMatch(/\d/)

    await generate.trigger('click')
    await flushPromises()
    expect((input.element as HTMLInputElement).value).not.toBe(first)
  })

  it('generates a random password into the reset dialog as well', async () => {
    const wrapper = mountPage()
    await flushPromises()

    await rowButton(wrapper, 'alice', '重置密码').trigger('click')
    await flushPromises()

    const dialog = dialogByTitle(wrapper, '重置密码')
    const generate = dialog.find('.password-generate')
    expect(generate.exists()).toBe(true)

    await generate.trigger('click')
    await flushPromises()

    // The generated value goes straight into the reset form; admins often reset
    // by copy-pasting a random password rather than inventing one.
    const input = wrapper.find('input[placeholder="新密码"]')
    const value = (input.element as HTMLInputElement).value
    expect(value).toHaveLength(14)
    expect(value).toMatch(/[A-Za-z]/)
    expect(value).toMatch(/\d/)
    expect(value).not.toMatch(/[0O1lI]/)
  })

  it('copies the generated reset password without echoing it on the page', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    const success = vi.spyOn(ElMessage, 'success')
    try {
      const wrapper = mountPage()
      await flushPromises()

      await rowButton(wrapper, 'alice', '重置密码').trigger('click')
      await flushPromises()
      const dialog = dialogByTitle(wrapper, '重置密码')

      // The copy action appears only once there is a password to copy.
      expect(dialog.find('.password-copy').exists()).toBe(false)
      await dialog.find('.password-generate').trigger('click')
      await flushPromises()
      const value = (wrapper.find('input[placeholder="新密码"]').element as HTMLInputElement).value
      expect(value).not.toBe('')

      await dialog.find('.password-copy').trigger('click')
      await flushPromises()

      expect(writeText).toHaveBeenCalledWith(value)
      expect(success).toHaveBeenCalledWith('密码已复制')
      expect(wrapper.text()).not.toContain(value)
    } finally {
      if (clipboardDescriptor === undefined) {
        delete (navigator as { clipboard?: unknown }).clipboard
      } else {
        Object.defineProperty(navigator, 'clipboard', clipboardDescriptor)
      }
    }
  })

  it('falls back to a hidden textarea when the clipboard API is unavailable', async () => {
    // Plain-http dev deployments do not expose navigator.clipboard at all.
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    const execDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand')
    let copied = ''
    const execCommand = vi.fn(() => {
      const area = document.querySelector('body > textarea')
      copied = area === null ? '' : (area as HTMLTextAreaElement).value
      return true
    })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand })
    const success = vi.spyOn(ElMessage, 'success')
    try {
      const wrapper = mountPage()
      await flushPromises()

      await buttonWithText(wrapper, '新建用户').trigger('click')
      await flushPromises()
      const dialog = dialogByTitle(wrapper, '新建用户')
      await dialog.find('.password-generate').trigger('click')
      await flushPromises()
      const value = (wrapper.find('input[placeholder="初始密码"]').element as HTMLInputElement).value

      await dialog.find('.password-copy').trigger('click')
      await flushPromises()

      expect(execCommand).toHaveBeenCalledWith('copy')
      expect(copied).toBe(value)
      expect(success).toHaveBeenCalledWith('密码已复制')
      // The temporary textarea does not linger in the document.
      expect(document.querySelector('body > textarea')).toBeNull()
    } finally {
      if (clipboardDescriptor === undefined) {
        delete (navigator as { clipboard?: unknown }).clipboard
      } else {
        Object.defineProperty(navigator, 'clipboard', clipboardDescriptor)
      }
      if (execDescriptor === undefined) {
        delete (document as { execCommand?: unknown }).execCommand
      } else {
        Object.defineProperty(document, 'execCommand', execDescriptor)
      }
    }
  })

  it('hands off the create password until the dialog is closed', async () => {
    const wrapper = mountPage()
    await flushPromises()

    await buttonWithText(wrapper, '新建用户').trigger('click')
    await flushPromises()
    await wrapper.find('input[placeholder="用户名"]').setValue('newbie')
    await wrapper.find('input[placeholder="显示名"]').setValue('New Bie')
    await wrapper.find('input[placeholder="初始密码"]').setValue(NEW_PASSWORD)
    await dialogButton(wrapper, '新建用户', '创建').trigger('click')
    await flushPromises()

    // The password is write-only; a successful create switches the dialog to a
    // one-time hand-off instead of closing and losing it.
    const dialog = dialogByTitle(wrapper, '新建用户')
    const result = dialog.find('.credential-result')
    expect(result.exists()).toBe(true)
    expect(result.text()).toContain('用户已创建')
    expect(result.text()).toContain('newbie')
    expect(result.text()).toContain(NEW_PASSWORD)
    expect(dialog.find('input[placeholder="用户名"]').exists()).toBe(false)

    await dialogButton(wrapper, '新建用户', '完成').trigger('click')
    await flushPromises()

    // Reopening starts from an empty form; the one-time value is gone.
    await buttonWithText(wrapper, '新建用户').trigger('click')
    await flushPromises()
    expect(dialogByTitle(wrapper, '新建用户').find('.credential-result').exists()).toBe(false)
    expect((wrapper.find('input[placeholder="初始密码"]').element as HTMLInputElement).value).toBe('')
    expect(wrapper.text()).not.toContain(NEW_PASSWORD)
  })

  it('hands off the reset password until the dialog is closed', async () => {
    const wrapper = mountPage()
    await flushPromises()

    await rowButton(wrapper, 'alice', '重置密码').trigger('click')
    await flushPromises()
    await wrapper.find('input[placeholder="新密码"]').setValue(NEW_PASSWORD)
    await dialogButton(wrapper, '重置密码', '重置').trigger('click')
    await flushPromises()

    const dialog = dialogByTitle(wrapper, '重置密码')
    const result = dialog.find('.credential-result')
    expect(result.exists()).toBe(true)
    expect(result.text()).toContain('密码已重置')
    expect(result.text()).toContain('alice')
    expect(result.text()).toContain(NEW_PASSWORD)
    expect(wrapper.find('input[placeholder="新密码"]').exists()).toBe(false)

    await dialogButton(wrapper, '重置密码', '完成').trigger('click')
    await flushPromises()
    await rowButton(wrapper, 'alice', '重置密码').trigger('click')
    await flushPromises()
    expect((wrapper.find('input[placeholder="新密码"]').element as HTMLInputElement).value).toBe('')
    expect(wrapper.text()).not.toContain(NEW_PASSWORD)
  })

  it('hands off the submitted reset password even if the input changes in flight', async () => {
    let resolveReset: (() => void) | undefined
    vi.mocked(api.resetPassword).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveReset = resolve
        }),
    )
    const wrapper = mountPage()
    await flushPromises()

    await rowButton(wrapper, 'alice', '重置密码').trigger('click')
    await flushPromises()
    const input = wrapper.find('input[placeholder="新密码"]')
    await input.setValue('first-pass-1')
    await dialogButton(wrapper, '重置密码', '重置').trigger('click')
    await flushPromises()

    // The value is snapshotted before the request; mutating the field while it
    // is in flight cannot make the panel show a password that was never set.
    await input.setValue('second-pass-2')
    resolveReset?.()
    await flushPromises()

    const result = dialogByTitle(wrapper, '重置密码').find('.credential-result')
    expect(result.text()).toContain('first-pass-1')
    expect(result.text()).not.toContain('second-pass-2')
  })

  it('sorts the username column ascending and descending from the table header', async () => {
    const wrapper = mountPage()
    await flushPromises()

    const table = wrapper.findComponent({ name: 'ElTable' })
    table.vm.$emit('sort-change', { prop: 'username', order: 'ascending' })
    await flushPromises()
    expect(bodyRows(wrapper)[0].text()).toContain('alice')
    expect(bodyRows(wrapper)[1].text()).toContain('bob')

    table.vm.$emit('sort-change', { prop: 'username', order: 'descending' })
    await flushPromises()
    expect(bodyRows(wrapper)[0].text()).toContain('bob')
    expect(bodyRows(wrapper)[1].text()).toContain('alice')
  })

  it('ranks never-signed-in users first when sorting last login ascending', async () => {
    const wrapper = mountPage()
    await flushPromises()

    wrapper.findComponent({ name: 'ElTable' }).vm.$emit('sort-change', {
      prop: 'lastLoginAt',
      order: 'ascending',
    })
    await flushPromises()

    // bob never signed in (null), so he sorts before alice's real timestamp.
    expect(bodyRows(wrapper)[0].text()).toContain('bob')
    expect(bodyRows(wrapper)[1].text()).toContain('alice')
  })

  it('sorts before paginating so page one reflects the whole sorted list', async () => {
    vi.mocked(api.listUsers).mockResolvedValue({
      users: Array.from({ length: 25 }, (_, index) =>
        makeUser(index + 1, `user${String(index + 1).padStart(2, '0')}`),
      ),
    })

    const wrapper = mountPage()
    await flushPromises()

    wrapper.findComponent({ name: 'ElTable' }).vm.$emit('sort-change', {
      prop: 'username',
      order: 'descending',
    })
    await flushPromises()

    expect(bodyRows(wrapper)).toHaveLength(20)
    expect(bodyRows(wrapper)[0].text()).toContain('user25')
    expect(bodyRows(wrapper)[19].text()).toContain('user06')
  })

  it('hides delete for a disabled admin when the roles request failed', async () => {
    vi.mocked(api.listRoles).mockRejectedValueOnce(new Error('roles down'))
    vi.mocked(api.listUsers).mockResolvedValue({
      users: [
        makeUser(2, 'bob', { roleId: 3, status: 'disabled', roleName: '后端' }),
        makeUser(3, 'root2', { roleId: 1, status: 'disabled', roleName: '管理员' }),
      ],
    })

    const wrapper = mountPage()
    await flushPromises()

    // Without loaded roles no kind can be resolved, so nobody gets a delete
    // action — the disabled admin row included (the old fallback showed it).
    expect(await rowMenuLabels(wrapper, 'bob')).not.toContain('删除')
    expect(await rowMenuLabels(wrapper, 'root2')).not.toContain('删除')
  })

  it('marks destructive confirms and the delete prompt as danger actions', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    const prompt = vi
      .spyOn(ElMessageBox, 'prompt')
      .mockResolvedValue({ value: 'bob', action: 'confirm' } as never)
    try {
      const wrapper = mountPage()
      await flushPromises()

      await clickRowMenuItem(wrapper, 'alice', '停止')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(confirm.mock.calls[0][2]).toMatchObject({
        type: 'warning',
        confirmButtonType: 'danger',
        autofocus: false,
      })

      await rowButton(wrapper, 'alice', '停用').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(confirm.mock.calls[1][2]).toMatchObject({
        type: 'warning',
        confirmButtonType: 'danger',
        autofocus: false,
      })

      await selectRows(wrapper, [makeUser(1, 'alice')])
      await buttonWithText(wrapper, '批量停用').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(3)
      expect(confirm.mock.calls[2][2]).toMatchObject({
        type: 'warning',
        confirmButtonType: 'danger',
        autofocus: false,
      })

      await clickRowMenuItem(wrapper, 'bob', '删除')
      await flushPromises()
      expect(prompt).toHaveBeenCalledTimes(1)
      expect(prompt.mock.calls[0][2]).toMatchObject({ confirmButtonType: 'danger' })
      // The prompt keeps Element Plus's default focus on its input field.
      expect(prompt.mock.calls[0][2]).not.toHaveProperty('autofocus')
    } finally {
      confirm.mockRestore()
      prompt.mockRestore()
    }
  })

  it('explains reset consequences and that a new account must change its password', async () => {
    const wrapper = mountPage()
    await flushPromises()

    await rowButton(wrapper, 'alice', '重置密码').trigger('click')
    await flushPromises()
    const resetText = dialogByTitle(wrapper, '重置密码').text()
    expect(resetText).toContain('强制退出')
    expect(resetText).toContain('下次登录需使用新密码并修改')

    await dialogButton(wrapper, '重置密码', '取消').trigger('click')
    await flushPromises()

    await buttonWithText(wrapper, '新建用户').trigger('click')
    await flushPromises()
    await wrapper.find('input[placeholder="用户名"]').setValue('newbie')
    await wrapper.find('input[placeholder="显示名"]').setValue('New Bie')
    await wrapper.find('input[placeholder="初始密码"]').setValue(NEW_PASSWORD)
    await dialogButton(wrapper, '新建用户', '创建').trigger('click')
    await flushPromises()

    const result = dialogByTitle(wrapper, '新建用户').find('.credential-result')
    expect(result.exists()).toBe(true)
    expect(result.text()).toContain('首次登录后需要修改初始密码')
  })

  it('warns about stale container data when silent polling fails and recovers', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const wrapper = mountPage()
      await flushPromises()

      const hint = () => wrapper.find('.toolbar-refresh-hint')
      expect(hint().text()).toMatch(/容器状态更新于 \d{2}:\d{2}:\d{2}/)
      const updatedAt = hint().text().match(/\d{2}:\d{2}:\d{2}/)?.[0] ?? ''
      expect(updatedAt).not.toBe('')

      vi.mocked(api.listTenants).mockRejectedValueOnce(new Error('poll down'))
      await vi.advanceTimersByTimeAsync(15_000)
      await flushPromises()

      expect(hint().text()).toContain('容器状态更新失败')
      expect(hint().text()).toContain(`显示的是 ${updatedAt} 的数据`)
      expect(hint().text()).toContain('正在自动重试')
      expect(hint().classes()).toContain('toolbar-refresh-hint--failed')
      // Known states stay on screen and the page banner stays out of the way.
      expect(rowTags(wrapper, 'alice')).toEqual(['启用', '运行中'])
      expect(wrapper.find('.page-error').exists()).toBe(false)

      await vi.advanceTimersByTimeAsync(15_000)
      await flushPromises()

      expect(hint().text()).toContain('容器状态更新于')
      expect(hint().text()).toContain('每 15 秒自动刷新')
      expect(hint().classes()).not.toContain('toolbar-refresh-hint--failed')
    } finally {
      vi.useRealTimers()
    }
  })
})
