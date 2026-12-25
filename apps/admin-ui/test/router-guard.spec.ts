// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { ElMessage } from 'element-plus'
import { createMemoryHistory, isNavigationFailure, NavigationFailureType } from 'vue-router'
import { api, ApiError } from '../src/api'
import { createAppRouter } from '../src/router'
import { clearSession } from '../src/session'
import type { UserSummary } from '@hundred-artisans/shared'

// Keep the real ApiError class (the session check uses `instanceof`) and only
// replace the network-facing methods.
vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn(),
    },
  }
})

function makeUser(mustChangePassword: boolean, isAdmin?: boolean): UserSummary {
  const user: UserSummary = {
    id: 1,
    username: 'admin',
    displayName: 'Admin',
    roleId: 1,
    status: 'active',
    mustChangePassword,
  }
  // Only set the flag when the test is explicit about it: an absent flag models
  // an older gateway response.
  if (isAdmin !== undefined) user.isAdmin = isAdmin
  return user
}

function makeMfaPendingUser(): UserSummary {
  return { ...makeUser(false, false), mfaEnrollmentRequired: true }
}

beforeEach(() => {
  vi.clearAllMocks()
  clearSession()
})

describe('router password-change guard', () => {
  it('redirects a flagged user away from /users', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: makeUser(true) })
    const router = createAppRouter(createMemoryHistory())

    await router.push('/users')

    expect(router.currentRoute.value.path).toBe('/change-password')
  })

  it('allows a flagged user to reach /change-password', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: makeUser(true) })
    const router = createAppRouter(createMemoryHistory())

    await router.push('/change-password')

    expect(router.currentRoute.value.path).toBe('/change-password')
  })

  it('changes the password before sending a flagged non-admin to /home', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: makeUser(true, false) })
    const router = createAppRouter(createMemoryHistory())

    await router.push('/users')

    expect(router.currentRoute.value.path).toBe('/change-password')
  })
})

describe('router MFA enrollment guard', () => {
  it.each(['/users', '/projects', '/kb', '/my-context', '/secrets', '/security'])(
    'sends a pending session away from %s to the forced setup page',
    async (path) => {
      vi.mocked(api.me).mockResolvedValue({ user: makeMfaPendingUser() })
      const router = createAppRouter(createMemoryHistory())

      await router.push(path)

      expect(router.currentRoute.value.path).toBe('/mfa-setup')
    },
  )

  it('allows a pending session to reach /mfa-setup', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: makeMfaPendingUser() })
    const router = createAppRouter(createMemoryHistory())

    await router.push('/mfa-setup')

    expect(router.currentRoute.value.path).toBe('/mfa-setup')
    expect(router.currentRoute.value.meta.title).toBe('启用两步验证')
  })

  it('changes a pending session’s password first', async () => {
    vi.mocked(api.me).mockResolvedValue({
      user: { ...makeMfaPendingUser(), mustChangePassword: true },
    })
    const router = createAppRouter(createMemoryHistory())

    await router.push('/users')

    expect(router.currentRoute.value.path).toBe('/change-password')
  })

  it('keeps an enrolled user out of the setup page', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: makeUser(false, true) })
    const router = createAppRouter(createMemoryHistory())

    await router.push('/mfa-setup')

    expect(router.currentRoute.value.path).toBe('/users')
  })

  it('lands a non-admin on /home after MFA setup via the root redirect', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: makeUser(false, false) })
    const router = createAppRouter(createMemoryHistory())

    await router.push('/mfa-setup')

    expect(router.currentRoute.value.path).toBe('/home')
  })

  it('guards /mfa-setup behind the session', async () => {
    vi.mocked(api.me).mockRejectedValue(new ApiError(401, 'unauthorized'))
    const router = createAppRouter(createMemoryHistory())

    await router.push('/mfa-setup')

    expect(router.currentRoute.value.path).toBe('/login')
    expect(router.currentRoute.value.query.redirect).toBe('/mfa-setup')
  })
})

describe('unknown routes', () => {
  it('renders the not-found page without requiring a session', async () => {
    const router = createAppRouter(createMemoryHistory())

    await router.push('/no-such-page')

    expect(router.currentRoute.value.name).toBe('not-found')
    expect(router.currentRoute.value.meta.title).toBe('页面不存在')
    expect(api.me).not.toHaveBeenCalled()
  })
})

describe('router admin guard', () => {
  it.each(['/users', '/roles', '/audit', '/usage', '/context', '/identity-providers'])(
    'sends a non-admin user to /home instead of %s',
    async (path) => {
      vi.mocked(api.me).mockResolvedValue({ user: makeUser(false, false) })
      const router = createAppRouter(createMemoryHistory())

      await router.push(path)

      expect(router.currentRoute.value.path).toBe('/home')
    },
  )

  it('bounces a non-admin who opens / to /home', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: makeUser(false, false) })
    const router = createAppRouter(createMemoryHistory())

    await router.push('/')

    expect(router.currentRoute.value.path).toBe('/home')
  })

  it('guards a requiresAdmin route even when requiresAuth is omitted', async () => {
    // The admin meta implies authentication; a route that declares only
    // requiresAdmin must still send anonymous users to /login.
    vi.mocked(api.me).mockRejectedValue(new ApiError(401, 'unauthorized'))
    const router = createAppRouter(createMemoryHistory())
    router.addRoute({
      path: '/admin-only',
      component: { template: '<div />' },
      meta: { requiresAdmin: true },
    })

    await router.push('/admin-only')

    expect(router.currentRoute.value.path).toBe('/login')
  })

  it.each(['/users', '/roles', '/audit', '/usage', '/context', '/identity-providers'])(
    'lets an administrator reach %s',
    async (path) => {
      vi.mocked(api.me).mockResolvedValue({ user: makeUser(false, true) })
      const router = createAppRouter(createMemoryHistory())

      await router.push(path)

      expect(router.currentRoute.value.path).toBe(path)
    },
  )

  it('treats an absent isAdmin flag as an administrator (older gateway)', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: makeUser(false) })
    const router = createAppRouter(createMemoryHistory())

    await router.push('/users')

    expect(router.currentRoute.value.path).toBe('/users')
  })
})

