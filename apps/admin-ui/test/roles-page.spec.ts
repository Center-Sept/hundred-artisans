// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent } from 'vue'
import { RouterView, createMemoryHistory, createRouter, type Router } from 'vue-router'
import ElementPlus, { ElMessage, ElMessageBox, ElSelect } from 'element-plus'
import type { RoleWithCapabilities, UserSummary } from '@hundred-artisans/shared'
import RolesPage from '../src/pages/RolesPage.vue'
import { api } from '../src/api'
import { clearSession, setCurrentUser } from '../src/session'

vi.mock('../src/api')

// Element Plus teleports select dropdowns into <body>; unmounting between tests
// drops those nodes so option lookups never see a previous test's dropdown.
enableAutoUnmount(afterEach)

/** jsdom has no ResizeObserver; Element Plus trees and selects observe their container. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function mountPage(): VueWrapper {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = ResizeObserverStub
  }
  return mount(RolesPage, {
    global: {
      plugins: [ElementPlus],
    },
  })
}

const Blank = defineComponent({ render: () => null })

/**
 * Mounts the page through a real router so `onBeforeRouteLeave` has a matched
 * route record (it only registers inside a `<router-view>` child).
 */
async function mountPageWithRouter(): Promise<{ wrapper: VueWrapper; router: Router }> {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = ResizeObserverStub
  }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/roles', component: RolesPage },
      { path: '/login', component: Blank },
    ],
  })
  await router.push('/roles')
  await router.isReady()
  const wrapper = mount(RouterView, {
    global: {
      plugins: [ElementPlus, router],
    },
  })
  await flushPromises()
  return { wrapper, router }
}

function makeUser(): UserSummary {
  return {
    id: 1,
    username: 'alice',
    displayName: 'Alice',
    roleId: 1,
    status: 'active',
    mustChangePassword: false,
    isAdmin: true,
  }
}

function roleFixture(): RoleWithCapabilities[] {
  return [
    { id: 1, parentId: null, name: '管理员', kind: 'admin', approverRoleId: null, capabilities: {} },
    {
      id: 2,
      parentId: 1,
      name: '开发',
      kind: 'category',
      approverRoleId: null,
      capabilities: { tools: ['git'], shell: true },
    },
    // 后端 owns no capabilities: everything it has comes from 开发.
    { id: 3, parentId: 2, name: '后端', kind: 'subrole', approverRoleId: null, capabilities: {} },
  ]
}

async function selectRole(wrapper: VueWrapper, label: string): Promise<void> {
  const nodes = wrapper.findAll('.el-tree-node__content')
  const node = nodes.find((candidate) => candidate.text().includes(label))
  if (node === undefined) throw new Error(`${label} tree node not found`)
  await node.trigger('click')
  await flushPromises()
}

/** True when the tree's highlight is on the node with this label. */
function isTreeCurrent(wrapper: VueWrapper, label: string): boolean {
  const content = wrapper
    .findAll('.el-tree-node__content')
    .find((candidate) => candidate.text().includes(label))
  const node = content?.element.closest('.el-tree-node')
  return node?.classList.contains('is-current') ?? false
}

/** Labels of the tree nodes the last search actually left visible. */
function visibleTreeLabels(wrapper: VueWrapper): string[] {
  return wrapper
    .findAll('.el-tree-node')
    .filter((node) => {
      const element = node.element as HTMLElement
      return element.style.display !== 'none' && !element.classList.contains('is-hidden')
    })
    .map((node) => node.find('.el-tree-node__label').text())
}

function editorNameInput(wrapper: VueWrapper) {
  const input = wrapper.find('.roles-editor input[placeholder="角色名称"]')
  if (!input.exists()) throw new Error('editor name input not found')
  return input
}

function saveButton(wrapper: VueWrapper) {
  const save = wrapper
    .findAll('.roles-save-bar button')
    .find((candidate) => candidate.text().includes('保存'))
  if (save === undefined) throw new Error('save button not found')
  return save
}

/** Element Plus renders the disabled state as the native button attribute. */
function isSaveDisabled(wrapper: VueWrapper): boolean {
  return (saveButton(wrapper).element as HTMLButtonElement).disabled
}

async function clickSave(wrapper: VueWrapper): Promise<void> {
  await saveButton(wrapper).trigger('click')
  await flushPromises()
}

function buttonWithText(wrapper: VueWrapper, text: string) {
  const button = wrapper.findAll('button').find((candidate) => candidate.text().includes(text))
  if (button === undefined) throw new Error(`button containing "${text}" not found`)
  return button
}

