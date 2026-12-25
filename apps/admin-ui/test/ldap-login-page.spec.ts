// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import LdapLoginPage from '../src/pages/LdapLoginPage.vue'
import { api, ApiError } from '../src/api'
import { clearSession, currentUser } from '../src/session'
import { goToWorkspace } from '../src/navigation'
import type { UserSummary } from '@hundred-artisans/shared'

// Keep the real ApiError class (the page checks it with `instanceof`) and only
// replace the network-facing methods.
vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: { ...actual.api, listSsoProviders: vi.fn(), ldapLogin: vi.fn() },
  }
})
// Keep the landing rules real; only the full-page workspace navigation is observed.
vi.mock('../src/navigation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/navigation')>()
  return { ...actual, goToWorkspace: vi.fn() }
})

const Blank = { template: '<div />' }

function makeUser(overrides: Partial<UserSummary> = {}): UserSummary {
  return {
    id: 7,
    username: 'alice',
    displayName: 'Alice',
    roleId: 2,
    status: 'active',
    mustChangePassword: false,
    isAdmin: false,
    ...overrides,
  }
}

async function mountPage(
  slug = 'ad',
  query: Record<string, string> = {},
): Promise<{ wrapper: VueWrapper; router: Router }> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/login', component: Blank },
      { path: '/login/ldap/:slug', component: Blank },
      { path: '/home', component: Blank },
      { path: '/users', component: Blank },
      { path: '/change-password', component: Blank },
      { path: '/mfa-setup', component: Blank },
      { path: '/:pathMatch(.*)*', component: Blank },
    ],
  })
  await router.push({ path: `/login/ldap/${slug}`, query })
  await router.isReady()
  const wrapper = mount(LdapLoginPage, { global: { plugins: [ElementPlus, router] } })
  await flushPromises()
  return { wrapper, router }
}

async function submitPassword(wrapper: VueWrapper, username: string, password: string): Promise<void> {
  const fields = wrapper.findAll('input')
  await fields[0]!.setValue(username)
  await fields[1]!.setValue(password)
  await wrapper.find('form').trigger('submit')
  await flushPromises()
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(api.listSsoProviders).mockResolvedValue({
    available: true,
    providers: [{ slug: 'ad', name: '公司 AD', type: 'ldap' }],
  })
  clearSession()
})

afterEach(() => {
  clearSession()
  vi.restoreAllMocks()
})

