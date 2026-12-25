// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type DOMWrapper, type VueWrapper } from '@vue/test-utils'
import { defineComponent } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import ElementPlus from 'element-plus'
import type {
  IntegrationConfigField,
  IntegrationKey,
  ProbeResult,
  ProjectDetail,
  ProjectIntegrationView,
} from '@hundred-artisans/shared'
import IntegrationsTab from '../src/pages/projects/IntegrationsTab.vue'
import { api, ApiError } from '../src/api'
import { formatDateTime } from '../src/pages/projects/project-ui'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listProjectIntegrations: vi.fn(),
      putProjectIntegration: vi.fn(),
      probeProjectIntegration: vi.fn(),
    },
  }
})

/** jsdom has no ResizeObserver; Element Plus dialogs observe their container. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const originalResizeObserver = globalThis.ResizeObserver

const PROJECT_ID = 7
const UPDATED_AT = '2026-12-01T08:30:00.000Z'
const CHECKED_AT = '2026-12-02T09:00:00.000Z'

const Blank = defineComponent({ render: () => null })

let mounted: VueWrapper | null = null

afterEach(() => {
  mounted?.unmount()
  mounted = null
  // Do not leak the stub into other test files sharing this worker.
  if (originalResizeObserver === undefined) {
    Reflect.deleteProperty(globalThis, 'ResizeObserver')
  } else {
    globalThis.ResizeObserver = originalResizeObserver
  }
})

function makeProject(overrides: Partial<ProjectDetail> = {}): ProjectDetail {
  return {
    id: PROJECT_ID,
    name: '统一门户',
    description: '测试项目',
    isSystem: false,
    accessRole: 'owner',
    memberCount: 5,
    ownerCount: 1,
    integrationEnabledCount: 4,
    integrationTotal: 7,
    updatedAt: '2026-12-01T08:00:00.000Z',
    createdAt: '2026-11-01T08:00:00.000Z',
    createdBy: 1,
    canManageMembers: true,
    canManageIntegrations: true,
    canDelete: true,
    orgUnitId: null,
    orgUnitName: null,
    ...overrides,
  }
}

function memberProject(): ProjectDetail {
  return makeProject({
    accessRole: 'member',
    canManageMembers: false,
    canManageIntegrations: false,
    canDelete: false,
  })
}

function field(overrides: Partial<IntegrationConfigField> & { key: string; label: string }): IntegrationConfigField {
  return {
    required: true,
    placeholder: '',
    help: '',
    maxLength: 100,
    ...overrides,
  }
}

function makeView(
  key: IntegrationKey,
  name: string,
  overrides: Partial<ProjectIntegrationView> = {},
): ProjectIntegrationView {
  return {
    key,
    name,
    category: 'dev',
    description: `${name} 说明`,
    enabled: true,
    config: {},
    missingConfig: [],
    configFields: [],
    credential: { mode: 'none', state: 'not_applicable', kinds: [] },
    teamCredential: null,
    probe: { state: 'not_checked', statusCode: null, latencyMs: null, checkedAt: null },
    deepLink: null,
    helpText: '',
    relatedCapabilities: [],
    updatedAt: null,
    updatedBy: null,
    ...overrides,
  }
}

/** Seven views in the gateway order, each covering a different state combo. */
function makeIntegrations(
  overrides: Partial<Record<IntegrationKey, Partial<ProjectIntegrationView>>> = {},
): ProjectIntegrationView[] {
  const views: ProjectIntegrationView[] = [
    makeView('gitlab', 'GitLab', {
      description: '代码托管、合并请求与代码扫描',
      config: { groupPath: 'enterprise/hundred-artisans' },
      configFields: [
        field({
          key: 'groupPath',
          label: '项目组路径',
          placeholder: 'enterprise/hundred-artisans',
          help: 'GitLab 群组或项目路径，例如 enterprise/xxx。',
          maxLength: 200,
        }),
      ],
      credential: {
        mode: 'any',
        state: 'configured',
        kinds: [
          { kind: 'gitlab-pat', label: '个人访问令牌', configured: true, updatedAt: UPDATED_AT },
          { kind: 'gitlab-ssh-key', label: 'SSH 私钥', configured: false, updatedAt: null },
        ],
      },
      teamCredential: { configuredMembers: 2, activeMembers: 5 },
      probe: { state: 'ok', statusCode: 200, latencyMs: 42, checkedAt: CHECKED_AT },
      deepLink: 'https://gitlab.example.com/enterprise/hundred-artisans',
      relatedCapabilities: ['enterprise-gitlab', 'enterprise-code-scan'],
      updatedAt: UPDATED_AT,
      updatedBy: 1,
    }),
    makeView('oag', 'OAG', {
      description: '上线工单与版本流转',
      missingConfig: ['projectKey'],
      configFields: [field({ key: 'projectKey', label: 'Jira 项目 Key', maxLength: 10 })],
      credential: {
        mode: 'any',
        state: 'missing',
        kinds: [{ kind: 'oag-pat', label: 'OAG 个人访问令牌', configured: false, updatedAt: null }],
      },
      teamCredential: { configuredMembers: 1, activeMembers: 5 },
      deepLink: 'https://oag.example.com/browse/ENTERPRISE',
      relatedCapabilities: ['enterprise-oag', 'enterprise-ticket'],
    }),
    makeView('jenkins', 'Jenkins', {
      enabled: false,
      configFields: [field({ key: 'jobPrefix', label: '作业前缀' })],
      credential: { mode: 'none', state: 'not_applicable', kinds: [] },
      teamCredential: null,
      probe: { state: 'http_error', statusCode: 503, latencyMs: 120, checkedAt: CHECKED_AT },
      relatedCapabilities: ['enterprise-ops'],
    }),
    makeView('mail', '企业邮箱', {
      category: 'office',
      config: { domain: 'mail.example.com' },
      configFields: [field({ key: 'domain', label: '邮箱域名', maxLength: 100 })],
      credential: {
        mode: 'any',
        state: 'missing',
        kinds: [{ kind: 'mail-authcode', label: '邮箱授权码', configured: false, updatedAt: null }],
      },
      teamCredential: { configuredMembers: 3, activeMembers: 5 },
      probe: { state: 'unreachable', statusCode: null, latencyMs: null, checkedAt: CHECKED_AT },
      relatedCapabilities: ['enterprise-launch-merge'],
    }),
    makeView('tencent-meeting', '腾讯会议', {
      category: 'office',
      credential: {
        mode: 'any',
        state: 'configured',
        kinds: [
          {
            kind: 'tencent-meeting-token',
            label: '腾讯会议 Token',
            configured: true,
            updatedAt: UPDATED_AT,
          },
        ],
      },
      teamCredential: { configuredMembers: 4, activeMembers: 5 },
      deepLink: 'https://meeting.tencent.com/',
      relatedCapabilities: ['tencent-meeting-mcp'],
    }),
    makeView('tencent-docs', '腾讯文档', {
      category: 'office',
      credential: { mode: 'tenant_oauth', state: 'tenant_oauth', kinds: [] },
      teamCredential: null,
      probe: { state: 'timeout', statusCode: null, latencyMs: null, checkedAt: CHECKED_AT },
      deepLink: 'https://docs.qq.com/',
      relatedCapabilities: ['tencent-docs'],
    }),
    makeView('enterprise-ops', 'enterprise-ops', {
      category: 'ops',
      credential: {
        mode: 'any',
        state: 'missing',
        kinds: [
          { kind: 'deploy-env', label: '部署环境变量文件', configured: false, updatedAt: null },
        ],
      },
      teamCredential: { configuredMembers: 0, activeMembers: 5 },
      relatedCapabilities: ['enterprise-ops'],
    }),
  ]
  return views.map((view) => {
    const patch = overrides[view.key]
    return patch === undefined ? view : { ...view, ...patch }
  })
}