function hasButtonWithText(wrapper: VueWrapper, text: string): boolean {
  return wrapper.findAll('button').some((candidate) => candidate.text().includes(text))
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

async function openCreateDialog(wrapper: VueWrapper): Promise<void> {
  await buttonWithText(wrapper, '新建角色').trigger('click')
  await flushPromises()
}

/** Toggles a capability field between 继承 and 自定义 via its radio buttons. */
async function chooseMode(
  wrapper: VueWrapper,
  fieldClass: string,
  mode: 'inherit' | 'custom',
): Promise<void> {
  const field = wrapper.find(fieldClass)
  if (!field.exists()) throw new Error(`${fieldClass} not found`)
  const radio = field.find(`input[type="radio"][value="${mode}"]`)
  if (!radio.exists()) throw new Error(`radio "${mode}" not found in ${fieldClass}`)
  await radio.setValue(true)
  await flushPromises()
}

/** Opens an el-select dropdown by clicking its trigger. */
async function openDropdown(wrapper: VueWrapper, fieldClass: string): Promise<void> {
  const field = wrapper.find(fieldClass)
  if (!field.exists()) throw new Error(`${fieldClass} not found`)
  await field.find('.el-select__wrapper').trigger('click')
  await flushPromises()
}

/**
 * Clicks a dropdown option by its label. Only one select is opened per field,
 * and labels never repeat across the fields used in a test, so the last match
 * belongs to the dropdown just opened. Skill options render a description line
 * under the name, so match against the name span when present.
 */
async function clickOption(label: string): Promise<void> {
  const items = Array.from(
    document.querySelectorAll<HTMLElement>('.el-select-dropdown__item'),
  ).filter((item) => {
    // Role options add a path subtitle; match the name span so the subtitle
    // never makes an otherwise exact label miss.
    const nameNode =
      item.querySelector('.role-option-name') ?? item.querySelector('.skill-option-name')
    return ((nameNode ?? item).textContent ?? '').trim() === label
  })
  const target = items[items.length - 1]
  if (target === undefined) {
    const available = Array.from(document.querySelectorAll('.el-select-dropdown__item'))
      .map((item) => (item.textContent ?? '').trim())
      .join(', ')
    throw new Error(`option "${label}" not found; available: ${available}`)
  }
  target.click()
  await flushPromises()
}

/** Types a not-yet-listed value into an allow-create select and picks it. */
async function addCustomOption(
  wrapper: VueWrapper,
  fieldClass: string,
  value: string,
): Promise<void> {
  const input = wrapper.find(`${fieldClass} input.el-select__input`)
  if (!input.exists()) throw new Error(`select input in ${fieldClass} not found`)
  await input.setValue(value)
  await flushPromises()
  await clickOption(value)
}

/** Removes a selected tag through its close icon. */
async function removeTag(
  wrapper: VueWrapper,
  fieldClass: string,
  label: string,
): Promise<void> {
  const tags = wrapper.find(fieldClass).findAll('.el-tag')
  const tag = tags.find((candidate) => candidate.text().trim() === label)
  if (tag === undefined) throw new Error(`tag "${label}" not found in ${fieldClass}`)
  await tag.find('.el-tag__close').trigger('click')
  await flushPromises()
}

function lastPutPayload(): unknown {
  const calls = vi.mocked(api.putCapabilities).mock.calls
  return calls[calls.length - 1]?.[1]
}

beforeEach(() => {
  vi.clearAllMocks()
  // The leave guard trusts the client-side session; start every test signed out
  // so a session set by one test cannot leak into the next.
  clearSession()
  vi.mocked(api.listRoles).mockResolvedValue({ roles: roleFixture() })
  vi.mocked(api.getEffectiveCapabilities).mockResolvedValue({
    capabilities: { tools: ['git'], shell: true },
  })
  vi.mocked(api.updateRole).mockResolvedValue({
    role: { id: 3, parentId: 2, name: '后端', kind: 'subrole', approverRoleId: null },
  })
  vi.mocked(api.putCapabilities).mockResolvedValue(undefined)
})

describe('RolesPage', () => {
  it('renders the role tree and shows the inheritance source of each field', async () => {
    const wrapper = mountPage()
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain('管理员')
    expect(text).toContain('开发')
    expect(text).toContain('后端')

    await selectRole(wrapper, '后端')

    expect(api.getEffectiveCapabilities).toHaveBeenCalledWith(3)
    // 开发 is the nearest ancestor that defines tools and shell.
    expect(wrapper.find('.field-tools').text()).toContain('继承自 开发：git')
    expect(wrapper.find('.field-shell').text()).toContain('继承自 开发：已允许')
    // Nothing on the chain defines skills: the default state is shown instead.
    expect(wrapper.find('.field-skills').text()).toContain('未设置（默认）')
  })

  it('shows the selected role kind and parent under the editor title', async () => {
    const wrapper = mountPage()
    await flushPromises()

    await selectRole(wrapper, '后端')
    const context = wrapper.find('.role-context')
    expect(context.exists()).toBe(true)
    expect(context.text().replace(/\s+/g, ' ')).toContain('子角色 · 上级：开发')

    await selectRole(wrapper, '开发')
    expect(wrapper.find('.role-context').text().replace(/\s+/g, ' ')).toContain(
      '分类 · 上级：管理员',
    )

    await selectRole(wrapper, '管理员')
    expect(wrapper.find('.role-context').text().replace(/\s+/g, ' ')).toContain(
      '管理员 · 上级：无（根角色）',
    )
  })

  it('saves a name-only edit without pinning any capability field', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await selectRole(wrapper, '后端')

    await editorNameInput(wrapper).setValue('后端二')
    await flushPromises()
    await clickSave(wrapper)

    expect(api.updateRole).toHaveBeenCalledWith(3, {
      name: '后端二',
      approverRoleId: null,
    })
    expect(api.putCapabilities).toHaveBeenCalledTimes(1)
    const [roleId, capabilities] = vi.mocked(api.putCapabilities).mock.calls[0]
    expect(roleId).toBe(3)
    expect(capabilities).toEqual({})
  })

  it('selects and creates array values and submits them as arrays', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await selectRole(wrapper, '后端')

    await chooseMode(wrapper, '.field-tools', 'custom')
    // Switching to 自定义 seeds the control with the inherited value.
    expect(wrapper.find('.field-tools').text()).toContain('git')
    await openDropdown(wrapper, '.field-tools')
    await clickOption('read')
    await addCustomOption(wrapper, '.field-tools', 'deploy-tool')

    await clickSave(wrapper)

    expect(api.putCapabilities).toHaveBeenCalledTimes(1)
    expect(lastPutPayload()).toEqual({ tools: ['git', 'read', 'deploy-tool'] })
  })

  it('submits an explicit empty array when every tag is cleared', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await selectRole(wrapper, '后端')

    // 技能 has no ancestor source, so custom mode starts from an empty list.
    await chooseMode(wrapper, '.field-skills', 'custom')
    await openDropdown(wrapper, '.field-skills')
    await clickOption('enterprise-deploy')
    await removeTag(wrapper, '.field-skills', 'enterprise-deploy')

    await clickSave(wrapper)

    expect(lastPutPayload()).toEqual({ skills: [] })
  })

  it('disables save and writes nothing when a custom field returns to the inherit baseline', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await selectRole(wrapper, '后端')

    await chooseMode(wrapper, '.field-tools', 'custom')
    await openDropdown(wrapper, '.field-tools')
    await clickOption('read')

    await chooseMode(wrapper, '.field-tools', 'inherit')

    expect(wrapper.find('.field-tools').text()).toContain('继承自 开发：git')
    expect(wrapper.find('.field-tools').find('.el-select').exists()).toBe(false)
    // Back on the inherited baseline, there is nothing to write.
    expect(isSaveDisabled(wrapper)).toBe(true)

    await clickSave(wrapper)

    expect(api.updateRole).not.toHaveBeenCalled()
    expect(api.putCapabilities).not.toHaveBeenCalled()
  })

  it('drops an explicitly set field from the payload when switched back to inherit', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await selectRole(wrapper, '开发')

    // 开发 explicitly sets tools and shell; unpin only tools.
    await chooseMode(wrapper, '.field-tools', 'inherit')
    await flushPromises()
    expect(isSaveDisabled(wrapper)).toBe(false)

    await clickSave(wrapper)

    expect(api.putCapabilities).toHaveBeenCalledTimes(1)
    expect(lastPutPayload()).toEqual({ shell: true })
  })

  it('shows Chinese enum labels while submitting the English values', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await selectRole(wrapper, '后端')

    await chooseMode(wrapper, '.field-sandboxMode', 'custom')
    await openDropdown(wrapper, '.field-sandboxMode')
    const sandboxOptions = document.body.textContent ?? ''
    expect(sandboxOptions).toContain('只读')
    expect(sandboxOptions).toContain('工作区可写')
    expect(sandboxOptions).toContain('完全访问')
    await clickOption('工作区可写')

    await chooseMode(wrapper, '.field-approvalPolicy', 'custom')
    await openDropdown(wrapper, '.field-approvalPolicy')
    const approvalOptions = document.body.textContent ?? ''
    expect(approvalOptions).toContain('每次询问')
    expect(approvalOptions).toContain('从不询问（自动批准）')
    await clickOption('从不询问（自动批准）')

    expect(wrapper.find('.field-sandboxMode').text()).toContain('工作区可写')

    await clickSave(wrapper)

    expect(lastPutPayload()).toEqual({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'never',
    })
  })

  it('shows the MCP hint and submits MCP server and skill selections', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await selectRole(wrapper, '后端')

    expect(wrapper.find('.field-mcpServers').text()).toContain(
      '支持 enterprise-gitlab、enterprise-oag、enterprise-ops；其他名称会被忽略。',
    )

    await chooseMode(wrapper, '.field-mcpServers', 'custom')
    await openDropdown(wrapper, '.field-mcpServers')
    await clickOption('enterprise-oag')

    await chooseMode(wrapper, '.field-skills', 'custom')
    await openDropdown(wrapper, '.field-skills')
    await clickOption('enterprise-deploy')

    await clickSave(wrapper)

    expect(lastPutPayload()).toEqual({
      mcpServers: ['enterprise-oag'],
      skills: ['enterprise-deploy'],
    })
  })

  it('wires the comma-separated and boolean capability fields', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await selectRole(wrapper, '后端')

    await chooseMode(wrapper, '.field-networkEgress', 'custom')
    await wrapper
      .find('input[placeholder="网络出口（逗号分隔）"]')
      .setValue('10.0.0.0/8, 192.168.0.0/16')

    await chooseMode(wrapper, '.field-approvalRules', 'custom')
    await wrapper
      .find('input[placeholder="审批规则（逗号分隔）"]')
      .setValue('rule-a, rule-b')

    // Shell is inherited as true from 开发, so custom mode starts checked.
    await chooseMode(wrapper, '.field-shell', 'custom')
    const shellCheckbox = wrapper.find('.field-shell input[type="checkbox"]')
    expect((shellCheckbox.element as HTMLInputElement).checked).toBe(true)

    // pluginInstall is not defined anywhere and defaults to false.
    await chooseMode(wrapper, '.field-pluginInstall', 'custom')
    const pluginCheckbox = wrapper.find('.field-pluginInstall input[type="checkbox"]')
    expect((pluginCheckbox.element as HTMLInputElement).checked).toBe(false)
    await pluginCheckbox.setValue(true)

    await clickSave(wrapper)

    expect(lastPutPayload()).toEqual({
      networkEgress: ['10.0.0.0/8', '192.168.0.0/16'],
      approvalRules: ['rule-a', 'rule-b'],
      pluginInstall: true,
      shell: true,
    })
  })

  it('shows a success message and refills the form and effective state after saving', async () => {
    const success = vi.spyOn(ElMessage, 'success').mockReturnValue({} as never)
    try {
      const updated = roleFixture()
      updated[2] = {
        ...updated[2],
        capabilities: { sandboxMode: 'workspace-write' },
      }
      vi.mocked(api.listRoles)
        .mockResolvedValueOnce({ roles: roleFixture() })
        .mockResolvedValueOnce({ roles: updated })
      vi.mocked(api.getEffectiveCapabilities).mockResolvedValue({
        capabilities: { sandboxMode: 'workspace-write' },
      })

      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')
      await editorNameInput(wrapper).setValue('后端二')
      await flushPromises()

      await clickSave(wrapper)

      expect(success).toHaveBeenCalledWith('已保存')
      // Initial load plus the reload after a successful save.
      expect(api.listRoles).toHaveBeenCalledTimes(2)
      // Effective capabilities are refetched for the selected role.
      expect(api.getEffectiveCapabilities).toHaveBeenCalledTimes(2)
      expect(wrapper.find('.field-sandboxMode').text()).toContain('工作区可写')
      const sandboxCustom = wrapper.find(
        '.field-sandboxMode input[type="radio"][value="custom"]',
      )
      expect((sandboxCustom.element as HTMLInputElement).checked).toBe(true)
    } finally {
      success.mockRestore()
    }
  })

  it('reports a failed role update separately and skips the capability write', async () => {
    const success = vi.spyOn(ElMessage, 'success').mockReturnValue({} as never)
    try {
      vi.mocked(api.updateRole).mockRejectedValueOnce(
        Object.assign(new Error('rejected'), { code: 'invalid_approver' }),
      )
      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')
      await editorNameInput(wrapper).setValue('后端二')
      await flushPromises()

      await clickSave(wrapper)

      expect(wrapper.text()).toContain(
        '角色信息保存失败：审批角色必须是当前角色的上级角色或管理员兜底',
      )
      expect(api.putCapabilities).not.toHaveBeenCalled()
      expect(success).not.toHaveBeenCalled()
    } finally {
      success.mockRestore()
    }
  })

  it('reports a failed capability write as a partial save and preserves the edits for retry', async () => {
    const success = vi.spyOn(ElMessage, 'success').mockReturnValue({} as never)
    try {
      vi.mocked(api.updateRole).mockResolvedValueOnce({
        role: { id: 3, parentId: 2, name: '后端二', kind: 'subrole', approverRoleId: null },
      })
      vi.mocked(api.putCapabilities).mockRejectedValueOnce(
        Object.assign(new Error('rejected'), { code: 'invalid_capability' }),
      )
      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')

      await wrapper.find('input[placeholder="角色名称"]').setValue('后端二')
      await chooseMode(wrapper, '.field-tools', 'custom')
      await openDropdown(wrapper, '.field-tools')
      await clickOption('read')

      await clickSave(wrapper)

      expect(wrapper.text()).toContain(
        '角色信息已保存，但能力模板保存失败：能力模板字段不合法，请检查工具、MCP 服务或技能等字段',
      )
      expect(api.updateRole).toHaveBeenCalledTimes(1)
      // No full reload on a partial save, but the PATCH response patches the tree.
      expect(api.listRoles).toHaveBeenCalledTimes(1)
      expect(wrapper.text()).toContain('后端二')
      expect(wrapper.find('.field-tools').text()).toContain('read')
      expect(success).not.toHaveBeenCalled()

      const retry = wrapper
        .findAll('button')
        .find((candidate) => candidate.text().includes('重试'))
      if (retry === undefined) throw new Error('retry button not found')
      await retry.trigger('click')
      await flushPromises()

      // Retry reloads the tree but keeps the unsaved capability edits.
      expect(api.listRoles).toHaveBeenCalledTimes(2)
      expect(wrapper.find('.field-tools').text()).toContain('git')
      expect(wrapper.find('.field-tools').text()).toContain('read')
      expect(wrapper.find('.page-error').exists()).toBe(false)
    } finally {
      success.mockRestore()
    }
  })

  it('keeps edits typed while a save is in flight dirty when the reload fails', async () => {
    let resolveUpdate!: (value: Awaited<ReturnType<typeof api.updateRole>>) => void
    vi.mocked(api.updateRole).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve
        }),
    )
    vi.mocked(api.listRoles)
      .mockResolvedValueOnce({ roles: roleFixture() })
      .mockRejectedValueOnce(new Error('network down'))

    const wrapper = mountPage()
    await flushPromises()
    await selectRole(wrapper, '后端')
    await editorNameInput(wrapper).setValue('后端二')
    await flushPromises()

    // The click starts the save; the update request stays pending.
    await clickSave(wrapper)
    await editorNameInput(wrapper).setValue('后端三')
    await flushPromises()

    resolveUpdate({
      role: { id: 3, parentId: 2, name: '后端二', kind: 'subrole', approverRoleId: null },
    })
    await flushPromises()

    expect(api.putCapabilities).toHaveBeenCalledTimes(1)
    // The reload failed, so the form still shows the mid-flight edit and it
    // must not be recorded as saved.
    expect((editorNameInput(wrapper).element as HTMLInputElement).value).toBe('后端三')
    expect(wrapper.find('.dirty-tag').exists()).toBe(true)
    expect(isSaveDisabled(wrapper)).toBe(false)
  })

  it('closes the error banner', async () => {
    vi.mocked(api.listRoles).mockRejectedValueOnce(new Error('network down'))

    const wrapper = mountPage()
    await flushPromises()

    expect(wrapper.find('.page-error').exists()).toBe(true)
    await wrapper.find('.el-alert__close-btn').trigger('click')
    await flushPromises()
    expect(wrapper.find('.page-error').exists()).toBe(false)
  })

  it('retries loading the role tree from the error banner', async () => {
    vi.mocked(api.listRoles)
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValue({ roles: roleFixture() })

    const wrapper = mountPage()
    await flushPromises()
    expect(wrapper.text()).toContain('加载角色树失败')

    const retry = wrapper
      .findAll('button')
      .find((candidate) => candidate.text().includes('重试'))
    if (retry === undefined) throw new Error('retry button not found')
    await retry.trigger('click')
    await flushPromises()

    // Initial failure plus the retry.
    expect(api.listRoles).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('管理员')
    expect(wrapper.find('.page-error').exists()).toBe(false)
  })

  it('opens the create dialog with root/category defaults and submits the chosen kind and parent', async () => {
    vi.mocked(api.createRole).mockResolvedValue({
      role: { id: 4, parentId: 2, name: '测试子角色', kind: 'subrole', approverRoleId: null },
    })

    const wrapper = mountPage()
    await flushPromises()

    await openCreateDialog(wrapper)
    const dialog = dialogByTitle(wrapper, '新建角色')
    // Defaults: a root-level category, no parent selected.
    expect((dialog.find('input[type="radio"][value="category"]').element as HTMLInputElement).checked).toBe(true)
    expect(dialog.text()).toContain('无（作为根角色）')

    await dialog.find('input[placeholder="角色名称"]').setValue('测试子角色')
    await dialog.find('input[type="radio"][value="subrole"]').setValue(true)
    await flushPromises()

    await dialog.find('.create-parent .el-select__wrapper').trigger('click')
    await flushPromises()
    await clickOption('开发')

    await dialogButton(wrapper, '新建角色', '创建').trigger('click')
    await flushPromises()

    expect(api.createRole).toHaveBeenCalledWith({
      parentId: 2,
      name: '测试子角色',
      kind: 'subrole',
    })
  })

  it('submits parentId null when the new role stays at the root', async () => {
    vi.mocked(api.createRole).mockResolvedValue({
      role: { id: 4, parentId: null, name: '运营', kind: 'category', approverRoleId: null },
    })

    const wrapper = mountPage()
    await flushPromises()
    await openCreateDialog(wrapper)
    await dialogByTitle(wrapper, '新建角色').find('input[placeholder="角色名称"]').setValue('运营')
    await dialogButton(wrapper, '新建角色', '创建').trigger('click')
    await flushPromises()

    expect(api.createRole).toHaveBeenCalledWith({
      parentId: null,
      name: '运营',
      kind: 'category',
    })
  })

  it('selects the new role and reloads the tree after creating', async () => {
    const success = vi.spyOn(ElMessage, 'success').mockReturnValue({} as never)
    try {
      const created = {
        id: 4,
        parentId: null,
        name: '运营',
        kind: 'category' as const,
        approverRoleId: null,
      }
      vi.mocked(api.createRole).mockResolvedValue({ role: created })
      vi.mocked(api.listRoles)
        .mockResolvedValueOnce({ roles: roleFixture() })
        .mockResolvedValueOnce({ roles: [...roleFixture(), { ...created, capabilities: {} }] })

      const wrapper = mountPage()
      await flushPromises()
      await openCreateDialog(wrapper)
      await dialogByTitle(wrapper, '新建角色')
        .find('input[placeholder="角色名称"]')
        .setValue('运营')
      await dialogButton(wrapper, '新建角色', '创建').trigger('click')
      await flushPromises()

      expect(success).toHaveBeenCalledWith('已创建角色')
      expect(api.listRoles).toHaveBeenCalledTimes(2)
      // The new role is selected: its editor is open and its effective state loaded.
      const editorName = wrapper.find('.roles-editor input[placeholder="角色名称"]')
      expect((editorName.element as HTMLInputElement).value).toBe('运营')
      expect(api.getEffectiveCapabilities).toHaveBeenCalledWith(4)
      expect(wrapper.find('.roles-empty').exists()).toBe(false)
      // The tree highlight follows the programmatic selection too.
      expect(isTreeCurrent(wrapper, '运营')).toBe(true)
    } finally {
      success.mockRestore()
    }
  })

  it('shows create errors inside the dialog and keeps it open', async () => {
    vi.mocked(api.createRole).mockRejectedValueOnce(
      Object.assign(new Error('bad parent'), { code: 'invalid_parent' }),
    )

    const wrapper = mountPage()
    await flushPromises()
    await openCreateDialog(wrapper)
    await dialogByTitle(wrapper, '新建角色')
      .find('input[placeholder="角色名称"]')
      .setValue('新角色')
    await dialogButton(wrapper, '新建角色', '创建').trigger('click')
    await flushPromises()

    expect(dialogByTitle(wrapper, '新建角色').text()).toContain(
      '新建角色失败：上级角色不存在，请刷新角色树后重试',
    )
    expect(wrapper.find('.page-error').exists()).toBe(false)
    expect(api.listRoles).toHaveBeenCalledTimes(1)
  })

  it('requires a non-blank role name before calling the API', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await openCreateDialog(wrapper)
    await dialogButton(wrapper, '新建角色', '创建').trigger('click')
    await flushPromises()

    expect(api.createRole).not.toHaveBeenCalled()
    expect(dialogByTitle(wrapper, '新建角色').text()).toContain('角色名称不能为空')
  })

  it('renders the delete button only for non-admin roles', async () => {
    const wrapper = mountPage()
    await flushPromises()

    await selectRole(wrapper, '管理员')
    expect(hasButtonWithText(wrapper, '删除角色')).toBe(false)

    await selectRole(wrapper, '后端')
    expect(hasButtonWithText(wrapper, '删除角色')).toBe(true)
  })

  it('deletes the selected role after confirmation and clears the editor', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    const success = vi.spyOn(ElMessage, 'success').mockReturnValue({} as never)
    try {
      vi.mocked(api.deleteRole).mockResolvedValue(undefined)
      vi.mocked(api.listRoles)
        .mockResolvedValueOnce({ roles: roleFixture() })
        .mockResolvedValueOnce({ roles: roleFixture().filter((role) => role.id !== 3) })

      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')

      await buttonWithText(wrapper, '删除角色').trigger('click')
      await flushPromises()

      expect(confirm).toHaveBeenCalledTimes(1)
      const message = String(confirm.mock.calls[0][0])
      expect(message).toContain('不可恢复')
      expect(message).toContain('无法删除')
      expect(api.deleteRole).toHaveBeenCalledWith(3)
      expect(success).toHaveBeenCalledWith('已删除角色')
      // Initial load plus the reload after the deletion.
      expect(api.listRoles).toHaveBeenCalledTimes(2)
      expect(wrapper.find('.roles-empty').text()).toContain('请选择左侧角色进行编辑')
      expect(wrapper.text()).not.toContain('后端')
      // No stale highlight remains after the selection is cleared.
      expect(wrapper.find('.el-tree-node.is-current').exists()).toBe(false)
    } finally {
      confirm.mockRestore()
      success.mockRestore()
    }
  })

  it('does not delete when the confirmation is cancelled', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue(new Error('cancel'))
    try {
      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')

      await buttonWithText(wrapper, '删除角色').trigger('click')
      await flushPromises()

      expect(confirm).toHaveBeenCalledTimes(1)
      expect(api.deleteRole).not.toHaveBeenCalled()
      expect(wrapper.find('.page-error').exists()).toBe(false)
      expect(wrapper.find('.roles-editor').exists()).toBe(true)
    } finally {
      confirm.mockRestore()
    }
  })

  it('keeps the role and maps role_in_use when deletion is blocked', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    try {
      vi.mocked(api.deleteRole).mockRejectedValueOnce(
        Object.assign(new Error('in use'), { code: 'role_in_use' }),
      )

      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')

      await buttonWithText(wrapper, '删除角色').trigger('click')
      await flushPromises()

      expect(wrapper.find('.page-error').text()).toContain(
        '删除角色失败：该角色仍被用户、子角色或审批引用，不能删除',
      )
      // 重试 only reloads the tree, so a failed delete must not offer it.
      expect(wrapper.find('.retry-button').exists()).toBe(false)
      // The failed deletion keeps the role selected and does not reload the tree.
      expect(wrapper.find('.roles-editor').exists()).toBe(true)
      expect(api.listRoles).toHaveBeenCalledTimes(1)
    } finally {
      confirm.mockRestore()
    }
  })

  it('maps a missing role to a not_found message when deletion races another admin', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    try {
      vi.mocked(api.deleteRole).mockRejectedValueOnce(
        Object.assign(new Error('gone'), { code: 'not_found' }),
      )

      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')

      await buttonWithText(wrapper, '删除角色').trigger('click')
      await flushPromises()

      expect(wrapper.find('.page-error').text()).toContain(
        '删除角色失败：角色不存在或已被删除',
      )
    } finally {
      confirm.mockRestore()
    }
  })

  it('keeps an existing error banner when the delete confirmation is cancelled', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue(new Error('cancel'))
    try {
      vi.mocked(api.updateRole).mockRejectedValueOnce(
        Object.assign(new Error('rejected'), { code: 'invalid_approver' }),
      )

      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')
      await editorNameInput(wrapper).setValue('后端二')
      await flushPromises()
      await clickSave(wrapper)
      expect(wrapper.find('.page-error').text()).toContain('角色信息保存失败')

      await buttonWithText(wrapper, '删除角色').trigger('click')
      await flushPromises()

      expect(api.deleteRole).not.toHaveBeenCalled()
      expect(wrapper.find('.page-error').text()).toContain('角色信息保存失败')
    } finally {
      confirm.mockRestore()
    }
  })

  it('ignores a late effective-capabilities failure for a role deleted meanwhile', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    try {
      let rejectEffective!: (reason: unknown) => void
      vi.mocked(api.getEffectiveCapabilities).mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectEffective = reject
          }),
      )
      vi.mocked(api.deleteRole).mockResolvedValue(undefined)

      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')

      await buttonWithText(wrapper, '删除角色').trigger('click')
      await flushPromises()

      // The selection is gone, so the stale 404 must not resurface as a banner.
      rejectEffective(new Error('404'))
      await flushPromises()
      expect(wrapper.find('.page-error').exists()).toBe(false)
    } finally {
      confirm.mockRestore()
    }
  })

  it('ignores tree clicks while a delete request is in flight', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    try {
      let resolveDelete!: () => void
      vi.mocked(api.deleteRole).mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveDelete = resolve
          }),
      )

      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')
      vi.mocked(api.getEffectiveCapabilities).mockClear()

      await buttonWithText(wrapper, '删除角色').trigger('click')
      await flushPromises()

      await selectRole(wrapper, '开发')
      expect(api.getEffectiveCapabilities).not.toHaveBeenCalledWith(2)

      resolveDelete()
      await flushPromises()
      expect(wrapper.find('.roles-empty').text()).toContain('请选择左侧角色进行编辑')
    } finally {
      confirm.mockRestore()
    }
  })

  it('drops the deleted role from the tree even when the reload fails', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    try {
      vi.mocked(api.deleteRole).mockResolvedValue(undefined)
      vi.mocked(api.listRoles)
        .mockResolvedValueOnce({ roles: roleFixture() })
        .mockRejectedValueOnce(new Error('network down'))

      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')
      await buttonWithText(wrapper, '删除角色').trigger('click')
      await flushPromises()

      expect(wrapper.find('.page-error').text()).toContain('加载角色树失败')
      // The local reconciliation keeps the deleted role out of the stale tree.
      expect(wrapper.text()).not.toContain('后端')
      expect(wrapper.find('.roles-empty').exists()).toBe(true)
    } finally {
      confirm.mockRestore()
    }
  })

  it('shows the unsaved-changes tag after an edit and clears it once saved', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await selectRole(wrapper, '后端')

    expect(wrapper.find('.dirty-tag').exists()).toBe(false)
    // A freshly selected role matches its baseline: nothing to save.
    expect(isSaveDisabled(wrapper)).toBe(true)

    await editorNameInput(wrapper).setValue('后端二')
    await flushPromises()
    expect(wrapper.find('.dirty-tag').text()).toContain('有未保存的修改')
    expect(isSaveDisabled(wrapper)).toBe(false)

    await clickSave(wrapper)
    await flushPromises()

    expect(wrapper.find('.dirty-tag').exists()).toBe(false)
    expect(isSaveDisabled(wrapper)).toBe(true)
  })

  it('prompts before switching roles with unsaved changes and keeps the draft on cancel', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue(new Error('cancel'))
    try {
      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')
      await editorNameInput(wrapper).setValue('后端二')
      await flushPromises()

      await selectRole(wrapper, '开发')

      expect(confirm).toHaveBeenCalledTimes(1)
      expect(String(confirm.mock.calls[0][0])).toContain('有未保存的角色修改')
      expect(String(confirm.mock.calls[0][1])).toBe('未保存的修改')
      // The draft and the selected role survive; the highlight was moved back.
      expect((editorNameInput(wrapper).element as HTMLInputElement).value).toBe('后端二')
      expect(isTreeCurrent(wrapper, '后端')).toBe(true)
      expect(isTreeCurrent(wrapper, '开发')).toBe(false)
      expect(wrapper.find('.dirty-tag').exists()).toBe(true)
      expect(api.getEffectiveCapabilities).not.toHaveBeenCalledWith(2)
    } finally {
      confirm.mockRestore()
    }
  })

  it('switches roles after the admin confirms discarding unsaved changes', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    try {
      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')
      await editorNameInput(wrapper).setValue('后端二')
      await flushPromises()

      await selectRole(wrapper, '开发')

      expect(confirm).toHaveBeenCalledTimes(1)
      expect((editorNameInput(wrapper).element as HTMLInputElement).value).toBe('开发')
      expect(isTreeCurrent(wrapper, '开发')).toBe(true)
      expect(wrapper.find('.dirty-tag').exists()).toBe(false)
    } finally {
      confirm.mockRestore()
    }
  })

  it('reverts unsaved edits from the save bar without leaving the role', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    try {
      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')
      await editorNameInput(wrapper).setValue('后端二')
      await flushPromises()

      // The explicit revert only exists while the form is dirty.
      expect(wrapper.find('.discard-changes-button').exists()).toBe(true)
      await wrapper.find('.discard-changes-button').trigger('click')
      await flushPromises()

      expect(confirm).toHaveBeenCalledTimes(1)
      expect(String(confirm.mock.calls[0][1])).toBe('放弃修改')
      expect((editorNameInput(wrapper).element as HTMLInputElement).value).toBe('后端')
      expect(wrapper.find('.dirty-tag').exists()).toBe(false)
      expect(wrapper.find('.discard-changes-button').exists()).toBe(false)
      expect(api.updateRole).not.toHaveBeenCalled()
    } finally {
      confirm.mockRestore()
    }
  })

  it('keeps the draft when the explicit revert is cancelled', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue(new Error('cancel'))
    try {
      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')
      await editorNameInput(wrapper).setValue('后端二')
      await flushPromises()

      await wrapper.find('.discard-changes-button').trigger('click')
      await flushPromises()

      expect(confirm).toHaveBeenCalledTimes(1)
      expect((editorNameInput(wrapper).element as HTMLInputElement).value).toBe('后端二')
      expect(wrapper.find('.dirty-tag').exists()).toBe(true)
    } finally {
      confirm.mockRestore()
    }
  })

  it('renders the save and clone actions in a sticky footer', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await selectRole(wrapper, '后端')

    const bar = wrapper.find('.roles-save-bar')
    expect(bar.exists()).toBe(true)
    expect(bar.text()).toContain('保存')
    expect(bar.text()).toContain('复制角色')
  })

  it('shows the clone button only for non-admin roles and copies the explicit capabilities', async () => {
    const success = vi.spyOn(ElMessage, 'success').mockReturnValue({} as never)
    try {
      const cloned: RoleWithCapabilities = {
        id: 9,
        parentId: 1,
        name: '开发 副本',
        kind: 'category',
        approverRoleId: null,
        capabilities: { tools: ['git'], shell: true },
      }
      vi.mocked(api.createRole).mockResolvedValue({
        role: { id: 9, parentId: 1, name: '开发 副本', kind: 'category', approverRoleId: null },
      })
      vi.mocked(api.listRoles)
        .mockResolvedValueOnce({ roles: roleFixture() })
        .mockResolvedValueOnce({ roles: [...roleFixture(), cloned] })

      const wrapper = mountPage()
      await flushPromises()

      await selectRole(wrapper, '管理员')
      expect(hasButtonWithText(wrapper, '复制角色')).toBe(false)

      await selectRole(wrapper, '开发')
      expect(hasButtonWithText(wrapper, '复制角色')).toBe(true)

      await buttonWithText(wrapper, '复制角色').trigger('click')
      await flushPromises()

      const dialog = dialogByTitle(wrapper, '复制角色')
      expect(
        (dialog.find('input[placeholder="角色名称"]').element as HTMLInputElement).value,
      ).toBe('开发 副本')
      expect(
        (dialog.find('input[type="radio"][value="category"]').element as HTMLInputElement)
          .checked,
      ).toBe(true)
      expect(dialog.text()).toContain('将复制该角色显式设置的能力模板；继承关系不复制。')

      await dialogButton(wrapper, '复制角色', '复制').trigger('click')
      await flushPromises()

      expect(api.createRole).toHaveBeenCalledWith({
        parentId: 1,
        name: '开发 副本',
        kind: 'category',
      })
      expect(api.putCapabilities).toHaveBeenCalledWith(9, { tools: ['git'], shell: true })
      expect(success).toHaveBeenCalledWith('已复制角色')
      expect(api.listRoles).toHaveBeenCalledTimes(2)
      expect((editorNameInput(wrapper).element as HTMLInputElement).value).toBe('开发 副本')
      expect(isTreeCurrent(wrapper, '开发 副本')).toBe(true)
    } finally {
      success.mockRestore()
    }
  })

  it('keeps the created role and closes the dialog when the capability copy fails', async () => {
    const success = vi.spyOn(ElMessage, 'success').mockReturnValue({} as never)
    try {
      vi.mocked(api.createRole).mockResolvedValue({
        role: { id: 9, parentId: 1, name: '开发 副本', kind: 'category', approverRoleId: null },
      })
      vi.mocked(api.putCapabilities).mockRejectedValueOnce(
        Object.assign(new Error('rejected'), { code: 'invalid_capability' }),
      )
      vi.mocked(api.listRoles)
        .mockResolvedValueOnce({ roles: roleFixture() })
        .mockResolvedValueOnce({
          roles: [
            ...roleFixture(),
            {
              id: 9,
              parentId: 1,
              name: '开发 副本',
              kind: 'category',
              approverRoleId: null,
              capabilities: {},
            },
          ],
        })

      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '开发')
      await buttonWithText(wrapper, '复制角色').trigger('click')
      await flushPromises()
      await dialogButton(wrapper, '复制角色', '复制').trigger('click')
      await flushPromises()

      expect(wrapper.find('.page-error').text()).toContain(
        '已创建角色，但能力模板复制失败，请在新角色中重新保存',
      )
      // The create ran once; the dialog is closed so it cannot create a duplicate.
      expect(api.createRole).toHaveBeenCalledTimes(1)
      expect(api.putCapabilities).toHaveBeenCalledTimes(1)
      expect(dialogByTitle(wrapper, '复制角色').isVisible()).toBe(false)
      expect((editorNameInput(wrapper).element as HTMLInputElement).value).toBe('开发 副本')
      expect(success).not.toHaveBeenCalled()
    } finally {
      success.mockRestore()
    }
  })

  it('filters the role tree by name and restores the selection highlight when cleared', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await selectRole(wrapper, '后端')

    const search = wrapper.find('input[placeholder="搜索角色"]')
    expect(search.exists()).toBe(true)

    await search.setValue('管理')
    await flushPromises()

    expect(visibleTreeLabels(wrapper)).toContain('管理员')
    expect(visibleTreeLabels(wrapper)).not.toContain('开发')
    expect(visibleTreeLabels(wrapper)).not.toContain('后端')

    await search.setValue('')
    await flushPromises()

    expect(visibleTreeLabels(wrapper)).toEqual(['管理员', '开发', '后端'])
    expect(isTreeCurrent(wrapper, '后端')).toBe(true)
  })

  it('shows the no-match hint only while the tree search matches nothing', async () => {
    const wrapper = mountPage()
    await flushPromises()

    const search = wrapper.find('input[placeholder="搜索角色"]')
    expect(wrapper.find('.tree-empty').exists()).toBe(false)

    await search.setValue('不存在的角色')
    await flushPromises()
    expect(wrapper.find('.tree-empty').text()).toContain('没有匹配的角色')
    // The in-tree placeholder is reserved for a genuinely empty role list.
    expect(wrapper.text()).not.toContain('暂无角色')

    await search.setValue('开发')
    await flushPromises()
    expect(wrapper.find('.tree-empty').exists()).toBe(false)
  })

  it('clears the search straight from the no-match hint', async () => {
    const wrapper = mountPage()
    await flushPromises()

    const search = wrapper.find('input[placeholder="搜索角色"]')
    await search.setValue('不存在的角色')
    await flushPromises()
    expect(visibleTreeLabels(wrapper)).toEqual([])

    await wrapper.find('.tree-empty__clear').trigger('click')
    await flushPromises()

    expect((search.element as HTMLInputElement).value).toBe('')
    expect(visibleTreeLabels(wrapper)).toEqual(['管理员', '开发', '后端'])
    expect(wrapper.find('.tree-empty').exists()).toBe(false)
  })

  it('re-applies the tree search when the role data reloads', async () => {
    let resolveList!: (value: { roles: RoleWithCapabilities[] }) => void
    vi.mocked(api.listRoles).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve
        }),
    )

    const wrapper = mountPage()
    const search = wrapper.find('input[placeholder="搜索角色"]')
    await search.setValue('zzz')
    await flushPromises()

    resolveList({ roles: roleFixture() })
    await flushPromises()

    // The query entered before the load finished still hides every fresh node.
    expect(visibleTreeLabels(wrapper)).toEqual([])
    expect(wrapper.find('.tree-empty').exists()).toBe(true)
  })

  it('toggles the whole tree between collapsed and expanded', async () => {
    const wrapper = mountPage()
    await flushPromises()

    await buttonWithText(wrapper, '收起全部').trigger('click')
    await flushPromises()

    const collapsedContainers = wrapper.findAll('.el-tree-node__children')
    expect(
      collapsedContainers.some(
        (node) => (node.element as HTMLElement).style.display === 'none',
      ),
    ).toBe(true)

    await buttonWithText(wrapper, '展开全部').trigger('click')
    await flushPromises()

    expect(hasButtonWithText(wrapper, '收起全部')).toBe(true)
    expect(
      wrapper
        .findAll('.el-tree-node__children')
        .every((node) => (node.element as HTMLElement).style.display !== 'none'),
    ).toBe(true)
  })

  it('lets a dirty page leave without prompting once the session is gone', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue(new Error('cancel'))
    try {
      const { wrapper, router } = await mountPageWithRouter()
      await selectRole(wrapper, '后端')
      await editorNameInput(wrapper).setValue('后端二')
      await flushPromises()
      expect(wrapper.find('.dirty-tag').exists()).toBe(true)

      // Signed in: the unsaved draft still guards route navigation.
      setCurrentUser(makeUser())
      await router.push('/login')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(String(confirm.mock.calls[0][0])).toContain('有未保存的角色修改')
      expect(router.currentRoute.value.path).toBe('/roles')

      // Logout and the global 401 handler clear the session before navigating;
      // the page must not trap the user in the discard dialog.
      clearSession()
      await router.push('/login')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(router.currentRoute.value.path).toBe('/login')
    } finally {
      confirm.mockRestore()
    }
  })

  it('mirrors a failed save into the sticky save bar and clears it with the banner', async () => {
    vi.mocked(api.updateRole).mockRejectedValueOnce(
      Object.assign(new Error('rejected'), { code: 'invalid_approver' }),
    )

    const wrapper = mountPage()
    await flushPromises()
    await selectRole(wrapper, '后端')
    await editorNameInput(wrapper).setValue('后端二')
    await flushPromises()

    await clickSave(wrapper)

    const barError = wrapper.find('.roles-save-bar__error')
    expect(barError.exists()).toBe(true)
    expect(barError.attributes('aria-hidden')).toBe('true')
    expect(barError.text()).toBe(
      '角色信息保存失败：审批角色必须是当前角色的上级角色或管理员兜底',
    )
    // The top banner keeps the full message and the retry affordance.
    expect(wrapper.find('.page-error').text()).toContain('角色信息保存失败')
    expect(wrapper.find('.retry-button').exists()).toBe(true)

    // Closing the banner also clears the save-bar mirror.
    await wrapper.find('.el-alert__close-btn').trigger('click')
    await flushPromises()
    expect(wrapper.find('.page-error').exists()).toBe(false)
    expect(wrapper.find('.roles-save-bar__error').text()).toBe('')
  })

  it('marks the delete confirmation as destructive and names the confirm button', async () => {
    const confirm = vi
      .spyOn(ElMessageBox, 'confirm')
      .mockResolvedValue({ action: 'confirm', value: '' } as never)
    try {
      const wrapper = mountPage()
      await flushPromises()
      await selectRole(wrapper, '后端')

      await buttonWithText(wrapper, '删除角色').trigger('click')
      await flushPromises()

      expect(confirm).toHaveBeenCalledTimes(1)
      const call = confirm.mock.calls[0] as unknown as [
        unknown,
        unknown,
        Record<string, unknown>?,
      ]
      const options = call[2] ?? {}
      expect(options.autofocus).toBe(false)
      expect(options.confirmButtonType).toBe('danger')
      expect(options.confirmButtonText).toBe('删除角色')
    } finally {
      confirm.mockRestore()
    }
  })

  it('makes the role selects searchable and labels options with their branch path', async () => {
    // Same name in two branches: only the path tells them apart.
    const branchy: RoleWithCapabilities[] = [
      { id: 1, parentId: null, name: '管理员', kind: 'admin', approverRoleId: null, capabilities: {} },
      { id: 2, parentId: 1, name: '开发', kind: 'category', approverRoleId: null, capabilities: {} },
      { id: 3, parentId: 2, name: '后端', kind: 'subrole', approverRoleId: null, capabilities: {} },
      { id: 4, parentId: 1, name: '后端', kind: 'subrole', approverRoleId: null, capabilities: {} },
    ]
    vi.mocked(api.listRoles).mockResolvedValue({ roles: branchy })

    const wrapper = mountPage()
    await flushPromises()
    await selectRole(wrapper, '后端')

    const selectByClass = (className: string) => {
      const found = wrapper
        .findAllComponents(ElSelect)
        .find((candidate) => candidate.classes().includes(className))
      if (found === undefined) throw new Error(`select ${className} not found`)
      return found
    }

    const approverSelect = selectByClass('approver-select')
    expect(approverSelect.props('filterable')).toBe(true)
    expect(approverSelect.props('defaultFirstOption')).toBe(true)

    // The approver select renders only the selected role's ancestors, each with
    // the same root-to-role path subtitle.
    await openDropdown(wrapper, '.approver-select')
    const approverPaths = Array.from(
      document.querySelectorAll<HTMLElement>('.el-select-dropdown__item'),
    )
      .map((item) => ({
        name: (item.querySelector('.role-option-name')?.textContent ?? '').trim(),
        path: (item.querySelector('.role-option-path')?.textContent ?? '').trim(),
      }))
      .filter((entry) => entry.name !== '')
    expect(approverPaths).toContainEqual({ name: '管理员', path: '管理员' })
    expect(approverPaths).toContainEqual({ name: '开发', path: '管理员 / 开发' })

    await openCreateDialog(wrapper)
    const createParentSelect = selectByClass('create-parent')
    expect(createParentSelect.props('filterable')).toBe(true)
    expect(createParentSelect.props('defaultFirstOption')).toBe(true)

    await openDropdown(wrapper, '.create-parent')
    const backendOptions = Array.from(
      document.querySelectorAll<HTMLElement>('.el-select-dropdown__item'),
    ).filter(
      (item) => (item.querySelector('.role-option-name')?.textContent ?? '').trim() === '后端',
    )
    const paths = backendOptions.map((item) =>
      (item.querySelector('.role-option-path')?.textContent ?? '').trim(),
    )
    expect(paths).toHaveLength(2)
    expect(paths).toContain('管理员 / 后端')
    expect(paths).toContain('管理员 / 开发 / 后端')

    await dialogButton(wrapper, '新建角色', '取消').trigger('click')
    await flushPromises()
    await buttonWithText(wrapper, '复制角色').trigger('click')
    await flushPromises()

    const cloneParentSelect = selectByClass('clone-parent')
    expect(cloneParentSelect.props('filterable')).toBe(true)
    expect(cloneParentSelect.props('defaultFirstOption')).toBe(true)
  })
})
