// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import SystemPage from '../src/pages/SystemPage.vue'
import { api, type SystemStatus } from '../src/api'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return { ...actual, api: { ...actual.api, systemStatus: vi.fn() } }
})

function status(overrides: Partial<SystemStatus> = {}): SystemStatus {
  return {
    generatedAt: '2026-12-09T09:00:00.000Z',
    rateLimit: {
      enabled: true,
      limits: {
        ipPerMinute: 300,
        userPerMinute: 1200,
        exportPerMinute: 6,
        heavyPerMinute: 10,
      },
      tracked: { ip: 3, user: 2, export: 0, heavy: 0 },
      rejected: { ip: 1, user: 0, export: 0, heavy: 0 },
    },
    gates: [
      { name: 'export', capacity: 1, active: 0, rejected: 2 },
      { name: 'login', capacity: 8, active: 1, rejected: 0 },
    ],
    probeCircuits: [
      {
        key: 'oag',
        open: true,
        retryAfterMs: 30_000,
        lastFailureAt: '2026-12-09T08:59:00.000Z',
        consecutiveFailures: 3,
      },
    ],
    ...overrides,
  }
}

let wrapper: VueWrapper | null = null

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.restoreAllMocks()
})

async function mountPage(): Promise<VueWrapper> {
  wrapper = mount(SystemPage, { global: { plugins: [ElementPlus] } })
  await flushPromises()
  return wrapper
}

it('renders rate limits, gate usage and open probe circuits', async () => {
  vi.mocked(api.systemStatus).mockResolvedValue(status())
  const page = await mountPage()
  const text = page.text()

  expect(text).toContain('300 次/分钟')
  expect(text).toContain('已拒绝 1 次')
  expect(text).toContain('上下文导出')
  expect(text).toContain('登录口令校验')
  expect(text).toContain('oag')
  expect(text).toContain('冷却中')
  expect(text).toContain('30 秒')
})

it('reports when rate limiting is disabled for the deployment', async () => {
  vi.mocked(api.systemStatus).mockResolvedValue(
    status({
      rateLimit: {
        ...status().rateLimit,
        enabled: false,
      },
    }),
  )
  const page = await mountPage()
  expect(page.text()).toContain('已关闭限流与并发闸门')
})

it('shows a retryable error when the status request fails', async () => {
  vi.mocked(api.systemStatus).mockRejectedValueOnce(new Error('boom'))
  const page = await mountPage()
  expect(page.text()).toContain('加载系统状态失败')

  vi.mocked(api.systemStatus).mockResolvedValueOnce(status())
  const retry = page.findAll('button').find((button) => button.text().includes('刷新'))
  expect(retry).toBeDefined()
  await retry!.trigger('click')
  await flushPromises()
  expect(page.text()).toContain('300 次/分钟')
})
