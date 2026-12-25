// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import ChangePasswordPage from '../src/pages/ChangePasswordPage.vue'
import { api, ApiError } from '../src/api'
import { clearSession } from '../src/session'
import type { UserSummary } from '@hundred-artisans/shared'

// Keep the real ApiError class (the page checks it with `instanceof`) and only
// replace the network-facing method.
vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return { ...actual, api: { ...actual.api, changePassword: vi.fn(), logout: vi.fn() } }
})

const Blank = { template: '<div />' }

const OLD_PASSWORD = ['Old', 'Pass', '1'].join('').padEnd(10, 'x')
const NEW_PASSWORD = ['New', 'Pass', '1'].join('').padEnd(10, 'x')

const changedUser: UserSummary = {
  id: 1,
  username: 'admin',
  displayName: 'Admin',
  roleId: 1,
  status: 'active',
  mustChangePassword: false,
}

async function mountPage(attachTo?: HTMLElement): Promise<{ wrapper: VueWrapper; router: Router }> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/change-password', component: Blank },
      { path: '/home', component: Blank },
      { path: '/users', component: Blank },
      { path: '/login', component: Blank },
    ],
  })
  await router.push('/change-password')
  await router.isReady()
  const wrapper = mount(ChangePasswordPage, {
    global: { plugins: [ElementPlus, router] },
    ...(attachTo === undefined ? {} : { attachTo }),
  })
  return { wrapper, router }
}

function inputs(wrapper: VueWrapper) {
  return {
    old: wrapper.find('input[placeholder="原密码"]'),
    new: wrapper.find('input[placeholder="新密码"]'),
    confirm: wrapper.find('input[placeholder="确认新密码"]'),
  }
}

async function fillAndSubmit(
  wrapper: VueWrapper,
  oldPassword: string,
  newPassword: string,
  confirmPassword: string,
): Promise<void> {
  const fields = inputs(wrapper)
  await fields.old.setValue(oldPassword)
  await fields.new.setValue(newPassword)
  await fields.confirm.setValue(confirmPassword)
  await wrapper.find('form').trigger('submit')
  await flushPromises()
}

beforeEach(() => {
  vi.clearAllMocks()
  clearSession()
})

afterEach(() => {
  clearSession()
  vi.restoreAllMocks()
})

