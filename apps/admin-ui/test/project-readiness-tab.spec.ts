// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import type {
  ProjectDetail,
  ProjectReadinessOverview,
  ProjectSupplyCheck,
  RoleReadiness,
} from '@hundred-artisans/shared'
import ReadinessTab from '../src/pages/projects/ReadinessTab.vue'
import { api } from '../src/api'

vi.mock('../src/api')

// Element Plus tables observe their container; jsdom has no ResizeObserver.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

enableAutoUnmount(afterEach)

function makeProject(overrides: Partial<ProjectDetail> = {}): ProjectDetail {
  return {
    id: 42,
    name: '演示项目',
    description: '',
    isSystem: false,
    accessRole: 'member',
    memberCount: 3,
    ownerCount: 1,
    integrationEnabledCount: 0,
    integrationTotal: 7,
    updatedAt: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-11-01T00:00:00.000Z',
    createdBy: 1,
    canManageMembers: false,
    canManageIntegrations: false,
    canDelete: false,
    orgUnitId: null,
    orgUnitName: null,
    ...overrides,
  }
}

function roleFixture(overrides: Partial<RoleReadiness> = {}): RoleReadiness {
  return {
    roleId: 2,
    roleName: '开发',
    memberCount: 2,
    mcpServers: ['enterprise-gitlab', 'enterprise-unknown'],
    unsupportedMcpServers: ['enterprise-unknown'],
    skills: ['enterprise-deploy'],
    tools: ['git'],
    sandboxMode: 'workspace-write',
    approvalPolicy: 'ask',
    shell: true,
    webAccess: null,
    subagents: false,
    supplyCounts: { supplied: 1, stale: 1, not_running: 0, unknown: 0 },
    ...overrides,
  }
}

function overviewFixture(
  overrides: Partial<ProjectReadinessOverview> = {},
): ProjectReadinessOverview {
  return {
    projectId: 42,
    generatedAt: '2026-12-05T03:00:00.000Z',
    memberCount: 3,
    activeMemberCount: 2,
    roles: [
      roleFixture(),
      roleFixture({
        roleId: 3,
        roleName: '运营',
        memberCount: 1,
        mcpServers: [],
        unsupportedMcpServers: [],
        skills: [],
        tools: [],
        sandboxMode: null,
        approvalPolicy: null,
        shell: null,
        webAccess: null,
        subagents: null,
        supplyCounts: { supplied: 0, stale: 0, not_running: 0, unknown: 1 },
      }),
    ],
    totals: {
      mcpServers: ['enterprise-gitlab', 'enterprise-unknown'],
      unsupportedMcpServers: ['enterprise-unknown'],
      skills: ['enterprise-deploy'],
      tools: ['git'],
      supply: { supplied: 1, stale: 1, not_running: 0, unknown: 1 },
    },
    integrationCoverage: [
      { key: 'gitlab', requestedByMembers: 2, state: 'requested' },
      { key: 'oag', requestedByMembers: 0, state: 'not_requested' },
      { key: 'tencent-meeting', requestedByMembers: 1, state: 'requested_unsupported' },
    ],
    tenantsAvailable: true,
    ...overrides,
  }
}

function checkFixture(overrides: Partial<ProjectSupplyCheck> = {}): ProjectSupplyCheck {
  return {
    projectId: 42,
    checkedAt: '2026-12-05T04:00:00.000Z',
    truncated: true,
    members: [
      {
        userId: 7,
        username: 'zhangsan',
        displayName: '张三',
        roleId: 2,
        roleName: '开发',
        status: 'active',
        supply: 'supplied',
      },
      {
        userId: 8,
        username: 'lisi',
        displayName: '李四',
        roleId: 3,
        roleName: '运营',
        status: 'active',
        supply: 'unknown',
        reason: 'inspect_failed',
      },
    ],
    totals: { supplied: 1, stale: 0, not_running: 0, unknown: 1 },
    ...overrides,
  }
}

