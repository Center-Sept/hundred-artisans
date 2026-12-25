// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent } from 'vue'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import ElementPlus from 'element-plus'
import type { MeHome, StarterSample } from '@hundred-artisans/shared'
import HomePage from '../src/pages/HomePage.vue'
import { api, ApiError, type SecretMeta } from '../src/api'
import { copyText } from '../src/clipboard'
import {
  categoryLabel,
  mcpServerLabel,
  secretTitle,
  skillLabel,
  workspaceStateText,
} from '../src/pages/home-catalog'
import { clearSession, setCurrentUser } from '../src/session'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      meHome: vi.fn(),
      listSecrets: vi.fn(),
    },
  }
})

vi.mock('../src/clipboard', () => ({
  copyText: vi.fn(),
}))

const Blank = defineComponent({ render: () => null })

const CODE_SCAN_PROMPT = '按工单号做一次上线前增量扫描，只输出扫描报告，不修改代码。'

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

function sample(overrides: Partial<StarterSample> = {}): StarterSample {
  return {
    id: 'code-scan',
    title: '按工单做上线前增量扫描',
    prompt: CODE_SCAN_PROMPT,
    category: 'test',
    needsSecrets: ['gitlab-pat'],
    ...overrides,
  }
}

function makeHome(overrides: Partial<MeHome> = {}): MeHome {
  return {
    role: { id: 7, name: '后端开发' },
    capabilities: {
      skills: ['enterprise-code-scan', 'enterprise-deploy'],
      mcpServers: ['enterprise-gitlab'],
      shell: true,
      webAccess: false,
    },
    workspace: { state: 'running', lastActiveAt: '2026-12-10T01:00:00.000Z' },
    samples: [
      sample(),
      sample({
        id: 'what-can-do',
        title: '先让助手介绍能做什么',
        prompt: '请先介绍一下你现在能帮我做什么，以及开始前需要准备什么。',
        category: 'inspect',
        needsSecrets: [],
      }),
    ],
    ...overrides,
  }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let wrapper: VueWrapper | null = null

async function mountPage(): Promise<VueWrapper> {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/home', component: HomePage },
      { path: '/secrets', component: Blank },
      { path: '/my-context', component: Blank },
      { path: '/projects', component: Blank },
      { path: '/org', component: Blank },
      { path: '/kb', component: Blank },
      { path: '/security', component: Blank },
      { path: '/:pathMatch(.*)*', component: Blank },
    ],
  })
  await router.push('/home')
  await router.isReady()
  wrapper = mount(HomePage, { global: { plugins: [ElementPlus, router] } })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  vi.clearAllMocks()
  clearSession()
  setCurrentUser({
    id: 2,
    username: 'alice',
    displayName: 'Alice',
    roleId: 7,
    status: 'active',
    mustChangePassword: false,
  })
  vi.mocked(api.meHome).mockResolvedValue(makeHome())
  vi.mocked(api.listSecrets).mockResolvedValue({ secrets: metas() })
  vi.mocked(copyText).mockResolvedValue(true)
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  clearSession()
})

