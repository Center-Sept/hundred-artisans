// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import LoginPage from '../src/pages/LoginPage.vue'
import { api, ApiError } from '../src/api'
import { clearSession, currentUser } from '../src/session'
import { goToWorkspace, loginLanding } from '../src/navigation'
import type { UserSummary } from '@hundred-artisans/shared'

// Keep the real ApiError class (the page checks it with `instanceof`) and only
// replace the network-facing methods.
vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return { ...actual, api: { ...actual.api, login: vi.fn(), mfaVerify: vi.fn(), listSsoProviders: vi.fn() } }
})
// Keep ownWorkspaceRedirect real; only the full-page navigation is observed.
vi.mock('../src/navigation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/navigation')>()
  return { ...actual, goToWorkspace: vi.fn() }
})

const Blank = { template: '<div />' }

function makeUser(mustChangePassword: boolean, isAdmin = true): UserSummary {
  return {
    id: 1,
    username: 'alice',
    displayName: 'Alice',
    roleId: 1,
    status: 'active',
    mustChangePassword,
    isAdmin,
  }
}

async function mountLogin(
  query: Record<string, string> = {},
  attachTo?: HTMLElement,
): Promise<{ wrapper: VueWrapper; router: Router }> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/login', component: Blank },
      { path: '/home', component: Blank },
      { path: '/users', component: Blank },
      { path: '/secrets', component: Blank },
      { path: '/change-password', component: Blank },
      { path: '/mfa-setup', component: Blank },
      { path: '/audit', component: Blank },
    ],
  })
  await router.push({ path: '/login', query })
  await router.isReady()
  const wrapper = mount(LoginPage, {
    global: { plugins: [ElementPlus, router] },
    ...(attachTo === undefined ? {} : { attachTo }),
  })
  return { wrapper, router }
}

async function submitLogin(wrapper: VueWrapper): Promise<void> {
  const inputs = wrapper.findAll('input')
  await inputs[0]!.setValue('admin')
  await inputs[1]!.setValue('OldPass1234')
  await wrapper.find('form').trigger('submit')
  await flushPromises()
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(api.listSsoProviders).mockResolvedValue({ available: false, providers: [] })
  clearSession()
})

afterEach(() => {
  clearSession()
  vi.restoreAllMocks()
})