describe('ChangePasswordPage', () => {
  it('focuses the old-password field on arrival', async () => {
    // focus() only reaches document.activeElement when mounted in the document.
    const { wrapper } = await mountPage(document.body)
    await flushPromises()

    expect(document.activeElement).toBe(inputs(wrapper).old.element)
    wrapper.unmount()
  })

  it('warns while Caps Lock is on and clears the warning on keyup', async () => {
    const { wrapper } = await mountPage()
    const field = inputs(wrapper).new.element

    // jsdom does not track the real modifier state; pin getModifierState on the
    // synthetic events so the page's Caps Lock detection sees a pressed key.
    const down = new KeyboardEvent('keydown', { key: 'A' })
    Object.defineProperty(down, 'getModifierState', {
      value: (key: string) => key === 'CapsLock',
    })
    field.dispatchEvent(down)
    await flushPromises()

    expect(wrapper.find('.caps-hint').text()).toBe('大写锁定已开启')

    const up = new KeyboardEvent('keyup', { key: 'A' })
    Object.defineProperty(up, 'getModifierState', { value: () => false })
    field.dispatchEvent(up)
    await flushPromises()

    expect(wrapper.find('.caps-hint').exists()).toBe(false)
  })

  it('submits old and new passwords and navigates on success', async () => {
    vi.mocked(api.changePassword).mockResolvedValue({ user: changedUser })
    const { wrapper, router } = await mountPage()

    await fillAndSubmit(wrapper, OLD_PASSWORD, NEW_PASSWORD, NEW_PASSWORD)

    expect(api.changePassword).toHaveBeenCalledWith(OLD_PASSWORD, NEW_PASSWORD)
    expect(router.currentRoute.value.path).toBe('/users')
    expect(wrapper.text()).not.toContain(NEW_PASSWORD)
  })

  it('sends a regular user to /home without a workspace overlay', async () => {
    vi.mocked(api.changePassword).mockResolvedValue({
      user: { ...changedUser, isAdmin: false },
    })
    const { wrapper, router } = await mountPage()

    await fillAndSubmit(wrapper, OLD_PASSWORD, NEW_PASSWORD, NEW_PASSWORD)

    expect(router.currentRoute.value.path).toBe('/home')
    expect(wrapper.text()).not.toContain('正在打开你的工作区')
  })

  it('keeps an administrator on the admin console after changing the password', async () => {
    vi.mocked(api.changePassword).mockResolvedValue({
      user: { ...changedUser, isAdmin: true },
    })
    const { wrapper, router } = await mountPage()

    await fillAndSubmit(wrapper, OLD_PASSWORD, NEW_PASSWORD, NEW_PASSWORD)

    expect(router.currentRoute.value.path).toBe('/users')
  })

  it('requires the old password before judging the new one and focuses its field', async () => {
    const { wrapper } = await mountPage(document.body)
    await flushPromises()
    const fields = inputs(wrapper)
    await fields.new.setValue(NEW_PASSWORD)
    await fields.confirm.setValue(NEW_PASSWORD)
    ;(document.activeElement as HTMLElement | null)?.blur()

    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.changePassword).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('请输入原密码')
    expect(document.activeElement).toBe(fields.old.element)
    wrapper.unmount()
  })

  it('rejects a new password that fails the local policy without calling the api', async () => {
    const { wrapper } = await mountPage()

    await fillAndSubmit(wrapper, OLD_PASSWORD, 'short1', 'short1')

    expect(api.changePassword).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('至少 10 位')
  })

  it('rejects a confirmation mismatch without calling the api', async () => {
    const { wrapper } = await mountPage()

    await fillAndSubmit(wrapper, OLD_PASSWORD, NEW_PASSWORD, `${NEW_PASSWORD}x`)

    expect(api.changePassword).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('不一致')
  })

  it('shows the server policy error and keeps the typed fields', async () => {
    vi.mocked(api.changePassword).mockRejectedValue(new ApiError(400, 'password_policy'))
    const { wrapper, router } = await mountPage()

    await fillAndSubmit(wrapper, OLD_PASSWORD, NEW_PASSWORD, NEW_PASSWORD)

    expect(wrapper.text()).toContain('至少 10 位')
    expect(router.currentRoute.value.path).toBe('/change-password')
    expect((inputs(wrapper).old.element as HTMLInputElement).value).toBe(OLD_PASSWORD)
    expect((inputs(wrapper).new.element as HTMLInputElement).value).toBe(NEW_PASSWORD)
    expect((inputs(wrapper).confirm.element as HTMLInputElement).value).toBe(NEW_PASSWORD)
  })

  it('keeps the typed values when local validation fails', async () => {
    const { wrapper } = await mountPage()

    await fillAndSubmit(wrapper, OLD_PASSWORD, 'short1', 'short1')

    expect((inputs(wrapper).old.element as HTMLInputElement).value).toBe(OLD_PASSWORD)
    expect((inputs(wrapper).new.element as HTMLInputElement).value).toBe('short1')
    expect((inputs(wrapper).confirm.element as HTMLInputElement).value).toBe('short1')
  })

  it('clears the password fields only after a successful change', async () => {
    vi.mocked(api.changePassword).mockResolvedValue({ user: changedUser })
    const { wrapper } = await mountPage()

    await fillAndSubmit(wrapper, OLD_PASSWORD, NEW_PASSWORD, NEW_PASSWORD)

    expect((inputs(wrapper).old.element as HTMLInputElement).value).toBe('')
    expect((inputs(wrapper).new.element as HTMLInputElement).value).toBe('')
    expect((inputs(wrapper).confirm.element as HTMLInputElement).value).toBe('')
  })

  it('offers a logout escape and returns to the login page', async () => {
    vi.mocked(api.logout).mockResolvedValue(undefined)
    const { wrapper, router } = await mountPage()

    const button = wrapper
      .findAll('button')
      .find((candidate) => candidate.text().includes('退出登录'))
    expect(button).toBeDefined()
    await button!.trigger('click')
    await flushPromises()

    expect(api.logout).toHaveBeenCalledTimes(1)
    expect(router.currentRoute.value.path).toBe('/login')
  })

  it('stays on the page when logout fails with a server error', async () => {
    vi.mocked(api.logout).mockRejectedValue(new ApiError(500, 'internal_error'))
    const { wrapper, router } = await mountPage()

    const button = wrapper
      .findAll('button')
      .find((candidate) => candidate.text().includes('退出登录'))
    await button!.trigger('click')
    await flushPromises()

    expect(router.currentRoute.value.path).toBe('/change-password')
  })

  it('shows a wrong old password as a form error rather than losing the session', async () => {
    vi.mocked(api.changePassword).mockRejectedValue(new ApiError(401, 'invalid_credentials'))
    const { wrapper, router } = await mountPage()

    await fillAndSubmit(wrapper, 'WrongPass1', NEW_PASSWORD, NEW_PASSWORD)

    expect(wrapper.text()).toContain('原密码不正确')
    expect(router.currentRoute.value.path).toBe('/change-password')
  })

  it('tracks each password requirement live as the user types', async () => {
    const { wrapper } = await mountPage()
    const checks = (): string[] =>
      wrapper.findAll('.password-checks li').map((item) => item.text())

    expect(checks().join(' ')).toContain('至少 10 位')
    expect(checks().join(' ')).toContain('包含字母')
    expect(checks().join(' ')).toContain('包含数字')
    expect(wrapper.findAll('.password-checks li.is-met')).toHaveLength(0)

    await inputs(wrapper).new.setValue('abcdef')
    const metLabels = wrapper
      .findAll('.password-checks li.is-met')
      .map((item) => item.text())
    expect(metLabels).toHaveLength(1)
    expect(metLabels[0]).toContain('包含字母')

    await inputs(wrapper).new.setValue('abcdef12345')
    expect(wrapper.findAll('.password-checks li.is-met')).toHaveLength(3)
  })

  it('shows whether the confirmation matches, only once it has content', async () => {
    const { wrapper } = await mountPage()

    expect(wrapper.find('.confirm-hint').exists()).toBe(false)

    await inputs(wrapper).new.setValue('abcdef12345')
    await inputs(wrapper).confirm.setValue('abcdef12344')
    expect(wrapper.find('.confirm-hint').text()).toContain('两次输入不一致')
    expect(wrapper.find('.confirm-hint').classes()).not.toContain('is-met')

    await inputs(wrapper).confirm.setValue('abcdef12345')
    expect(wrapper.find('.confirm-hint').text()).toContain('两次输入一致')
    expect(wrapper.find('.confirm-hint').classes()).toContain('is-met')
  })
})