describe('home-catalog', () => {
  it('maps known capability names and falls back to the raw name', () => {
    expect(skillLabel('enterprise-lifecycle')).toBe('需求/方案文档')
    expect(skillLabel('enterprise-code-scan')).toBe('上线前扫描')
    expect(skillLabel('enterprise-deploy')).toBe('部署/日志')
    expect(skillLabel('enterprise-ticket')).toBe('OAG 工单')
    expect(skillLabel('enterprise-launch-merge')).toBe('上线合并邮件')
    expect(skillLabel('tencent-docs')).toBe('腾讯文档')
    expect(skillLabel('tencent-meeting-mcp')).toBe('腾讯会议')
    expect(skillLabel('custom-skill')).toBe('custom-skill')

    expect(mcpServerLabel('enterprise-gitlab')).toBe('GitLab 只读')
    expect(mcpServerLabel('enterprise-oag')).toBe('OAG 工单只读')
    expect(mcpServerLabel('enterprise-ops')).toBe('运维只读')
    expect(mcpServerLabel('custom-mcp')).toBe('custom-mcp')

    expect(categoryLabel('inspect')).toBe('了解现状')
    expect(categoryLabel('test')).toBe('测试')
    expect(categoryLabel('unknown-category')).toBe('unknown-category')
  })

  it('maps workspace states and secret kinds, falling back safely', () => {
    expect(workspaceStateText('running')).toBe('运行中')
    expect(workspaceStateText('starting')).toBe('启动中')
    expect(workspaceStateText('error')).toBe('上次启动未成功可重试')
    expect(workspaceStateText('stopped')).toBe('打开时自动启动')
    expect(workspaceStateText('absent')).toBe('打开时自动启动')
    expect(workspaceStateText(null)).toBe('打开时自动启动')

    expect(secretTitle('gitlab-pat')).toBe('GitLab 访问令牌 (PAT)')
    expect(secretTitle('deploy-env')).toBe('部署环境配置')
    expect(secretTitle('unknown-kind')).toBe('unknown-kind')
  })
})