describe('LoginPage routing', () => {
  it('explains an expired session passed by the global 401 handler', async () => {
    const { wrapper } = await mountLogin({ expired: '1' })

    expect(wrapper.text()).toContain('登录已过期，请重新登录')
  })

  it('focuses the username field and disables autocapitalization on arrival', async () => {
    // focus() only reaches document.activeElement when the component is in the
    // document, so this test alone mounts attached to the body.
    const { wrapper } = await mountLogin({}, document.body)
    await flushPromises()

    const username = wrapper.findAll('input')[0]!.element as HTMLInputElement
    expect(document.activeElement).toBe(username)
    expect(username.getAttribute('autocapitalize')).toBe('off')
    expect(username.getAttribute('spellcheck')).toBe('false')
    wrapper.unmount()
  })

  it('rejects an empty form locally and focuses the username field', async () => {
    const { wrapper } = await mountLogin({}, document.body)
    await flushPromises()
    // Drop the focus the page already placed so the assertion below sees the
    // validation focus rather than the mount-time one.
    ;(document.activeElement as HTMLElement | null)?.blur()

    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.login).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('请输入用户名')
    expect(document.activeElement).toBe(wrapper.findAll('input')[0]!.element)
    wrapper.unmount()
  })

  it('asks for a password and focuses it when only the password is empty', async () => {
    const { wrapper } = await mountLogin({}, document.body)
    await flushPromises()
    const fields = wrapper.findAll('input')
    await fields[0]!.setValue('alice')
    ;(document.activeElement as HTMLElement | null)?.blur()

    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.login).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('请输入密码')
    expect(document.activeElement).toBe(fields[1]!.element)
    wrapper.unmount()
  })

  it('trims the username but sends the password exactly as typed', async () => {
    vi.mocked(api.login).mockResolvedValue({ user: makeUser(false, true) })
    const { wrapper } = await mountLogin()

    const fields = wrapper.findAll('input')
    await fields[0]!.setValue('  alice  ')
    await fields[1]!.setValue(' Secret1234 ')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.login).toHaveBeenCalledWith('alice', ' Secret1234 ')
  })

  it('sends a user who must change their password to /change-password', async () => {
    vi.mocked(api.login).mockResolvedValue({ user: makeUser(true) })
    const { wrapper, router } = await mountLogin()

    await submitLogin(wrapper)

    expect(router.currentRoute.value.path).toBe('/change-password')
  })

  it('sends an administrator to the admin console by default', async () => {
    vi.mocked(api.login).mockResolvedValue({ user: makeUser(false, true) })
    const { wrapper, router } = await mountLogin()

    await submitLogin(wrapper)

    expect(router.currentRoute.value.path).toBe('/users')
    expect(goToWorkspace).not.toHaveBeenCalled()
  })

  it('ignores an off-site redirect and falls back to /users for admins', async () => {
    vi.mocked(api.login).mockResolvedValue({ user: makeUser(false, true) })
    const { wrapper, router } = await mountLogin()
    await router.push('/login?redirect=https://evil.example/')
    await router.isReady()

    await submitLogin(wrapper)

    expect(router.currentRoute.value.path).toBe('/users')
  })

  it('sends a regular user to /home by default', async () => {
    vi.mocked(api.login).mockResolvedValue({ user: makeUser(false, false) })
    const { wrapper, router } = await mountLogin()

    await submitLogin(wrapper)

    expect(goToWorkspace).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/home')
    expect(wrapper.text()).not.toContain('正在打开你的工作区')
  })

  it('sends a regular user straight into their own workspace on a workspace redirect', async () => {
    vi.mocked(api.login).mockResolvedValue({ user: makeUser(false, false) })
    const { wrapper, router } = await mountLogin()
    await router.push('/login?redirect=%2Ft%2Falice%2F')

    await submitLogin(wrapper)

    expect(goToWorkspace).toHaveBeenCalledWith('alice')
    expect(router.currentRoute.value.path).toBe('/login')
    expect(wrapper.text()).toContain('正在打开你的工作区')
  })

  it('sends a regular user to /home instead of another user’s workspace', async () => {
    vi.mocked(api.login).mockResolvedValue({ user: makeUser(false, false) })
    const { wrapper, router } = await mountLogin()
    await router.push('/login?redirect=%2Ft%2Fbob%2F')

    await submitLogin(wrapper)

    expect(goToWorkspace).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/home')
    expect(wrapper.text()).not.toContain('正在打开你的工作区')
  })

  it('sends a regular user to a safe in-app redirect', async () => {
    vi.mocked(api.login).mockResolvedValue({ user: makeUser(false, false) })
    const { wrapper, router } = await mountLogin()
    await router.push('/login?redirect=%2Fsecrets')

    await submitLogin(wrapper)

    expect(goToWorkspace).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/secrets')
  })
})

