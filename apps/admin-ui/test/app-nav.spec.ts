// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import App from '../src/App.vue'
import { api, ApiError } from '../src/api'
import { clearSession, currentUser, setCurrentUser } from '../src/session'
import type { UserSummary } from '@hundred-artisans/shared'

// Keep the real ApiError class (the page checks it with `instanceof`) and only
// replace the network-facing method.
vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return { ...actual, api: { ...actual.api, logout: vi.fn() } }
})

const Blank = { template: '<div />' }

async function mountAt(path: string, attachTo?: HTMLElement): Promise<ReturnType<typeof mount>> {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/login', component: Blank },
      { path: '/login/ldap/:slug', component: Blank },
      { path: '/home', component: Blank },
      { path: '/change-password', component: Blank },
      { path: '/users', component: Blank },
      { path: '/roles', component: Blank },
      { path: '/audit', component: Blank },
      { path: '/usage', component: Blank },
      { path: '/context', component: Blank },
      { path: '/system', component: Blank },
      { path: '/api-keys', component: Blank },
      { path: '/webhooks', component: Blank },
      { path: '/identity-providers', component: Blank },
      { path: '/my-context', component: Blank },
      { path: '/mfa-setup', component: Blank },
      { path: '/security', component: Blank },
      { path: '/secrets', component: Blank },
      { path: '/projects', component: Blank },
      { path: '/projects/:projectId(\\d+)', component: Blank },
      { path: '/org', component: Blank },
      { path: '/kb', component: Blank },
      { path: '/kb/:articleId(\\d+)', component: Blank },
      { path: '/:pathMatch(.*)*', component: Blank },
    ],
  })
  await router.push(path)
  await router.isReady()
  return mount(App, {
    global: { plugins: [ElementPlus, router] },
    ...(attachTo === undefined ? {} : { attachTo }),
  })
}

afterEach(() => {
  clearSession()
  vi.restoreAllMocks()
})

