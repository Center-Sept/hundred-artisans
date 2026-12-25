// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent } from 'vue'
import { RouterView, createMemoryHistory, createRouter, type Router } from 'vue-router'
import ElementPlus, { ElInput, ElMessageBox } from 'element-plus'
import SecretsPage from '../src/pages/SecretsPage.vue'
import { api, ApiError, type SecretMeta } from '../src/api'
import { clearSession, setCurrentUser } from '../src/session'
import type { UserSummary } from '@hundred-artisans/shared'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listSecrets: vi.fn(),
      setSecret: vi.fn(),
      deleteSecret: vi.fn(),
    },
  }
})

// The clear confirmation is a modal; stub it so tests can drive both outcomes.
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { confirm: vi.fn() } }
})

/** jsdom has no ResizeObserver; Element Plus tabs observe their container. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function metas(): SecretMeta[] {
  return [
    { kind: 'gitlab-pat', configured: true, updatedAt: '2026-12-01T08:30:00.000Z' },
    { kind: 'gitlab-ssh-key', configured: false, updatedAt: null },
    { kind: 'oag-pat', configured: false, updatedAt: null },
    { kind: 'mail-authcode', configured: false, updatedAt: null },
    { kind: 'tencent-meeting-token', configured: false, updatedAt: null },
    { kind: 'deploy-env', configured: false, updatedAt: null },
  ]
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
      { path: '/secrets', component: SecretsPage },
      { path: '/users', component: Blank },
    ],
  })
  await router.push('/secrets')
  await router.isReady()
  const wrapper = mount(RouterView, { global: { plugins: [ElementPlus, router] } })
  mountedWrapper = wrapper
  await flushPromises()
  return { wrapper, router }
}

async function mountPage(): Promise<VueWrapper> {
  return (await mountPageWithRouter()).wrapper
}

let mountedWrapper: VueWrapper | null = null

afterEach(() => {
  // Unmounting also removes the beforeunload listener, so dirty pages from
  // one test cannot affect the next.
  mountedWrapper?.unmount()
  mountedWrapper = null
})

function card(wrapper: VueWrapper, kind: string) {
  const found = wrapper.find(`[data-secret-card="${kind}"]`)
  if (!found.exists()) throw new Error(`card ${kind} not found`)
  return found
}

async function clickCardButton(wrapper: VueWrapper, kind: string, label: string): Promise<void> {
  const target = card(wrapper, kind)
    .findAll('button')
    .find((button) => button.text().includes(label))
  if (target === undefined) throw new Error(`${label} button not found in ${kind}`)
  await target.trigger('click')
  await flushPromises()
}

function saveButton(wrapper: VueWrapper, kind: string) {
  const target = card(wrapper, kind)
    .findAll('button')
    .find((button) => button.text().includes('保存'))
  if (target === undefined) throw new Error(`save button not found in ${kind}`)
  return target
}

function clearButton(wrapper: VueWrapper, kind: string) {
  const target = card(wrapper, kind)
    .findAll('button')
    .find((button) => button.text().includes('清除'))
  if (target === undefined) throw new Error(`clear button not found in ${kind}`)
  return target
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

beforeEach(() => {
  vi.clearAllMocks()
  clearSession()
  // SecretsPage is only reachable while signed in; the leave guard trusts
  // the session state when deciding whether to warn.
  setCurrentUser(makeUser())
  vi.mocked(api.listSecrets).mockResolvedValue({ secrets: metas() })
  vi.mocked(api.setSecret).mockResolvedValue(undefined)
  vi.mocked(api.deleteSecret).mockResolvedValue(undefined)
  vi.mocked(ElMessageBox.confirm).mockResolvedValue('confirm' as never)
})

describe('SecretsPage', () => {
  it('renders exactly six cards in the documented order', async () => {
    const wrapper = await mountPage()

    const cards = wrapper.findAll('[data-secret-card]')
    expect(cards).toHaveLength(6)
    expect(cards.map((entry) => entry.attributes('data-secret-card'))).toEqual([
      'gitlab-pat',
      'gitlab-ssh-key',
      'oag-pat',
      'mail-authcode',
      'tencent-meeting-token',
      'deploy-env',
    ])
    expect(wrapper.findAll('.secret-card__title').map((title) => title.text())).toEqual([
      'GitLab 访问令牌 (PAT)',
      'GitLab SSH 私钥',
      'OAG 个人访问令牌',
      '企业邮箱授权码',
      '腾讯会议 Token',
      '部署环境配置',
    ])
  })

  it('shows configured status with the time and never echoes a stored value', async () => {
    const wrapper = await mountPage()

    const configured = card(wrapper, 'gitlab-pat').text()
    expect(configured).toContain('已配置')
    expect(configured).toContain('2026-')
    expect(card(wrapper, 'oag-pat').text()).toContain('未配置')

    for (const input of wrapper.findAll('input')) {
      expect((input.element as HTMLInputElement).value).toBe('')
    }
    for (const textarea of wrapper.findAll('textarea')) {
      expect((textarea.element as HTMLTextAreaElement).value).toBe('')
    }
  })

  it('uses password inputs for tokens and textareas for SSH and deploy env', async () => {
    const wrapper = await mountPage()

    expect(card(wrapper, 'gitlab-pat').find('input[type="password"]').exists()).toBe(true)
    expect(card(wrapper, 'gitlab-ssh-key').find('textarea').exists()).toBe(true)
    expect(card(wrapper, 'oag-pat').find('input[type="password"]').exists()).toBe(true)
    expect(card(wrapper, 'mail-authcode').find('input[type="password"]').exists()).toBe(true)
    expect(card(wrapper, 'deploy-env').find('textarea').exists()).toBe(true)
  })

  it('shows the GitLab tab guides and notes SSH wins when both are configured', async () => {
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('Access Tokens')
    expect(wrapper.text()).toContain('read_api')
    // SSH tab pane content is rendered too (hidden until selected).
    expect(wrapper.text()).toContain('ssh-keygen -t ed25519')
    expect(wrapper.text()).toContain('git@git.example.com:')
    expect(wrapper.text()).toContain('优先使用 SSH')
  })

  it('saves the typed value and tells the user it is applied', async () => {
    const wrapper = await mountPage()
    const patCard = card(wrapper, 'gitlab-pat')

    await patCard.find('input').setValue('fake-pat-value-not-real')
    await clickCardButton(wrapper, 'gitlab-pat', '保存')

    expect(api.setSecret).toHaveBeenCalledWith('gitlab-pat', 'fake-pat-value-not-real')
    // Status is refreshed after a write.
    expect(api.listSecrets).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('已应用，新开命令即可使用')
    // The value is never kept in UI state after a successful save.
    expect((patCard.find('input').element as HTMLInputElement).value).toBe('')
  })

  it('saves a textarea secret too', async () => {
    const wrapper = await mountPage()

    await card(wrapper, 'deploy-env').find('textarea').setValue('FAKE_KEY=fake-value')
    await clickCardButton(wrapper, 'deploy-env', '保存')

    expect(api.setSecret).toHaveBeenCalledWith('deploy-env', 'FAKE_KEY=fake-value')
  })

  it('reports a deferred apply on 502 (value saved, workspace not running)', async () => {
    vi.mocked(api.setSecret).mockRejectedValue(new ApiError(502, 'apply_failed'))
    const wrapper = await mountPage()

    await card(wrapper, 'oag-pat').find('input').setValue('fake-oag-token')
    await clickCardButton(wrapper, 'oag-pat', '保存')

    expect(wrapper.text()).toContain('已保存，下次进入工作区生效')
  })

  it('reports an unavailable secrets backend on 503', async () => {
    vi.mocked(api.setSecret).mockRejectedValue(new ApiError(503, 'secrets_unavailable'))
    const wrapper = await mountPage()

    await card(wrapper, 'mail-authcode').find('input').setValue('fake-auth-code')
    await clickCardButton(wrapper, 'mail-authcode', '保存')

    expect(wrapper.text()).toContain('凭据功能暂不可用（服务端未配置主密钥）')
    expect(wrapper.text()).not.toContain('正在保存')
  })

  it('reports the per-kind size limit on 413', async () => {
    vi.mocked(api.setSecret).mockRejectedValue(new ApiError(413, 'payload_too_large'))
    const wrapper = await mountPage()

    await card(wrapper, 'gitlab-ssh-key').find('textarea').setValue('-----BEGIN FAKE KEY-----')
    await clickCardButton(wrapper, 'gitlab-ssh-key', '保存')

    expect(wrapper.text()).toContain('上限 32 KiB')
  })

  it('reports an invalid SSH key that lacks the PEM header on 400', async () => {
    vi.mocked(api.setSecret).mockRejectedValue(new ApiError(400, 'invalid_value'))
    const wrapper = await mountPage()

    await card(wrapper, 'gitlab-ssh-key').find('textarea').setValue('not-a-private-key')
    await clickCardButton(wrapper, 'gitlab-ssh-key', '保存')

    expect(wrapper.text()).toContain('SSH 私钥需以 -----BEGIN 开头')
  })

  it('labels each input and action for assistive technology', async () => {
    const wrapper = await mountPage()
    const patCard = card(wrapper, 'gitlab-pat')

    expect(patCard.find('input').attributes('aria-label')).toBe('GitLab 访问令牌 (PAT) 凭据')
    expect(patCard.findAll('button').map((button) => button.attributes('aria-label'))).toEqual([
      '显示凭据',
      '保存GitLab 访问令牌 (PAT)',
      '清除GitLab 访问令牌 (PAT)',
    ])
    // The reveal control is a native button, so keyboard users can reach it.
    expect(patCard.find('button[aria-label="显示凭据"]').element.tagName).toBe('BUTTON')
    expect(card(wrapper, 'deploy-env').find('textarea').attributes('aria-label')).toBe(
      '部署环境配置 凭据',
    )
  })

  it('confirms, deletes and refreshes status when clearing a configured secret', async () => {
    const wrapper = await mountPage()

    await clickCardButton(wrapper, 'gitlab-pat', '清除')

    const confirm = vi.mocked(ElMessageBox.confirm)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(String(confirm.mock.calls[0]?.[0])).toContain('GitLab 访问令牌 (PAT)')
    // Destructive action: danger button, and Enter must not confirm by default.
    expect(confirm.mock.calls[0]?.[2]).toMatchObject({
      autofocus: false,
      confirmButtonType: 'danger',
    })
    expect(api.deleteSecret).toHaveBeenCalledWith('gitlab-pat')
    expect(api.listSecrets).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('已清除')
  })

  it('does not delete when the user cancels the confirmation', async () => {
    vi.mocked(ElMessageBox.confirm).mockRejectedValue('cancel')
    const wrapper = await mountPage()

    await card(wrapper, 'oag-pat').find('input').setValue('fake-oag-token')
    await clickCardButton(wrapper, 'gitlab-pat', '清除')

    expect(api.deleteSecret).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toContain('已清除')
    // Cancelling releases the page-wide lock instead of freezing every card.
    expect(saveButton(wrapper, 'oag-pat').attributes('disabled')).toBeUndefined()
    expect(wrapper.text()).not.toContain('正在清除')
  })

  it('reports a failed clear on 502', async () => {
    vi.mocked(api.deleteSecret).mockRejectedValue(new ApiError(502, 'apply_failed'))
    const wrapper = await mountPage()

    await clickCardButton(wrapper, 'gitlab-pat', '清除')

    expect(wrapper.text()).toContain('清除未生效，请稍后重试')
    // A failed clear must also release the lock.
    expect(wrapper.text()).not.toContain('正在清除')
  })

  it('reports an unavailable secrets backend on clear 503', async () => {
    vi.mocked(api.deleteSecret).mockRejectedValue(new ApiError(503, 'secrets_unavailable'))
    const wrapper = await mountPage()

    await clickCardButton(wrapper, 'gitlab-pat', '清除')

    expect(wrapper.text()).toContain('凭据功能暂不可用（服务端未配置主密钥）')
  })

  it('offers a retry when secret metadata fails to load', async () => {
    vi.mocked(api.listSecrets).mockRejectedValueOnce(new ApiError(500, 'http_500'))
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('加载凭据状态失败，请稍后重试')
    const retry = wrapper.findAll('button').find((button) => button.text().includes('重试'))
    expect(retry).toBeDefined()

    await retry?.trigger('click')
    await flushPromises()

    expect(api.listSecrets).toHaveBeenCalledTimes(2)
    expect(card(wrapper, 'gitlab-pat').text()).toContain('已配置')
    // The failure notice goes away once the retry succeeded.
    expect(wrapper.text()).not.toContain('加载凭据状态失败')
  })

  it('shows a loading status instead of claiming secrets are unconfigured', async () => {
    let resolveList!: (value: { secrets: SecretMeta[] }) => void
    vi.mocked(api.listSecrets).mockReturnValueOnce(
      new Promise<{ secrets: SecretMeta[] }>((resolve) => {
        resolveList = resolve
      }),
    )
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('正在读取凭据状态…')
    expect(wrapper.text()).not.toContain('未配置')
    // Clearing needs a known state, so it stays unavailable while loading.
    expect(clearButton(wrapper, 'gitlab-pat').attributes('disabled')).toBeDefined()
    expect(clearButton(wrapper, 'deploy-env').attributes('disabled')).toBeDefined()

    resolveList({ secrets: metas() })
    await flushPromises()

    expect(card(wrapper, 'gitlab-pat').text()).toContain('已配置')
    expect(card(wrapper, 'oag-pat').text()).toContain('未配置')
  })

  it('reports an unknown secret status when the first load fails', async () => {
    vi.mocked(api.listSecrets).mockRejectedValueOnce(new ApiError(500, 'http_500'))
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('状态未知，请点击上方重试')
    expect(wrapper.text()).not.toContain('未配置')
    expect(clearButton(wrapper, 'gitlab-pat').attributes('disabled')).toBeDefined()

    const retry = wrapper.findAll('button').find((button) => button.text().includes('重试'))
    await retry?.trigger('click')
    await flushPromises()

    expect(card(wrapper, 'gitlab-pat').text()).toContain('已配置')
    expect(wrapper.text()).not.toContain('状态未知')
  })

  it('keeps the last known statuses when a later refresh fails', async () => {
    const wrapper = await mountPage()
    expect(card(wrapper, 'gitlab-pat').text()).toContain('已配置')

    vi.mocked(api.listSecrets).mockRejectedValueOnce(new ApiError(500, 'http_500'))
    await card(wrapper, 'oag-pat').find('input').setValue('fake-oag-token')
    await clickCardButton(wrapper, 'oag-pat', '保存')
    await flushPromises()

    expect(wrapper.text()).toContain('加载凭据状态失败')
    expect(card(wrapper, 'gitlab-pat').text()).toContain('已配置')
    expect(wrapper.text()).not.toContain('状态未知')
  })

  it('ignores a stale metadata response that resolves after a newer one', async () => {
    let resolveFirst!: (value: { secrets: SecretMeta[] }) => void
    vi.mocked(api.listSecrets)
      .mockReturnValueOnce(
        new Promise<{ secrets: SecretMeta[] }>((resolve) => {
          resolveFirst = resolve
        }),
      )
      .mockResolvedValueOnce({ secrets: metas() })
    const wrapper = await mountPage()

    await card(wrapper, 'gitlab-pat').find('input').setValue('fake-pat-value-not-real')
    await clickCardButton(wrapper, 'gitlab-pat', '保存')
    expect(card(wrapper, 'gitlab-pat').text()).toContain('已配置')

    // The initial (slow) GET lands last with a pre-save snapshot; it must not
    // flip the card back to 未配置.
    resolveFirst({
      secrets: metas().map((meta) => ({ ...meta, configured: false, updatedAt: null })),
    })
    await flushPromises()

    expect(card(wrapper, 'gitlab-pat').text()).toContain('已配置')
    expect(card(wrapper, 'gitlab-pat').text()).not.toContain('未配置')
  })

  it('marks a card whose input holds an unsaved draft', async () => {
    const wrapper = await mountPage()
    const oagCard = card(wrapper, 'oag-pat')
    expect(oagCard.find('.secret-card__dirty').exists()).toBe(false)

    await oagCard.find('input').setValue('draft-token-value')
    expect(card(wrapper, 'oag-pat').find('.secret-card__dirty').text()).toBe('未保存')

    // Whitespace alone is not a draft, matching the save-button rule.
    await card(wrapper, 'oag-pat').find('input').setValue('   ')
    expect(card(wrapper, 'oag-pat').find('.secret-card__dirty').exists()).toBe(false)
  })

  it('opens the workspace entry in a new tab', async () => {
    const wrapper = await mountPage()
    const link = wrapper.find('a.page-action')

    expect(link.attributes('href')).toBe('/t/alice/')
    expect(link.attributes('target')).toBe('_blank')
    expect(link.attributes('rel')).toBe('noopener noreferrer')
  })

  it('does not call the API for an empty value', async () => {
    const wrapper = await mountPage()

    await clickCardButton(wrapper, 'gitlab-pat', '保存')

    expect(api.setSecret).not.toHaveBeenCalled()
    // The save button is disabled while the input is blank, so this click can
    // never reach the API.
    expect(saveButton(wrapper, 'gitlab-pat').attributes('disabled')).toBeDefined()
  })

  it('disables save until a non-blank value is typed', async () => {
    const wrapper = await mountPage()

    expect(saveButton(wrapper, 'gitlab-pat').attributes('disabled')).toBeDefined()

    await card(wrapper, 'gitlab-pat').find('input').setValue('   ')
    expect(saveButton(wrapper, 'gitlab-pat').attributes('disabled')).toBeDefined()

    await card(wrapper, 'gitlab-pat').find('input').setValue('fake-pat-value-not-real')
    expect(saveButton(wrapper, 'gitlab-pat').attributes('disabled')).toBeUndefined()
  })

  it('renders guide URLs as safe new-tab links', async () => {
    const wrapper = await mountPage()
    // Fifth card in the documented order: the Tencent Meeting guide.
    const meetingCard = wrapper.findAll('[data-secret-card]')[4]!
    const link = meetingCard
      .findAll('a')
      .find((anchor) => anchor.attributes('href') === 'https://meeting.tencent.com/ai-skill')

    expect(link).toBeDefined()
    expect(link?.attributes('target')).toBe('_blank')
    expect(link?.attributes('rel')).toBe('noopener noreferrer')
    // The prose around the URL stays plain text.
    expect(meetingCard.text()).toContain('并登录腾讯会议企业账号')
  })

  it('explains that Tencent Docs needs no stored key', async () => {
    const wrapper = await mountPage()

    const docs = wrapper.find('[data-secret-docs]')
    expect(docs.exists()).toBe(true)
    expect(docs.text()).toContain('无需填写密钥')
    expect(docs.text()).toContain('OAuth')

    const link = docs.find('a')
    expect(link.attributes('href')).toBe('https://docs.qq.com/scenario/open-claw.html?nlc=1')
    expect(link.attributes('target')).toBe('_blank')
    expect(link.attributes('rel')).toBe('noopener noreferrer')
  })

  it('offers a clickable visibility toggle for single-line credentials only', async () => {
    const wrapper = await mountPage()
    const patCard = card(wrapper, 'gitlab-pat')
    expect(patCard.findComponent(ElInput).props('showPassword')).toBe(true)

    // Element Plus only exposes the reveal control once the input has content.
    await patCard.find('input').setValue('fake-pat-value-not-real')
    expect(patCard.find('.el-input__password').exists()).toBe(true)
    expect(patCard.find('input').attributes('type')).toBe('password')

    await patCard.find('button[aria-label="显示凭据"]').trigger('click')
    expect(patCard.find('input').attributes('type')).toBe('text')
    expect(patCard.find('button[aria-label="隐藏凭据"]').exists()).toBe(true)

    await patCard.find('button[aria-label="隐藏凭据"]').trigger('click')
    expect(patCard.find('input').attributes('type')).toBe('password')

    // Saving empties the field and rebuilds the input, so the reveal state
    // does not leak into the next value.
    await clickCardButton(wrapper, 'gitlab-pat', '保存')
    const refreshed = card(wrapper, 'gitlab-pat')
    expect(refreshed.find('input').attributes('type')).toBe('password')
    expect(refreshed.find('button[aria-label="显示凭据"]').exists()).toBe(true)

    // Multi-line secrets stay fully visible textareas without show-password.
    for (const kind of ['gitlab-ssh-key', 'deploy-env']) {
      const multiline = card(wrapper, kind)
      expect(multiline.find('textarea').exists()).toBe(true)
      expect(multiline.findComponent(ElInput).props('showPassword')).toBe(false)
      expect(multiline.find('.el-input__password').exists()).toBe(false)
    }
  })

  it('blocks in-app navigation with unsaved input and leaves on confirm', async () => {
    const { wrapper, router } = await mountPageWithRouter()
    const confirm = vi.mocked(ElMessageBox.confirm)

    await card(wrapper, 'gitlab-pat').find('input').setValue('fake-pat-value-not-real')

    confirm.mockRejectedValueOnce('cancel')
    await router.push('/users')
    await flushPromises()

    expect(confirm).toHaveBeenCalledTimes(1)
    const [message, title] = confirm.mock.calls[0]!
    expect(String(message)).toContain('有未保存的凭据内容，离开将丢失')
    expect(String(message)).not.toContain('fake-pat-value-not-real')
    expect(String(title)).not.toContain('fake-pat-value-not-real')
    expect(router.currentRoute.value.path).toBe('/secrets')
    // Cancelling keeps the draft intact.
    expect((card(wrapper, 'gitlab-pat').find('input').element as HTMLInputElement).value).toBe(
      'fake-pat-value-not-real',
    )

    confirm.mockResolvedValueOnce('confirm' as never)
    await router.push('/users')
    await flushPromises()

    expect(confirm).toHaveBeenCalledTimes(2)
    expect(router.currentRoute.value.path).toBe('/users')
  })

  it('does not prompt when nothing was typed', async () => {
    const { router } = await mountPageWithRouter()

    await router.push('/users')
    await flushPromises()

    expect(ElMessageBox.confirm).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/users')
  })

  it('lets navigation through once the session is gone (logout or 401)', async () => {
    const { wrapper, router } = await mountPageWithRouter()

    await card(wrapper, 'gitlab-pat').find('input').setValue('fake-pat-value-not-real')
    clearSession()
    await router.push('/users')
    await flushPromises()

    expect(ElMessageBox.confirm).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/users')
  })

  it('clears the unsaved flag after a successful save', async () => {
    const { wrapper, router } = await mountPageWithRouter()

    await card(wrapper, 'oag-pat').find('input').setValue('fake-oag-token')
    await clickCardButton(wrapper, 'oag-pat', '保存')
    await flushPromises()

    vi.mocked(ElMessageBox.confirm).mockClear()
    await router.push('/users')
    await flushPromises()

    expect(ElMessageBox.confirm).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/users')
  })

  it('keeps edits typed while a save is in flight', async () => {
    let resolveSave!: () => void
    vi.mocked(api.setSecret).mockReturnValue(
      new Promise<void>((resolve) => {
        resolveSave = resolve
      }),
    )
    const { wrapper, router } = await mountPageWithRouter()

    await card(wrapper, 'oag-pat').find('input').setValue('fake-oag-token-a')
    await clickCardButton(wrapper, 'oag-pat', '保存')

    // The user corrects the draft while the PUT is still pending.
    await card(wrapper, 'oag-pat').find('input').setValue('fake-oag-token-b')
    resolveSave()
    await flushPromises()

    expect(api.setSecret).toHaveBeenCalledWith('oag-pat', 'fake-oag-token-a')
    expect((card(wrapper, 'oag-pat').find('input').element as HTMLInputElement).value).toBe(
      'fake-oag-token-b',
    )

    // The correction is still unsaved, so leaving asks first.
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    await router.push('/users')
    await flushPromises()

    expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1)
    expect(router.currentRoute.value.path).toBe('/secrets')
  })

  it('disables every card while a save is in flight', async () => {
    let resolveSave!: () => void
    vi.mocked(api.setSecret).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveSave = resolve
      }),
    )
    const wrapper = await mountPage()

    await card(wrapper, 'oag-pat').find('input').setValue('fake-oag-token')
    await card(wrapper, 'gitlab-pat').find('input').setValue('fake-pat-value-not-real')
    await clickCardButton(wrapper, 'gitlab-pat', '保存')

    expect(saveButton(wrapper, 'oag-pat').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('正在保存「GitLab 访问令牌 (PAT)」，完成后再操作')

    // A blocked card neither emits a second write nor reaches the API.
    await saveButton(wrapper, 'oag-pat').trigger('click')
    await flushPromises()
    expect(api.setSecret).toHaveBeenCalledTimes(1)
    expect(api.setSecret).toHaveBeenCalledWith('gitlab-pat', 'fake-pat-value-not-real')

    resolveSave()
    await flushPromises()

    expect(saveButton(wrapper, 'oag-pat').attributes('disabled')).toBeUndefined()
    expect(wrapper.text()).not.toContain('正在保存')
  })

  it('disables other cards while a clear is in flight', async () => {
    let resolveDelete!: () => void
    vi.mocked(api.deleteSecret).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveDelete = resolve
      }),
    )
    const wrapper = await mountPage()

    await card(wrapper, 'oag-pat').find('input').setValue('fake-oag-token')
    await clickCardButton(wrapper, 'gitlab-pat', '清除')

    expect(saveButton(wrapper, 'oag-pat').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('正在清除「GitLab 访问令牌 (PAT)」，完成后再操作')

    resolveDelete()
    await flushPromises()

    expect(saveButton(wrapper, 'oag-pat').attributes('disabled')).toBeUndefined()
    expect(wrapper.text()).not.toContain('正在清除')
  })

  it('tracks the beforeunload listener with the dirty state', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    try {
      const wrapper = await mountPage()
      const input = card(wrapper, 'gitlab-pat').find('input')
      const adds = (): number =>
        addSpy.mock.calls.filter(([type]) => type === 'beforeunload').length
      const removes = (): number =>
        removeSpy.mock.calls.filter(([type]) => type === 'beforeunload').length

      expect(adds()).toBe(0)

      await input.setValue('fake-pat-value-not-real')
      await flushPromises()
      expect(adds()).toBe(1)

      // Whitespace-only content is not dirty, so the listener is removed.
      const removesBeforeWhitespace = removes()
      await input.setValue('   ')
      await flushPromises()
      expect(removes()).toBe(removesBeforeWhitespace + 1)

      await input.setValue('fake-pat-value-not-real')
      await flushPromises()
      expect(adds()).toBe(2)

      const removesBeforeClear = removes()
      await input.setValue('')
      await flushPromises()
      expect(removes()).toBe(removesBeforeClear + 1)
    } finally {
      addSpy.mockRestore()
      removeSpy.mockRestore()
    }
  })

  it('prevents the beforeunload default only while content is unsaved', async () => {
    const wrapper = await mountPage()
    const input = card(wrapper, 'deploy-env').find('textarea')

    await input.setValue('FAKE_KEY=fake-value')
    const dirtyEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBe(true)

    await input.setValue('')
    const cleanEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanEvent)
    expect(cleanEvent.defaultPrevented).toBe(false)
  })
})