describe('loginLanding redirect rules', () => {
  it('lands a regular user on /home by default', () => {
    expect(loginLanding(makeUser(false, false), undefined)).toEqual({
      kind: 'route',
      path: '/home',
    })
  })

  it('keeps a same-origin in-app redirect for regular users', () => {
    for (const path of ['/secrets', '/my-context', '/home']) {
      expect(loginLanding(makeUser(false, false), path)).toEqual({ kind: 'route', path })
    }
  })

  it('sends a regular user into their own workspace only', () => {
    expect(loginLanding(makeUser(false, false), '/t/alice')).toEqual({
      kind: 'workspace',
      path: '/t/alice/',
    })
    expect(loginLanding(makeUser(false, false), '/t/alice/')).toEqual({
      kind: 'workspace',
      path: '/t/alice/',
    })
    expect(loginLanding(makeUser(false, false), '/t/alice/kb')).toEqual({
      kind: 'workspace',
      path: '/t/alice/kb',
    })
  })

  it('never sends a regular user into another user’s workspace', () => {
    for (const path of ['/t/bob/', '/t/bob', '/t/bob/kb', '/t/alice2/']) {
      expect(loginLanding(makeUser(false, false), path)).toEqual({ kind: 'route', path: '/home' })
    }
  })

  it('drops protocol-relative and absolute redirects for regular users', () => {
    for (const path of ['//evil.example/t/alice/', 'https://evil.example/', 'javascript:alert(1)']) {
      expect(loginLanding(makeUser(false, false), path)).toEqual({ kind: 'route', path: '/home' })
    }
  })

  it('keeps administrators on the console with their safe redirect', () => {
    expect(loginLanding(makeUser(false, true), undefined)).toEqual({
      kind: 'route',
      path: '/users',
    })
    expect(loginLanding(makeUser(false, true), '/secrets')).toEqual({
      kind: 'route',
      path: '/secrets',
    })
  })

  it('drops protocol-relative and absolute redirects for administrators', () => {
    expect(loginLanding(makeUser(false, true), '//evil.example/')).toEqual({
      kind: 'route',
      path: '/users',
    })
    expect(loginLanding(makeUser(false, true), 'https://evil.example/')).toEqual({
      kind: 'route',
      path: '/users',
    })
  })

  it('keeps the forced password-change and MFA gates ahead of landing', () => {
    expect(loginLanding(makeUser(true, false), undefined)).toEqual({
      kind: 'route',
      path: '/change-password',
    })
    expect(
      loginLanding({ ...makeUser(false, false), mfaEnrollmentRequired: true }, undefined),
    ).toEqual({ kind: 'route', path: '/mfa-setup' })
  })
})

describe('LoginPage MFA second step', () => {
  const challenge = {
    mfaRequired: true as const,
    challengeToken: 'challenge-token-1',
    expiresAt: '2026-12-09T00:05:00.000Z',
  }

  async function reachMfaStep(wrapper: VueWrapper): Promise<void> {
    await submitLogin(wrapper)
  }

  it('asks for a code and issues no session after the password step', async () => {
    vi.mocked(api.login).mockResolvedValue(challenge)
    const { wrapper } = await mountLogin()

    await reachMfaStep(wrapper)

    expect(wrapper.text()).toContain('两步验证')
    expect(wrapper.text()).toContain('密码已通过')
    expect(wrapper.findAll('input')).toHaveLength(1)
    expect(currentUser.value).toBeNull()
    expect(api.mfaVerify).not.toHaveBeenCalled()
  })

  it('exchanges the code for a session and lands an admin in the console', async () => {
    vi.mocked(api.login).mockResolvedValue(challenge)
    vi.mocked(api.mfaVerify).mockResolvedValue({ user: makeUser(false, true) })
    const { wrapper, router } = await mountLogin()

    await reachMfaStep(wrapper)
    await wrapper.findAll('input')[0]!.setValue('123456')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.mfaVerify).toHaveBeenCalledWith({
      challengeToken: 'challenge-token-1',
      code: '123456',
    })
    expect(router.currentRoute.value.path).toBe('/users')
    expect(currentUser.value?.username).toBe('alice')
  })

  it('sends a user who still has to enroll to the forced setup page', async () => {
    vi.mocked(api.login).mockResolvedValue(challenge)
    vi.mocked(api.mfaVerify).mockResolvedValue({
      user: { ...makeUser(false, false), mfaEnrollmentRequired: true },
    })
    const { wrapper, router } = await mountLogin()

    await reachMfaStep(wrapper)
    await wrapper.findAll('input')[0]!.setValue('123456')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(router.currentRoute.value.path).toBe('/mfa-setup')
  })

  it('can fall back to a recovery code', async () => {
    vi.mocked(api.login).mockResolvedValue(challenge)
    vi.mocked(api.mfaVerify).mockResolvedValue({ user: makeUser(false, true) })
    const { wrapper } = await mountLogin()

    await reachMfaStep(wrapper)
    const toggle = wrapper.findAll('button').find((item) => item.text().includes('使用恢复码'))
    await toggle!.trigger('click')
    await flushPromises()
    await wrapper.findAll('input')[0]!.setValue('ABCDE-FGHJK')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.mfaVerify).toHaveBeenCalledWith({
      challengeToken: 'challenge-token-1',
      recoveryCode: 'ABCDE-FGHJK',
    })
  })

  it('explains an invalid or expired challenge and stays on the code step', async () => {
    vi.mocked(api.login).mockResolvedValue(challenge)
    vi.mocked(api.mfaVerify).mockRejectedValue(new ApiError(401, 'invalid_code'))
    const { wrapper, router } = await mountLogin()

    await reachMfaStep(wrapper)
    await wrapper.findAll('input')[0]!.setValue('000000')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(wrapper.text()).toContain('验证码不正确，请重试')
    expect(router.currentRoute.value.path).toBe('/login')
  })

  it('keeps the challenge token when the code is submitted', async () => {
    vi.mocked(api.login).mockResolvedValue(challenge)
    vi.mocked(api.mfaVerify).mockResolvedValue({ user: makeUser(false, true) })
    const { wrapper } = await mountLogin()

    await reachMfaStep(wrapper)
    await wrapper.findAll('input')[0]!.setValue('123456')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.mfaVerify).toHaveBeenCalledWith(
      expect.objectContaining({ challengeToken: 'challenge-token-1' }),
    )
  })

  it('returns to the password step without a session', async () => {
    vi.mocked(api.login).mockResolvedValue(challenge)
    const { wrapper } = await mountLogin()

    await reachMfaStep(wrapper)
    const back = wrapper.findAll('button').find((item) => item.text().includes('返回重新登录'))
    await back!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('使用管理员分配的账号')
    expect(wrapper.findAll('input')).toHaveLength(2)
    expect(currentUser.value).toBeNull()
  })
})