describe('App navigation', () => {
  it('renders the admin links and highlights the active route', async () => {
    const user: UserSummary = {
      id: 2,
      username: 'alice',
      displayName: 'Alice',
      roleId: 1,
      status: 'active',
      mustChangePassword: false,
      isAdmin: true,
    }
    setCurrentUser(user)
    const wrapper = await mountAt('/users')
    const links = wrapper.findAll('a.app-nav__link')

    expect(links.map((link) => link.text())).toEqual([
      '首页',
      '项目',
      '组织',
      '知识库',
      '用户管理',
      '角色',
      '审计',
      '用量',
      '上下文',
      '系统状态',
      'API 密钥',
      'Webhook',
      '身份源',
      '我的上下文',
      '安全',
      '我的密钥',
      '我的工作区',
    ])
    expect(links.map((link) => link.attributes('href'))).toEqual([
      '/home',
      '/projects',
      '/org',
      '/kb',
      '/users',
      '/roles',
      '/audit',
      '/usage',
      '/context',
      '/system',
      '/api-keys',
      '/webhooks',
      '/identity-providers',
      '/my-context',
      '/security',
      '/secrets',
      '/t/alice/',
    ])
    expect(wrapper.find('a.app-nav__link.router-link-active').text()).toBe('用户管理')
    expect(wrapper.find('.app-nav__brand').text()).toContain('百工')
  })

  it('shows the secrets link to a signed-in non-admin user', async () => {
    const user: UserSummary = {
      id: 3,
      username: 'bob',
      displayName: 'Bob',
      roleId: 2,
      status: 'active',
      mustChangePassword: false,
      isAdmin: false,
    }
    setCurrentUser(user)
    try {
      const wrapper = await mountAt('/secrets')
      const links = wrapper.findAll('a.app-nav__link')
      expect(links.map((link) => link.text())).toContain('我的密钥')
      expect(links.find((link) => link.text() === '我的密钥')?.attributes('href')).toBe('/secrets')
    } finally {
      clearSession()
    }
  })

  it('hides the admin links from a non-admin user', async () => {
    const user: UserSummary = {
      id: 3,
      username: 'bob',
      displayName: 'Bob',
      roleId: 2,
      status: 'active',
      mustChangePassword: false,
      isAdmin: false,
    }
    setCurrentUser(user)
    try {
      const wrapper = await mountAt('/secrets')
      const labels = wrapper.findAll('a.app-nav__link').map((link) => link.text())

      expect(labels).not.toContain('用户管理')
      expect(labels).not.toContain('角色')
      expect(labels).not.toContain('审计')
      expect(labels).not.toContain('用量')
      expect(labels).not.toContain('上下文')
      expect(labels).not.toContain('系统状态')
      expect(labels).not.toContain('API 密钥')
      expect(labels).not.toContain('Webhook')
      expect(labels).not.toContain('身份源')
      expect(labels).toContain('首页')
      expect(labels).toContain('项目')
      expect(labels).toContain('组织')
      expect(labels).toContain('知识库')
      expect(labels).toContain('我的上下文')
      expect(labels).toContain('安全')
      expect(labels).toContain('我的密钥')
      expect(labels).toContain('我的工作区')
      expect(wrapper.text()).toContain('退出登录')
      // The brand points at the user's home page instead of the console.
      expect(wrapper.find('a.app-nav__brand').attributes('href')).toBe('/home')
    } finally {
      clearSession()
    }
  })

  it('shows every link to an administrator', async () => {
    const user: UserSummary = {
      id: 2,
      username: 'alice',
      displayName: 'Alice',
      roleId: 1,
      status: 'active',
      mustChangePassword: false,
      isAdmin: true,
    }
    setCurrentUser(user)
    try {
      const wrapper = await mountAt('/users')
      const labels = wrapper.findAll('a.app-nav__link').map((link) => link.text())

      expect(labels).toEqual([
        '首页',
        '项目',
        '组织',
        '知识库',
        '用户管理',
        '角色',
        '审计',
        '用量',
        '上下文',
        '系统状态',
        'API 密钥',
        'Webhook',
        '身份源',
        '我的上下文',
        '安全',
        '我的密钥',
        '我的工作区',
      ])
      expect(wrapper.find('a.app-nav__brand').attributes('href')).toBe('/users')
      const workspace = wrapper
        .findAll('a.app-nav__link')
        .find((link) => link.text() === '我的工作区')
      expect(workspace?.attributes('target')).toBe('_blank')
      expect(workspace?.attributes('rel')).toBe('noopener noreferrer')
    } finally {
      clearSession()
    }
  })

  it('keeps the admin links when the isAdmin flag is absent (older gateway)', async () => {
    const user: UserSummary = {
      id: 4,
      username: 'carol',
      displayName: 'Carol',
      roleId: 1,
      status: 'active',
      mustChangePassword: false,
    }
    setCurrentUser(user)
    try {
      const wrapper = await mountAt('/users')
      const labels = wrapper.findAll('a.app-nav__link').map((link) => link.text())

      expect(labels).toContain('用户管理')
      expect(labels).toContain('角色')
      expect(labels).toContain('审计')
      expect(wrapper.find('a.app-nav__brand').attributes('href')).toBe('/users')
    } finally {
      clearSession()
    }
  })

  it('renders no navigation or skip link on login, change-password and MFA setup', async () => {
    for (const path of ['/login', '/login/ldap/ad', '/change-password', '/mfa-setup']) {
      const wrapper = await mountAt(path)

      expect(wrapper.find('header').exists()).toBe(false)
      expect(wrapper.find('.skip-link').exists()).toBe(false)
      expect(wrapper.findAll('a')).toHaveLength(0)
      wrapper.unmount()
    }
  })

  it('puts a skip link first and moves focus into the main content', async () => {
    const user: UserSummary = {
      id: 2,
      username: 'alice',
      displayName: 'Alice',
      roleId: 1,
      status: 'active',
      mustChangePassword: false,
      isAdmin: true,
    }
    setCurrentUser(user)
    const wrapper = await mountAt('/users', document.body)

    const skip = wrapper.find('a.skip-link')
    expect(skip.exists()).toBe(true)
    expect(skip.text()).toBe('跳到主要内容')
    expect(skip.attributes('href')).toBe('#main-content')
    // It is the first anchor in the page, ahead of the brand and nav links.
    expect(wrapper.find('a').attributes('href')).toBe('#main-content')

    const main = wrapper.find('#main-content')
    expect(main.exists()).toBe(true)
    expect(main.attributes('tabindex')).toBe('-1')

    await skip.trigger('click')
    await flushPromises()

    expect(document.activeElement).toBe(main.element)
    wrapper.unmount()
  })

  it('shows a login link instead of console actions to an anonymous visitor', async () => {
    const wrapper = await mountAt('/missing-page')

    const labels = wrapper.findAll('a.app-nav__link').map((link) => link.text())
    expect(labels).not.toContain('首页')
    expect(labels).not.toContain('项目')
    expect(labels).not.toContain('知识库')
    expect(labels).not.toContain('用户管理')
    expect(labels).not.toContain('角色')
    expect(labels).not.toContain('审计')
    expect(labels).not.toContain('上下文')
    expect(labels).not.toContain('系统状态')
    expect(labels).not.toContain('我的上下文')
    expect(wrapper.text()).not.toContain('退出登录')

    const login = wrapper.findAll('a').find((link) => link.text() === '登录')
    expect(login).toBeDefined()
    expect(login!.attributes('href')).toBe('/login')
    wrapper.unmount()
  })

  it('shows the signed-in user and a logout button', async () => {
    const user: UserSummary = {
      id: 2,
      username: 'alice',
      displayName: 'Alice',
      roleId: 2,
      status: 'active',
      mustChangePassword: false,
      isAdmin: true,
    }
    setCurrentUser(user)
    try {
      const wrapper = await mountAt('/users')
      expect(wrapper.text()).toContain('Alice')
      expect(wrapper.text()).toContain('退出登录')
    } finally {
      clearSession()
    }
  })

  it('clears the session and returns to login after a successful logout', async () => {
    const user: UserSummary = {
      id: 2,
      username: 'alice',
      displayName: 'Alice',
      roleId: 2,
      status: 'active',
      mustChangePassword: false,
      isAdmin: true,
    }
    vi.mocked(api.logout).mockResolvedValue(undefined)
    setCurrentUser(user)
    const wrapper = await mountAt('/users')

    await wrapper.find('.app-nav__actions button').trigger('click')
    await flushPromises()

    expect(api.logout).toHaveBeenCalled()
    expect(currentUser.value).toBeNull()
  })

  it('keeps the user signed in when the server logout fails', async () => {
    const user: UserSummary = {
      id: 2,
      username: 'alice',
      displayName: 'Alice',
      roleId: 2,
      status: 'active',
      mustChangePassword: false,
      isAdmin: true,
    }
    vi.mocked(api.logout).mockRejectedValue(new ApiError(500, 'internal_error'))
    setCurrentUser(user)
    const wrapper = await mountAt('/users')

    await wrapper.find('.app-nav__actions button').trigger('click')
    await flushPromises()

    expect(currentUser.value?.username).toBe('alice')
    expect(wrapper.find('header').exists()).toBe(true)
    clearSession()
  })
})