describe('router session guard', () => {
  it('sets the browser title from the route meta', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: makeUser(false, true) })
    const router = createAppRouter(createMemoryHistory())

    await router.push('/audit')

    expect(document.title).toBe('审计日志 · 百工')
  })

  it('sends a live 401 to login with the redirect and an expired flag', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: makeUser(false, true) })
    const router = createAppRouter(createMemoryHistory())
    await router.push('/users')

    // `listSecrets` is not mocked in this file, so the real request path runs
    // and the global unauthorized handler reacts to its 401.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    )
    try {
      await expect(api.listSecrets()).rejects.toBeInstanceOf(ApiError)
      await flushPromises()

      expect(router.currentRoute.value.path).toBe('/login')
      expect(router.currentRoute.value.query.redirect).toBe('/users')
      expect(router.currentRoute.value.query.expired).toBe('1')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('guards /secrets behind the session', async () => {
    vi.mocked(api.me).mockRejectedValue(new ApiError(401, 'unauthorized'))
    const router = createAppRouter(createMemoryHistory())

    await router.push('/secrets')

    expect(router.currentRoute.value.path).toBe('/login')
    expect(router.currentRoute.value.query.redirect).toBe('/secrets')
  })

  it('sends an anonymous user to /login with the console redirect preserved', async () => {
    vi.mocked(api.me).mockRejectedValue(new ApiError(401, 'unauthorized'))
    const router = createAppRouter(createMemoryHistory())

    await router.push('/users')

    expect(router.currentRoute.value.path).toBe('/login')
    expect(router.currentRoute.value.query.redirect).toBe('/users')
  })

  it('lets a non-admin user reach /home with its title', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: makeUser(false, false) })
    const router = createAppRouter(createMemoryHistory())

    await router.push('/home')

    expect(router.currentRoute.value.path).toBe('/home')
    expect(router.currentRoute.value.meta.title).toBe('首页')
  })

  it.each(['/home', '/projects', '/projects/12', '/kb', '/kb/12', '/my-context', '/security'])(
    'lets a signed-in non-admin user reach %s',
    async (path) => {
      vi.mocked(api.me).mockResolvedValue({ user: makeUser(false, false) })
      const router = createAppRouter(createMemoryHistory())

      await router.push(path)

      expect(router.currentRoute.value.path).toBe(path)
    },
  )

  it('guards /projects behind the session', async () => {
    vi.mocked(api.me).mockRejectedValue(new ApiError(401, 'unauthorized'))
    const router = createAppRouter(createMemoryHistory())

    await router.push('/projects/12')

    expect(router.currentRoute.value.path).toBe('/login')
    expect(router.currentRoute.value.query.redirect).toBe('/projects/12')
  })

  it('keeps a non-numeric project path on the not-found page', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: makeUser(false, true) })
    const router = createAppRouter(createMemoryHistory())

    await router.push('/projects/abc')

    expect(router.currentRoute.value.name).toBe('not-found')
  })

  it('lets a signed-in non-admin user reach /secrets', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: makeUser(false, false) })
    const router = createAppRouter(createMemoryHistory())

    await router.push('/secrets')

    expect(router.currentRoute.value.path).toBe('/secrets')
    expect(router.currentRoute.value.name).toBe('secrets')
  })
})

describe('router session check failures', () => {
  it('reports a 500 session check and stays on the current page', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: makeUser(false, true) })
    const router = createAppRouter(createMemoryHistory())
    await router.push('/users')
    expect(router.currentRoute.value.path).toBe('/users')

    // Forget the cached user so the next navigation hits /auth/me again.
    clearSession()
    vi.mocked(api.me).mockRejectedValue(new ApiError(500, 'internal'))

    const errorSpy = vi.spyOn(ElMessage, 'error').mockReturnValue({} as never)
    try {
      const failure = await router.push('/audit')

      expect(errorSpy).toHaveBeenCalledWith('无法确认登录状态，请检查网络后重试')
      expect(isNavigationFailure(failure, NavigationFailureType.aborted)).toBe(true)
      expect(router.currentRoute.value.path).toBe('/users')

      // The failed check must not be treated as a lost session.
      expect(router.currentRoute.value.path).not.toBe('/login')
      expect(router.currentRoute.value.query.expired).toBeUndefined()

      // Once the gateway answers again, the same navigation goes through.
      vi.mocked(api.me).mockResolvedValue({ user: makeUser(false, true) })
      await router.push('/audit')

      expect(router.currentRoute.value.path).toBe('/audit')
      expect(errorSpy).toHaveBeenCalledTimes(1)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('still sends an expired session to /login without a network error toast', async () => {
    vi.mocked(api.me).mockRejectedValue(new ApiError(401, 'unauthorized'))
    const router = createAppRouter(createMemoryHistory())

    const errorSpy = vi.spyOn(ElMessage, 'error').mockReturnValue({} as never)
    try {
      await router.push('/users')

      expect(router.currentRoute.value.path).toBe('/login')
      expect(router.currentRoute.value.query.redirect).toBe('/users')
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
      clearSession()
    }
  })
})
