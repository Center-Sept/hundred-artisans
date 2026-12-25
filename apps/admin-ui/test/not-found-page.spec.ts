// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createMemoryHistory, createRouter } from 'vue-router'
import NotFoundPage from '../src/pages/NotFoundPage.vue'
import { api, ApiError } from '../src/api'
import { clearSession, setCurrentUser } from '../src/session'
import type { UserSummary } from '@hundred-artisans/shared'

// Keep the real ApiError class (the page's probe distinguishes none of the
// errors) and only replace the network-facing method.
vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return { ...actual, api: { ...actual.api, me: vi.fn() } }
})

const Blank = { template: '<div />' }

async function mountPage(): Promise<VueWrapper> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/:pathMatch(.*)*', component: NotFoundPage },
      { path: '/users', component: Blank },
      { path: '/secrets', component: Blank },
    ],
  })
  await router.push('/no-such-page')
  await router.isReady()
  return mount(NotFoundPage, { global: { plugins: [ElementPlus, router] } })
}

function user(isAdmin: boolean): UserSummary {
  return {
    id: 1,
    username: 'alice',
    displayName: 'Alice',
    roleId: 1,
    status: 'active',
    mustChangePassword: false,
    isAdmin,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  clearSession()
})

describe('NotFoundPage', () => {
  it('explains the missing page and links back to the console for admins', async () => {
    setCurrentUser(user(true))
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('页面不存在')
    expect(wrapper.find('a[href="/users"]').exists()).toBe(true)
    expect(wrapper.find('a[href="/secrets"]').exists()).toBe(true)
    const workspace = wrapper.find('a[href="/t/alice/"]')
    expect(workspace.exists()).toBe(true)
    expect(workspace.attributes('target')).toBe('_blank')
  })

  it('does not offer the console to a non-admin', async () => {
    setCurrentUser(user(false))
    const wrapper = await mountPage()

    expect(wrapper.find('a[href="/users"]').exists()).toBe(false)
    expect(wrapper.find('a[href="/t/alice/"]').exists()).toBe(true)
    expect(wrapper.find('a[href="/secrets"]').exists()).toBe(true)
  })

  it('still renders for an anonymous visitor', async () => {
    vi.mocked(api.me).mockRejectedValue(new ApiError(401, 'unauthorized'))
    const wrapper = await mountPage()
    await flushPromises()

    expect(wrapper.text()).toContain('页面不存在')
    expect(wrapper.find('a[href="/t/"]').exists()).toBe(false)
    expect(wrapper.find('a[href="/secrets"]').exists()).toBe(true)
    // The probe is quiet: the global 401 reaction must not fire on a public page.
    expect(api.me).toHaveBeenCalledWith({ quiet: true })
  })

  it('discovers a signed-in session on a cold load of the page', async () => {
    let resolveMe!: (value: { user: UserSummary }) => void
    vi.mocked(api.me).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveMe = resolve
        }),
    )
    const wrapper = await mountPage()

    // Before the probe answers there is no session in memory, so no shortcut.
    expect(wrapper.find('a[href="/t/alice/"]').exists()).toBe(false)

    resolveMe({ user: user(true) })
    await flushPromises()

    const workspace = wrapper.find('a[href="/t/alice/"]')
    expect(workspace.exists()).toBe(true)
    expect(workspace.attributes('target')).toBe('_blank')
    expect(workspace.attributes('rel')).toBe('noopener noreferrer')
    expect(api.me).toHaveBeenCalledWith({ quiet: true })
  })

  it('withholds the workspace shortcut from a user who must change the password first', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: { ...user(true), mustChangePassword: true } })
    const wrapper = await mountPage()
    await flushPromises()

    // Following such a link would only bounce back to the password-change page.
    expect(wrapper.find('a[href="/t/alice/"]').exists()).toBe(false)
    expect(wrapper.find('a[href="/secrets"]').exists()).toBe(true)
  })
})