describe('HomePage', () => {
  it('loads meHome and secrets on mount and renders the welcome overview', async () => {
    const page = await mountPage()

    expect(api.meHome).toHaveBeenCalledTimes(1)
    expect(api.listSecrets).toHaveBeenCalledTimes(1)

    expect(page.text()).toContain('欢迎，Alice')
    expect(page.find('[data-home-role]').text()).toBe('后端开发')
    expect(page.find('[data-workspace-state]').text()).toContain('运行中')
    expect(page.text()).toContain('上线前扫描')
    expect(page.text()).toContain('部署/日志')
    expect(page.text()).toContain('GitLab 只读')
    expect(page.text()).toContain('Shell 命令')
    expect(page.text()).toContain('按工单做上线前增量扫描')
    expect(page.text()).toContain(CODE_SCAN_PROMPT)
    expect(page.text()).toMatch(/已配置\s+1\/6/)
  })

  it('shows each workspace state branch including the generic null prompt', async () => {
    vi.mocked(api.meHome).mockResolvedValue(
      makeHome({ workspace: { state: 'error', lastActiveAt: null } }),
    )
    let page = await mountPage()
    expect(page.find('[data-workspace-state]').text()).toContain('上次启动未成功可重试')
    wrapper?.unmount()

    vi.mocked(api.meHome).mockResolvedValue(
      makeHome({ workspace: { state: 'starting', lastActiveAt: null } }),
    )
    page = await mountPage()
    expect(page.find('[data-workspace-state]').text()).toContain('启动中')
    wrapper?.unmount()

    vi.mocked(api.meHome).mockResolvedValue(makeHome({ workspace: null }))
    page = await mountPage()
    expect(page.find('[data-workspace-state]').text()).toContain('打开时自动启动')
  })

  it('tolerates an empty role name', async () => {
    vi.mocked(api.meHome).mockResolvedValue(makeHome({ role: { id: 0, name: '' } }))
    const page = await mountPage()

    expect(page.find('[data-home-role]').text()).toBe('未分配角色')
    expect(page.text()).toContain('欢迎，Alice')
  })

  it('renders the workspace CTA and common entry links', async () => {
    const page = await mountPage()

    const cta = page.find('a.home__cta')
    expect(cta.exists()).toBe(true)
    expect(cta.text()).toContain('进入我的工作区')
    expect(cta.attributes('href')).toBe('/t/alice/')
    expect(cta.attributes('target')).toBe('_blank')
    expect(cta.attributes('rel')).toBe('noopener noreferrer')
    expect(page.text()).toContain('10–30 秒')

    const entries = page.find('[data-home-entries]')
    expect(entries.exists()).toBe(true)
    const links = entries.findAll('a')
    expect(links.map((link) => link.text())).toEqual([
      '我的密钥',
      '我的上下文',
      '项目',
      '组织',
      '知识库',
      '安全',
    ])
    expect(links.map((link) => link.attributes('href'))).toEqual([
      '/secrets',
      '/my-context',
      '/projects',
      '/org',
      '/kb',
      '/security',
    ])

    // Preparation checklist entries point at the same destinations.
    expect(page.find('.home__checklist a[href="/secrets"]').exists()).toBe(true)
    expect(page.find('.home__checklist a[href="/my-context"]').exists()).toBe(true)
    expect(page.find('.home__checklist a[href="#home-samples"]').exists()).toBe(true)
  })

  it('renders each secret card with metadata only and flags missing sample secrets', async () => {
    const page = await mountPage()

    const cards = page.findAll('[data-credential]')
    expect(cards).toHaveLength(6)
    expect(page.find('[data-credential="gitlab-pat"]').text()).toContain('已配置')
    expect(page.find('[data-credential="oag-pat"]').text()).toContain('未配置')
    expect(page.findAll('input')).toHaveLength(0)
    expect(page.findAll('textarea')).toHaveLength(0)
    // The default fixture has gitlab-pat configured, so the sample is ready.
    expect(page.find('[data-sample="code-scan"]').text()).toContain('已配置')
    expect(page.find('[data-sample="code-scan"] a[href="/secrets"]').exists()).toBe(false)
    wrapper?.unmount()

    vi.mocked(api.listSecrets).mockResolvedValue({
      secrets: metas().map((meta) => ({ ...meta, configured: false, updatedAt: null })),
    })
    const missing = await mountPage()
    const sampleCard = missing.find('[data-sample="code-scan"]')
    expect(sampleCard.text()).toContain('GitLab 访问令牌 (PAT)')
    expect(sampleCard.text()).toContain('未配置')
    expect(sampleCard.find('a[href="/secrets"]').exists()).toBe(true)
    expect(missing.text()).toMatch(/已配置\s+0\/6/)
  })

  it('explains empty capabilities and empty samples', async () => {
    vi.mocked(api.meHome).mockResolvedValue(
      makeHome({
        capabilities: { skills: [], mcpServers: [], shell: false, webAccess: false },
        samples: [],
      }),
    )
    const page = await mountPage()

    expect(page.text()).toContain('未配置 skill')
    expect(page.text()).toContain('未配置 MCP 服务')
    expect(page.text()).toContain('无 Shell 权限')
    expect(page.text()).toContain('无联网访问')
    expect(page.text()).toContain('当前角色还没有配置可用能力')
    expect(page.text()).toContain('当前角色没有匹配到样例任务')
  })

  it('copies a sample prompt and reports success or failure inline', async () => {
    const page = await mountPage()
    const sampleCard = page.find('[data-sample="code-scan"]')
    const copyButton = sampleCard
      .findAll('button')
      .find((button) => button.text().includes('复制提示词'))
    expect(copyButton).toBeDefined()

    vi.mocked(copyText).mockResolvedValue(true)
    await copyButton!.trigger('click')
    await flushPromises()
    expect(copyText).toHaveBeenCalledWith(CODE_SCAN_PROMPT)
    expect(sampleCard.text()).toContain('已复制，打开工作区后粘贴即可')

    vi.mocked(copyText).mockResolvedValue(false)
    const otherCard = page.find('[data-sample="what-can-do"]')
    const otherButton = otherCard
      .findAll('button')
      .find((button) => button.text().includes('复制提示词'))
    await otherButton!.trigger('click')
    await flushPromises()
    expect(otherCard.text()).toContain('复制失败，请手动复制提示词')
  })

  it('degrades credentials on 503 without hiding the rest of the page and retries', async () => {
    vi.mocked(api.listSecrets)
      .mockRejectedValueOnce(new ApiError(503, 'secrets_unavailable'))
      .mockResolvedValueOnce({ secrets: metas() })

    const page = await mountPage()

    expect(page.text()).toContain('凭据功能暂不可用（服务端未配置主密钥）')
    expect(page.text()).toContain('欢迎，Alice')
    expect(page.text()).toContain(CODE_SCAN_PROMPT)
    expect(page.find('[data-home-entries]').exists()).toBe(true)
    expect(page.find('[data-sample="code-scan"]').text()).toContain('状态未知')

    const fallback = page.find('[data-home-credentials] a[href="/secrets"]')
    expect(fallback.exists()).toBe(true)
    expect(fallback.text()).toContain('去我的密钥查看')

    const retry = page.find('[data-home-retry="secrets"]')
    expect(retry.exists()).toBe(true)
    await retry.trigger('click')
    await flushPromises()

    expect(api.listSecrets).toHaveBeenCalledTimes(2)
    expect(page.text()).not.toContain('凭据功能暂不可用')
    expect(page.text()).toMatch(/已配置\s+1\/6/)
  })

  it('degrades credentials on 500 without showing an error page', async () => {
    vi.mocked(api.listSecrets).mockRejectedValue(new ApiError(500, 'internal_error'))
    const page = await mountPage()

    expect(page.text()).toContain('加载凭据状态失败，请稍后重试')
    expect(page.text()).toContain('欢迎，Alice')
    expect(page.text()).toContain(CODE_SCAN_PROMPT)
    expect(page.find('[data-home-entries]').exists()).toBe(true)
    // Without credential metadata, credential cards and sample needs report 状态未知.
    expect(page.find('[data-credential="gitlab-pat"]').text()).toContain('状态未知')
    const sampleCard = page.find('[data-sample="code-scan"]')
    expect(sampleCard.text()).toContain('状态未知')
    expect(sampleCard.find('a[href="/secrets"]').exists()).toBe(false)
  })

  it('shows a retry when meHome fails and reloads on success', async () => {
    vi.mocked(api.meHome)
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(makeHome())

    const page = await mountPage()

    expect(page.text()).toContain('首页信息加载失败，请稍后重试')
    expect(page.find('a[href="/t/alice/"]').exists()).toBe(true)
    expect(page.text()).not.toContain('上线前扫描')

    const retry = page.find('[data-home-retry="me"]')
    expect(retry.exists()).toBe(true)
    await retry.trigger('click')
    await flushPromises()

    expect(api.meHome).toHaveBeenCalledTimes(2)
    expect(page.text()).toContain('上线前扫描')
    expect(page.text()).toContain(CODE_SCAN_PROMPT)
  })

  it('discards a late response that arrives after a newer request', async () => {
    const first = deferred<MeHome>()
    const second = deferred<MeHome>()
    vi.mocked(api.meHome)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)

    const page = await mountPage()
    const refresh = page.findAll('button').find((button) => button.text() === '刷新')
    expect(refresh).toBeDefined()
    await refresh!.trigger('click')

    second.resolve(makeHome({ role: { id: 9, name: '新角色' } }))
    await flushPromises()
    expect(page.text()).toContain('新角色')

    first.resolve(makeHome({ role: { id: 7, name: '旧角色' } }))
    await flushPromises()
    expect(page.text()).toContain('新角色')
    expect(page.text()).not.toContain('旧角色')
  })

  it('ignores a response that resolves after unmount', async () => {
    const pending = deferred<MeHome>()
    vi.mocked(api.meHome).mockReturnValue(pending.promise)

    const page = await mountPage()
    page.unmount()
    wrapper = null
    pending.resolve(makeHome())
    await flushPromises()

    expect(api.meHome).toHaveBeenCalledTimes(1)
  })

  it('uses responsive single-column structure classes', async () => {
    const page = await mountPage()

    expect(page.find('.home-page').exists()).toBe(true)
    expect(page.find('.home__grid').exists()).toBe(true)
    expect(page.find('.home__credentials').exists()).toBe(true)
    expect(page.find('.home__samples').exists()).toBe(true)
    expect(page.find('.home__entries').exists()).toBe(true)
  })
})