/** What the gateway sends a plain project member: no team aggregate at all. */
function memberIntegrations(): ProjectIntegrationView[] {
  return makeIntegrations().map((view) => ({ ...view, teamCredential: null }))
}

async function mountTab(
  project: ProjectDetail,
  options: { flush?: boolean } = {},
): Promise<VueWrapper> {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = ResizeObserverStub
  }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/projects/:projectId', component: Blank },
      { path: '/secrets', component: Blank },
    ],
  })
  await router.push(`/projects/${project.id}`)
  await router.isReady()
  mounted = mount(IntegrationsTab, {
    props: { project },
    global: { plugins: [ElementPlus, router] },
  })
  if (options.flush !== false) await flushPromises()
  return mounted
}

function card(wrapper: VueWrapper, key: IntegrationKey) {
  const found = wrapper.find(`[data-integration-card="${key}"]`)
  if (!found.exists()) throw new Error(`integration card ${key} not found`)
  return found
}

function buttonWithText(container: VueWrapper | DOMWrapper<Element>, text: string) {
  const found = container.findAll('button').find((button) => button.text().includes(text))
  if (found === undefined) throw new Error(`button containing "${text}" not found`)
  return found
}

function dialogByTitle(wrapper: VueWrapper, title: string) {
  const dialog = wrapper.findAll('.el-dialog').find((entry) => entry.text().includes(title))
  if (dialog === undefined) throw new Error(`dialog "${title}" not found`)
  return dialog
}