describe('LoginPage SSO entry points', () => {
  it('renders one link per enabled provider and keeps an in-app redirect', async () => {
    vi.mocked(api.listSsoProviders).mockResolvedValue({
      available: true,
      providers: [
        { slug: 'corp', name: '企业统一登录', type: 'oidc' },
        { slug: 'partner', name: '合作方登录', type: 'oidc' },
      ],
    })
    const { wrapper } = await mountLogin({ redirect: '/t/alice/kb' })
    await flushPromises()

    const links = wrapper.findAll('a.sso-link')
    expect(links).toHaveLength(2)
    expect(links[0]!.text()).toBe('用 企业统一登录 登录')
    expect(links[0]!.attributes('href')).toBe(
      '/api/auth/sso/corp/start?redirect=%2Ft%2Falice%2Fkb',
    )
    expect(links[1]!.attributes('href')).toBe(
      '/api/auth/sso/partner/start?redirect=%2Ft%2Falice%2Fkb',
    )
    expect(wrapper.text()).toContain('或使用账号密码')
  })

  it('sends LDAP providers to the directory login page instead of the OIDC start endpoint', async () => {
    vi.mocked(api.listSsoProviders).mockResolvedValue({
      available: true,
      providers: [
        { slug: 'ad', name: '公司 AD', type: 'ldap' },
        { slug: 'corp', name: '企业登录', type: 'oidc' },
      ],
    })
    const { wrapper } = await mountLogin({ redirect: '/t/alice/kb' })
    await flushPromises()

    const links = wrapper.findAll('a.sso-link')
    expect(links[0]!.attributes('href')).toBe('/login/ldap/ad?redirect=%2Ft%2Falice%2Fkb')
    expect(links[1]!.attributes('href')).toBe(
      '/api/auth/sso/corp/start?redirect=%2Ft%2Falice%2Fkb',
    )
  })

  it('drops an off-site redirect from the SSO start link', async () => {
    vi.mocked(api.listSsoProviders).mockResolvedValue({
      available: true,
      providers: [{ slug: 'corp', name: '企业登录', type: 'oidc' }],
    })
    const { wrapper } = await mountLogin({ redirect: 'https://evil.example/' })
    await flushPromises()

    expect(wrapper.find('a.sso-link').attributes('href')).toBe('/api/auth/sso/corp/start')
  })

  it('shows only the password form when no provider is enabled', async () => {
    const { wrapper } = await mountLogin()
    await flushPromises()

    expect(wrapper.findAll('a.sso-link')).toHaveLength(0)
    expect(wrapper.text()).toContain('使用管理员分配的账号进入你的 dsh 工作区。')
    expect(wrapper.findAll('input')).toHaveLength(2)
  })

  it('keeps the password form usable when the provider probe fails', async () => {
    vi.mocked(api.listSsoProviders).mockRejectedValue(new ApiError(500, 'internal_error'))
    const { wrapper } = await mountLogin()
    await flushPromises()

    expect(wrapper.findAll('a.sso-link')).toHaveLength(0)
    expect(wrapper.findAll('input')).toHaveLength(2)
    expect(wrapper.text()).not.toContain('企业登录暂不可用')
  })

  it.each([
    ['sso_denied', '企业登录已取消或被拒绝，请重试。'],
    ['sso_failed', '企业登录失败，请稍后重试，或改用账号密码登录。'],
    ['sso_invalid_state', '企业登录请求已失效，请重新发起。'],
    ['sso_account_not_linked', '该企业账号尚未关联本站账号，请联系管理员开通。'],
    ['sso_account_disabled', '账号已被停用，请联系管理员。'],
    ['sso_mfa_required', '该账号已启用两步验证，请改用账号密码 + 验证码登录。'],
    ['sso_unavailable', '企业登录暂不可用，请稍后重试或使用账号密码登录。'],
    ['unknown_code', '企业登录失败，请稍后重试。'],
  ])('maps the gateway code %s to fixed copy', async (code, copy) => {
    const { wrapper } = await mountLogin({ sso_error: code })

    expect(wrapper.text()).toContain(copy)
    // The gateway's code itself is never shown.
    expect(wrapper.text()).not.toContain(code)
  })

  it('hides the SSO entry points during the MFA step', async () => {
    vi.mocked(api.listSsoProviders).mockResolvedValue({
      available: true,
      providers: [{ slug: 'corp', name: '企业登录', type: 'oidc' }],
    })
    vi.mocked(api.login).mockResolvedValue({
      mfaRequired: true as const,
      challengeToken: 'challenge-token-1',
      expiresAt: '2026-12-09T00:05:00.000Z',
    })
    const { wrapper } = await mountLogin()
    await flushPromises()
    expect(wrapper.findAll('a.sso-link')).toHaveLength(1)

    await submitLogin(wrapper)

    expect(wrapper.findAll('a.sso-link')).toHaveLength(0)
  })
})

describe('LoginPage hints', () => {
  it('warns while Caps Lock is on and clears the warning on keyup', async () => {
    const { wrapper } = await mountLogin()
    const password = wrapper.findAll('input')[1]!.element

    // jsdom does not track the real modifier state; pin getModifierState on the
    // synthetic events so the page's Caps Lock detection sees a pressed key.
    const down = new KeyboardEvent('keydown', { key: 'A' })
    Object.defineProperty(down, 'getModifierState', {
      value: (key: string) => key === 'CapsLock',
    })
    password.dispatchEvent(down)
    await flushPromises()

    expect(wrapper.find('.caps-hint').exists()).toBe(true)
    expect(wrapper.text()).toContain('大写锁定已开启')

    const up = new KeyboardEvent('keyup', { key: 'A' })
    Object.defineProperty(up, 'getModifierState', { value: () => false })
    password.dispatchEvent(up)
    await flushPromises()

    expect(wrapper.find('.caps-hint').exists()).toBe(false)
  })

  it('explains where a forgotten password gets reset', async () => {
    const { wrapper } = await mountLogin()

    expect(wrapper.find('.auth-footnote').text()).toBe('忘记密码？请联系管理员为你重置。')
  })
})