function mountTab(project: ProjectDetail): VueWrapper {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = ResizeObserverStub
  }
  return mount(ReadinessTab, {
    props: { project },
    global: {
      plugins: [ElementPlus],
    },
  })
}

function buttonWithText(wrapper: VueWrapper, text: string) {
  const button = wrapper.findAll('button').find((candidate) => candidate.text().includes(text))
  if (button === undefined) throw new Error(`button containing "${text}" not found`)
  return button
}

function hasButtonWithText(wrapper: VueWrapper, text: string): boolean {
  return wrapper.findAll('button').some((candidate) => candidate.text().includes(text))
}

beforeEach(() => {
  // reset (not just clear) so a mockResolvedValueOnce left unconsumed by a
  // failing test cannot leak into the next one.
  vi.resetAllMocks()
  vi.mocked(api.getProjectCapabilityReadiness).mockResolvedValue({
    readiness: overviewFixture(),
  })
  vi.mocked(api.checkProjectCapabilitySupply).mockResolvedValue({ check: checkFixture() })
})

describe('ReadinessTab', () => {
  it('loads the overview on mount and renders the summary and integration coverage', async () => {
    const wrapper = mountTab(makeProject())
    await flushPromises()

    expect(api.getProjectCapabilityReadiness).toHaveBeenCalledWith(42)

    const stats = wrapper.findAll('.readiness-summary div').map((item) =>
      item.text().replace(/\s+/g, ''),
    )
    expect(stats).toContain('成员3')
    expect(stats).toContain('启用成员2')
    expect(stats).toContain('已供给1')
    expect(stats).toContain('待更新1')
    expect(stats).toContain('未运行0')
    expect(stats).toContain('未知1')
    expect(stats).toContain('MCP2')
    expect(stats).toContain('技能1')
    expect(stats).toContain('工具1')

    const coverage = wrapper.find('.readiness-coverage').text().replace(/\s+/g, ' ')
    expect(coverage).toContain('GitLab')
    expect(coverage).toContain('已请求')
    expect(coverage).toContain('2 名成员请求')
    expect(coverage).toContain('OAG')
    expect(coverage).toContain('未请求')
    expect(coverage).toContain('腾讯会议')
    expect(coverage).toContain('请求但运行时未支持')
  })

  it('renders the role aggregate table and warns about unsupported MCP servers', async () => {
    const wrapper = mountTab(makeProject())
    await flushPromises()

    const table = wrapper.find('.readiness-roles')
    expect(table.exists()).toBe(true)
    const tableText = table.text()
    expect(tableText).toContain('开发')
    expect(tableText).toContain('运营')
    expect(tableText).toContain('enterprise-gitlab')
    expect(tableText).toContain('enterprise-deploy')
    expect(tableText).toContain('沙箱：工作区可写')
    expect(tableText).toContain('审批：每次询问')
    expect(tableText).toContain('Shell：允许')
    expect(tableText).toContain('子代理：禁止')
    expect(tableText).toContain('已供给 1 · 待更新 1')

    const warning = wrapper.find('.readiness-unsupported')
    expect(warning.exists()).toBe(true)
    expect(warning.text()).toContain('以下 MCP 服务已请求但运行时未支持：enterprise-unknown')
  })

  it('keeps a member read-only: no check button, only the owner hint', async () => {
    const wrapper = mountTab(makeProject({ accessRole: 'member' }))
    await flushPromises()

    expect(hasButtonWithText(wrapper, '检查供给状态')).toBe(false)
    expect(wrapper.text()).toContain('由项目负责人执行供给检查')
    expect(api.checkProjectCapabilitySupply).not.toHaveBeenCalled()
  })

  it('lets an owner run the supply check and shows member rows with the truncation hint', async () => {
    const wrapper = mountTab(
      makeProject({ accessRole: 'owner', canManageIntegrations: true }),
    )
    await flushPromises()

    await buttonWithText(wrapper, '检查供给状态').trigger('click')
    await flushPromises()

    expect(api.checkProjectCapabilitySupply).toHaveBeenCalledWith(42)
    const result = wrapper.find('.readiness-check__result')
    expect(result.exists()).toBe(true)
    const text = result.text()
    expect(text).toContain('张三')
    expect(text).toContain('zhangsan')
    expect(text).toContain('开发')
    expect(text).toContain('李四')
    expect(text).toContain('lisi')
    expect(text).toContain('inspect_failed')
    expect(text).toContain('仅检查前 100 名成员')
    expect(text).toContain('检查时间')
    // The check results render supply-state tags, never a "健康检查" status.
    expect(text).toContain('已供给')
    expect(text).toContain('未知')
  })

  it('reloads the overview after a supply check so the summary matches the checked members', async () => {
    const emptySupply = { supplied: 0, stale: 0, not_running: 0, unknown: 0 }
    const freshSupply = { supplied: 1, stale: 0, not_running: 0, unknown: 0 }
    const totals = overviewFixture().totals
    vi.mocked(api.getProjectCapabilityReadiness)
      .mockResolvedValueOnce({
        readiness: overviewFixture({ totals: { ...totals, supply: emptySupply } }),
      })
      .mockResolvedValueOnce({
        readiness: overviewFixture({ totals: { ...totals, supply: freshSupply } }),
      })

    const wrapper = mountTab(makeProject({ accessRole: 'owner', canManageIntegrations: true }))
    await flushPromises()
    const summary = () =>
      wrapper.findAll('.readiness-summary div').map((item) => item.text().replace(/\s+/g, ''))
    expect(summary()).toContain('已供给—')

    await buttonWithText(wrapper, '检查供给状态').trigger('click')
    await flushPromises()

    expect(api.getProjectCapabilityReadiness).toHaveBeenCalledTimes(2)
    expect(summary()).toContain('已供给1')
  })

  it('shows unchecked supply counts as unknown instead of four zeros', async () => {
    vi.mocked(api.getProjectCapabilityReadiness).mockResolvedValue({
      readiness: overviewFixture({
        totals: {
          ...overviewFixture().totals,
          supply: { supplied: 0, stale: 0, not_running: 0, unknown: 0 },
        },
        roles: [
          roleFixture({
            supplyCounts: { supplied: 0, stale: 0, not_running: 0, unknown: 0 },
          }),
        ],
      }),
    })

    const wrapper = mountTab(makeProject())
    await flushPromises()

    const stats = wrapper.findAll('.readiness-summary div').map((item) =>
      item.text().replace(/\s+/g, ''),
    )
    expect(stats).toContain('已供给—')
    expect(stats).toContain('未运行—')
    expect(wrapper.text()).toContain('供给状态尚未检查')
    expect(wrapper.find('.readiness-roles').text()).toContain('未检查')
  })

  it('warns that supply states are unknown when the tenant runtime is not wired', async () => {
    vi.mocked(api.getProjectCapabilityReadiness).mockResolvedValue({
      readiness: overviewFixture({ tenantsAvailable: false }),
    })
    const wrapper = mountTab(makeProject())
    await flushPromises()

    expect(wrapper.find('.readiness-tenant-hint').text()).toContain(
      '当前部署未接入租户运行时，供给状态为未知。',
    )
  })

  it('shows the fixed supply note: container labels, read-only, not a health check', async () => {
    const wrapper = mountTab(makeProject())
    await flushPromises()

    expect(wrapper.find('.readiness-note').text()).toContain(
      '供给状态来自容器标签，只读，不会触发容器重建；它不是 MCP 健康检查。',
    )
  })

  it('retries the overview after a failed load', async () => {
    vi.mocked(api.getProjectCapabilityReadiness).mockRejectedValueOnce(
      new Error('network down'),
    )
    const wrapper = mountTab(makeProject())
    await flushPromises()

    expect(wrapper.text()).toContain('能力就绪概览加载失败，请重试')

    await buttonWithText(wrapper, '重试').trigger('click')
    await flushPromises()

    expect(api.getProjectCapabilityReadiness).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('角色能力聚合')
    expect(wrapper.find('.readiness-summary').exists()).toBe(true)
  })
})