function deepLinkOf(cardWrapper: ReturnType<typeof card>) {
  return cardWrapper.findAll('a').find((anchor) => anchor.text().includes('打开系统'))
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(api.listProjectIntegrations).mockResolvedValue({ integrations: makeIntegrations() })
  vi.mocked(api.putProjectIntegration).mockResolvedValue({
    integration: makeIntegrations()[0]!,
  })
  vi.mocked(api.probeProjectIntegration).mockResolvedValue({
    probe: { state: 'ok', statusCode: 200, latencyMs: 5, checkedAt: CHECKED_AT },
  })
})

describe('IntegrationsTab', () => {
  it('renders seven cards in API order with the four status layers kept apart', async () => {
    const wrapper = await mountTab(makeProject())

    const cards = wrapper.findAll('[data-integration-card]')
    expect(cards).toHaveLength(7)
    expect(cards.map((entry) => entry.attributes('data-integration-card'))).toEqual([
      'gitlab',
      'oag',
      'jenkins',
      'mail',
      'tencent-meeting',
      'tencent-docs',
      'enterprise-ops',
    ])

    const gitlab = card(wrapper, 'gitlab').text()
    expect(gitlab).toContain('项目配置')
    expect(gitlab).toContain('配置就绪')
    expect(gitlab).toContain('我的凭据')
    expect(gitlab).toContain('我的凭据已配置')
    expect(gitlab).toContain('个人访问令牌')
    expect(gitlab).toContain(`更新于 ${formatDateTime(UPDATED_AT)}`)
    expect(gitlab).toContain('SSH 私钥')
    expect(gitlab).toContain('团队覆盖')
    expect(gitlab).toContain('已配置 2 / 5 名成员')
    expect(gitlab).toContain('端点探测')
    expect(gitlab).toContain('端点可达')
    expect(gitlab).toContain(`检测于 ${formatDateTime(CHECKED_AT)}`)
    expect(gitlab).toContain('关联能力')
    expect(gitlab).toContain('enterprise-gitlab')

    const oag = card(wrapper, 'oag').text()
    expect(oag).toContain('待补项目配置')
    expect(oag).toContain('待补：Jira 项目 Key')
    expect(oag).toContain('我的凭据未配置')
    expect(oag).toContain('端点未检测')

    expect(card(wrapper, 'jenkins').text()).toContain('未启用')
    expect(card(wrapper, 'jenkins').text()).toContain('无需个人凭据')
    expect(card(wrapper, 'jenkins').text()).toContain('HTTP 异常')
    expect(card(wrapper, 'jenkins').find('[data-team-coverage]').exists()).toBe(false)

    expect(card(wrapper, 'tencent-docs').text()).toContain('工作区授权，网关未知')
    expect(card(wrapper, 'tencent-docs').text()).toContain('端点超时')
    expect(card(wrapper, 'mail').text()).toContain('端点不可达')
  })

  it('gives a project member no edit or probe action', async () => {
    vi.mocked(api.listProjectIntegrations).mockResolvedValue({ integrations: memberIntegrations() })
    const wrapper = await mountTab(memberProject())

    expect(wrapper.findAll('[data-integration-card]')).toHaveLength(7)
    expect(wrapper.text()).not.toContain('编辑配置')
    expect(wrapper.text()).not.toContain('检测连通性')
    expect(api.putProjectIntegration).not.toHaveBeenCalled()
    expect(api.probeProjectIntegration).not.toHaveBeenCalled()
  })

  it('saves owner edits through PUT and refreshes the list', async () => {
    vi.mocked(api.listProjectIntegrations)
      .mockResolvedValueOnce({ integrations: makeIntegrations() })
      .mockResolvedValueOnce({ integrations: makeIntegrations() })
    const wrapper = await mountTab(makeProject())

    await buttonWithText(card(wrapper, 'gitlab'), '编辑配置').trigger('click')
    await flushPromises()

    const dialog = dialogByTitle(wrapper, '编辑配置 · GitLab')
    expect(dialog.text()).toContain('项目组路径')
    expect(dialog.text()).toContain('GitLab 群组或项目路径')
    await dialog.find('input[aria-label="项目组路径"]').setValue('enterprise/new-group')
    await buttonWithText(dialog, '保存').trigger('click')
    await flushPromises()

    expect(api.putProjectIntegration).toHaveBeenCalledWith(PROJECT_ID, 'gitlab', {
      enabled: true,
      config: { groupPath: 'enterprise/new-group' },
    })
    expect(api.listProjectIntegrations).toHaveBeenCalledTimes(2)
    expect(wrapper.emitted('changed')).toHaveLength(1)
    expect(card(wrapper, 'gitlab').text()).toContain('配置就绪')
  })

  it('shows explicit config_incomplete and invalid_config errors and keeps the dialog open', async () => {
    vi.mocked(api.putProjectIntegration)
      .mockRejectedValueOnce(new ApiError(400, 'config_incomplete'))
      .mockRejectedValueOnce(new ApiError(400, 'invalid_config'))
    const wrapper = await mountTab(makeProject())

    await buttonWithText(card(wrapper, 'gitlab'), '编辑配置').trigger('click')
    await flushPromises()
    const dialog = dialogByTitle(wrapper, '编辑配置 · GitLab')

    await buttonWithText(dialog, '保存').trigger('click')
    await flushPromises()
    expect(dialogByTitle(wrapper, '编辑配置 · GitLab').text()).toContain('启用前请补齐所有必填配置')

    await buttonWithText(dialogByTitle(wrapper, '编辑配置 · GitLab'), '保存').trigger('click')
    await flushPromises()
    expect(dialogByTitle(wrapper, '编辑配置 · GitLab').text()).toContain('配置格式不正确')
    expect(api.putProjectIntegration).toHaveBeenCalledTimes(2)
    expect(wrapper.emitted('changed')).toBeUndefined()
  })

  it('only probes after an explicit click and shows the request loading state', async () => {
    let resolveProbe!: (value: { probe: ProbeResult }) => void
    vi.mocked(api.probeProjectIntegration).mockReturnValueOnce(
      new Promise<{ probe: ProbeResult }>((resolve) => {
        resolveProbe = resolve
      }),
    )
    const wrapper = await mountTab(makeProject())

    expect(api.probeProjectIntegration).not.toHaveBeenCalled()
    const probeButton = buttonWithText(card(wrapper, 'gitlab'), '检测连通性')
    await probeButton.trigger('click')

    expect(api.probeProjectIntegration).toHaveBeenCalledTimes(1)
    expect(api.probeProjectIntegration).toHaveBeenCalledWith(PROJECT_ID, 'gitlab')
    expect(probeButton.classes()).toContain('is-loading')

    resolveProbe({
      probe: {
        state: 'timeout',
        statusCode: null,
        latencyMs: null,
        checkedAt: '2026-12-03T10:00:00.000Z',
      },
    })
    await flushPromises()

    const gitlab = card(wrapper, 'gitlab').text()
    expect(gitlab).toContain('端点超时')
    expect(gitlab).toContain(`检测于 ${formatDateTime('2026-12-03T10:00:00.000Z')}`)
    expect(buttonWithText(card(wrapper, 'gitlab'), '检测连通性').classes()).not.toContain(
      'is-loading',
    )
  })

  it('renders the deep link only when the view has one and opens it safely', async () => {
    vi.mocked(api.listProjectIntegrations).mockResolvedValue({
      integrations: makeIntegrations({
        gitlab: { deepLink: null },
        oag: { deepLink: '' },
      }),
    })
    const wrapper = await mountTab(makeProject())

    expect(deepLinkOf(card(wrapper, 'gitlab'))).toBeUndefined()
    expect(deepLinkOf(card(wrapper, 'oag'))).toBeUndefined()

    const link = deepLinkOf(card(wrapper, 'tencent-meeting'))
    expect(link).toBeDefined()
    expect(link?.attributes('href')).toBe('https://meeting.tencent.com/')
    expect(link?.attributes('target')).toBe('_blank')
    expect(link?.attributes('rel')).toBe('noopener noreferrer')
  })

  it('hides team coverage when the API sends null for a member', async () => {
    vi.mocked(api.listProjectIntegrations).mockResolvedValue({ integrations: memberIntegrations() })
    const wrapper = await mountTab(memberProject())

    expect(wrapper.text()).not.toContain('名成员')
    for (const entry of wrapper.findAll('[data-integration-card]')) {
      expect(entry.find('[data-team-coverage]').exists()).toBe(false)
    }
  })

  it('offers a retry when the integration list fails to load', async () => {
    vi.mocked(api.listProjectIntegrations).mockRejectedValueOnce(new ApiError(500, 'http_500'))
    const wrapper = await mountTab(makeProject())

    expect(wrapper.text()).toContain('企业系统集成加载失败')
    await buttonWithText(wrapper, '重试').trigger('click')
    await flushPromises()

    expect(api.listProjectIntegrations).toHaveBeenCalledTimes(2)
    expect(wrapper.findAll('[data-integration-card]')).toHaveLength(7)
    expect(wrapper.text()).not.toContain('企业系统集成加载失败')
  })

  it('shows a loading state instead of an empty list while the request is pending', async () => {
    let resolveList!: (value: { integrations: ProjectIntegrationView[] }) => void
    vi.mocked(api.listProjectIntegrations).mockReturnValueOnce(
      new Promise<{ integrations: ProjectIntegrationView[] }>((resolve) => {
        resolveList = resolve
      }),
    )
    const wrapper = await mountTab(makeProject(), { flush: false })

    expect(wrapper.text()).toContain('正在加载企业系统配置')
    expect(wrapper.findAll('[data-integration-card]')).toHaveLength(0)

    resolveList({ integrations: makeIntegrations() })
    await flushPromises()

    expect(wrapper.findAll('[data-integration-card]')).toHaveLength(7)
  })
})