describe('LdapLoginPage', () => {
  it('shows the provider name and links back to the account login', async () => {
    const { wrapper } = await mountPage('ad')

    expect(wrapper.text()).toContain('企业目录登录')
    expect(wrapper.text()).toContain('公司 AD')
    const back = wrapper.find('a')
    expect(back.text()).toBe('使用账号密码或其它方式登录')
    expect(back.attributes('href')).toBe('/login')
  })

  it('blocks an unknown or disabled directory entry instead of rendering the form', async () => {
    const { wrapper } = await mountPage('ghost')

    expect(wrapper.text()).toContain('该目录登录入口不存在或已停用')
    expect(wrapper.findAll('input')).toHaveLength(0)
  })

  it('still renders the form when the provider probe fails', async () => {
    vi.mocked(api.listSsoProviders).mockRejectedValue(new ApiError(500, 'internal_error'))
    const { wrapper } = await mountPage('ad')

    expect(wrapper.text()).toContain('无法确认该登录入口的状态，仍可尝试登录。')
    expect(wrapper.findAll('input')).toHaveLength(2)
  })

  it('validates empty fields locally before touching the directory', async () => {
    const { wrapper } = await mountPage('ad')

    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('请输入目录用户名')
    expect(api.ldapLogin).not.toHaveBeenCalled()

    await wrapper.findAll('input')[0]!.setValue('alice')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('请输入密码')
    expect(api.ldapLogin).not.toHaveBeenCalled()
  })

  it('trims the username, sends the password as typed and lands on /home', async () => {
    vi.mocked(api.ldapLogin).mockResolvedValue({ user: makeUser() })
    const { wrapper, router } = await mountPage('ad')

    await submitPassword(wrapper, '  alice  ', ' Dir Pass 1234 ')

    expect(api.ldapLogin).toHaveBeenCalledWith({
      slug: 'ad',
      username: 'alice',
      password: ' Dir Pass 1234 ',
    })
    expect(currentUser.value?.username).toBe('alice')
    expect(goToWorkspace).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/home')
  })

  it('sends a regular user straight into their own workspace on a workspace redirect', async () => {
    vi.mocked(api.ldapLogin).mockResolvedValue({ user: makeUser() })
    const { wrapper } = await mountPage('ad', { redirect: '/t/alice/' })

    await submitPassword(wrapper, 'alice', 'DirPass1234')

    expect(goToWorkspace).toHaveBeenCalledWith('alice')
  })

  it('sends a regular user to /home instead of another user’s workspace', async () => {
    vi.mocked(api.ldapLogin).mockResolvedValue({ user: makeUser() })
    const { wrapper, router } = await mountPage('ad', { redirect: '/t/bob/' })

    await submitPassword(wrapper, 'alice', 'DirPass1234')

    expect(goToWorkspace).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/home')
  })

  it('keeps an administrator on the admin console by default', async () => {
    vi.mocked(api.ldapLogin).mockResolvedValue({ user: makeUser({ isAdmin: true }) })
    const { wrapper, router } = await mountPage('ad')

    await submitPassword(wrapper, 'alice', 'DirPass1234')

    expect(goToWorkspace).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/users')
  })

  it('asks for a TOTP code when the local account has MFA enabled', async () => {
    const challengeToken = ['challenge', 'token'].join('-')
    vi.mocked(api.ldapLogin)
      .mockResolvedValueOnce({
        mfaRequired: true as const,
        challengeToken,
        expiresAt: '2026-12-11T00:05:00.000Z',
      })
      .mockResolvedValueOnce({ user: makeUser() })
    const { wrapper, router } = await mountPage('ad')

    await submitPassword(wrapper, 'alice', 'DirPass1234')
    expect(wrapper.text()).toContain('两步验证')
    expect(wrapper.text()).toContain('目录密码已通过')
    expect(wrapper.findAll('input')).toHaveLength(1)

    await wrapper.findAll('input')[0]!.setValue('123456')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.ldapLogin).toHaveBeenLastCalledWith({
      slug: 'ad',
      challengeToken,
      code: '123456',
    })
    expect(goToWorkspace).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/home')
  })

  it('accepts a recovery code on the second step', async () => {
    const challengeToken = ['challenge', 'token'].join('-')
    vi.mocked(api.ldapLogin)
      .mockResolvedValueOnce({
        mfaRequired: true as const,
        challengeToken,
        expiresAt: '2026-12-11T00:05:00.000Z',
      })
      .mockResolvedValueOnce({ user: makeUser() })
    const { wrapper } = await mountPage('ad')

    await submitPassword(wrapper, 'alice', 'DirPass1234')
    const toggle = wrapper.findAll('button').find((item) => item.text() === '使用恢复码')
    await toggle!.trigger('click')
    await flushPromises()

    await wrapper.findAll('input')[0]!.setValue('ABCDE-FGHIJ')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.ldapLogin).toHaveBeenLastCalledWith({
      slug: 'ad',
      challengeToken,
      recoveryCode: 'ABCDE-FGHIJ',
    })
  })

  it('shows fixed copy for directory failures and never the gateway code', async () => {
    vi.mocked(api.ldapLogin).mockRejectedValue(new ApiError(401, 'invalid_credentials'))
    const { wrapper } = await mountPage('ad')

    await submitPassword(wrapper, 'alice', 'wrong-password')

    expect(wrapper.text()).toContain('用户名或密码错误')
    expect(wrapper.text()).not.toContain('invalid_credentials')
    expect(currentUser.value).toBeNull()
    expect(goToWorkspace).not.toHaveBeenCalled()
  })

  it('explains an unlinked account without redirecting', async () => {
    vi.mocked(api.ldapLogin).mockRejectedValue(new ApiError(403, 'sso_account_not_linked'))
    const { wrapper, router } = await mountPage('ad')

    await submitPassword(wrapper, 'alice', 'DirPass1234')

    expect(wrapper.text()).toContain('该目录账号尚未关联本站账号，请联系管理员开通')
    expect(router.currentRoute.value.path).toBe('/login/ldap/ad')
    expect(goToWorkspace).not.toHaveBeenCalled()
  })
})
