// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElDatePicker, ElPagination, ElSelect } from 'element-plus'
import type {
  UsageDayRow,
  UsageReport,
  UsageRouteRow,
  UsageSummary,
  UsageUserRow,
} from '@hundred-artisans/shared'
import UsagePage from '../src/pages/UsagePage.vue'
import { api, ApiError, type UsageReportQuery } from '../src/api'
import { clearSession, setCurrentUser } from '../src/session'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      usageSummary: vi.fn(),
      usageReport: vi.fn(),
      listProjects: vi.fn(),
      getOrgTree: vi.fn(),
    },
  }
})

/** jsdom has no ResizeObserver; Element Plus tables observe their container. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const STATUS = { '2xx': 3, '3xx': 0, '4xx': 1, '5xx': 0, other: 0 }

const DAY_ROWS: UsageDayRow[] = [
  {
    day: '2026-12-09',
    requests: 80,
    status: { '2xx': 70, '3xx': 1, '4xx': 6, '5xx': 3, other: 0 },
    users: 3,
    apiKeys: 1,
    durationMsSum: 16_000,
    durationMsMax: 900,
    runtimeSeconds: 3600,
    sessions: 1,
  },
  {
    day: '2026-12-10',
    requests: 40,
    status: { '2xx': 35, '3xx': 0, '4xx': 4, '5xx': 1, other: 0 },
    users: 2,
    apiKeys: 1,
    durationMsSum: 8000,
    durationMsMax: 500,
    runtimeSeconds: 1800,
    sessions: 1,
  },
]

const USER_ROWS: UsageUserRow[] = [
  {
    userId: 2,
    username: 'alice',
    displayName: 'Alice',
    requests: 60,
    status: STATUS,
    apiKeys: 1,
    durationMsSum: 6000,
    durationMsMax: 300,
    runtimeSeconds: 3600,
    sessions: 1,
  },
  {
    userId: 0,
    username: null,
    displayName: null,
    requests: 20,
    status: STATUS,
    apiKeys: 0,
    durationMsSum: 2000,
    durationMsMax: 100,
    runtimeSeconds: 0,
    sessions: 0,
  },
]

const ROUTE_ROWS: UsageRouteRow[] = [
  {
    routeClass: 'tenant',
    requests: 50,
    status: STATUS,
    users: 2,
    apiKeys: 0,
    durationMsSum: 5000,
    durationMsMax: 400,
  },
]

function summary(overrides: Partial<UsageSummary> = {}): UsageSummary {
  return {
    from: '2026-12-04T00:00:00.000Z',
    to: '2026-12-10T23:59:59.999Z',
    tzOffsetMinutes: 0,
    requests: {
      total: 120,
      status: { '2xx': 100, '3xx': 1, '4xx': 12, '5xx': 7, other: 0 },
      users: 3,
      apiKeys: 2,
      anonymousRequests: 20,
      durationMsSum: 24_000,
      durationMsMax: 900,
    },
    runtime: { sessions: 2, runtimeSeconds: 5400, activeUsers: 2, openSessions: 1 },
    approximation: null,
    ...overrides,
  }
}

function reportFor(query: UsageReportQuery): UsageReport {
  const rows = query.groupBy === 'user' ? USER_ROWS : query.groupBy === 'route' ? ROUTE_ROWS : DAY_ROWS
  return {
    groupBy: query.groupBy,
    from: query.from ?? '',
    to: query.to ?? '',
    tzOffsetMinutes: query.tzOffsetMinutes ?? 0,
    rows,
    total: rows.length,
    limit: query.limit ?? 50,
    offset: query.offset ?? 0,
    approximation: null,
  }
}

/** Local day boundaries exactly as the page encodes them for the gateway. */
function localDayOffset(daysAgo: number, base = new Date()): string {
  const date = new Date(base)
  date.setHours(0, 0, 0, 0)
  date.setDate(date.getDate() - daysAgo)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function localDayStart(day: string): string {
  return new Date(`${day}T00:00:00.000`).toISOString()
}

function localDayEnd(day: string): string {
  return new Date(`${day}T23:59:59.999`).toISOString()
}

function tzOffset(): number {
  return -new Date().getTimezoneOffset()
}

function filterSelects(wrapper: VueWrapper) {
  return wrapper
    .findAllComponents(ElSelect)
    .filter((select) => select.classes().includes('filter-select'))
}

function buttonWithText(wrapper: VueWrapper, text: string) {
  const button = wrapper.findAll('button').find((candidate) => candidate.text().includes(text))
  if (button === undefined) throw new Error(`button containing "${text}" not found`)
  return button
}

/** Reads a Blob through jsdom's FileReader (its Blob has no `text()`). */
function readBlobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob, 'utf-8')
  })
}

/** Reads the raw bytes, since readAsText strips the UTF-8 BOM while decoding. */
function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
    reader.onerror = () => reject(reader.error)
    reader.readAsArrayBuffer(blob)
  })
}

/** Captures the CSV download without letting jsdom attempt navigation. */
function stubDownloadEnvironment() {
  const createObjectURL = vi.fn((_blob: Blob) => 'blob:usage-csv')
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: createObjectURL,
  })
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  })
  const clicked: Array<{ download: string }> = []
  const clickSpy = vi
    .spyOn(HTMLElement.prototype, 'click')
    .mockImplementation(function (this: HTMLElement) {
      if (this instanceof HTMLAnchorElement) clicked.push({ download: this.download })
    })
  const restore = (): void => {
    clickSpy.mockRestore()
    delete (URL as unknown as Record<string, unknown>).createObjectURL
    delete (URL as unknown as Record<string, unknown>).revokeObjectURL
  }
  return { createObjectURL, clicked, restore }
}

let wrapper: VueWrapper | null = null

beforeEach(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = ResizeObserverStub
  }
  vi.mocked(api.usageSummary).mockResolvedValue(summary())
  vi.mocked(api.usageReport).mockImplementation(async (query) => reportFor(query))
  vi.mocked(api.listProjects).mockResolvedValue({
    projects: [
      {
        id: 2,
        name: 'P1',
        description: '',
        isSystem: false,
        accessRole: 'owner',
        memberCount: 1,
        ownerCount: 1,
        integrationEnabledCount: 0,
        integrationTotal: 0,
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
  })
  vi.mocked(api.getOrgTree).mockResolvedValue({
    tree: [
      {
        id: 1,
        parentId: null,
        name: '公司',
        kind: 'company',
        sort: 0,
        status: 'active',
        memberCount: 1,
        childCount: 0,
        projectCount: 0,
        children: [],
      },
    ],
  })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  clearSession()
  vi.clearAllMocks()
})

async function mountPage(): Promise<VueWrapper> {
  wrapper = mount(UsagePage, { global: { plugins: [ElementPlus] } })
  await flushPromises()
  return wrapper
}

describe('UsagePage loading', () => {
  it('loads the default seven-day window with local day bounds and renders KPIs and the chart', async () => {
    const page = await mountPage()
    const today = localDayOffset(0)
    const sevenDaysAgo = localDayOffset(6)
    const expectedWindow = {
      from: localDayStart(sevenDaysAgo),
      to: localDayEnd(today),
      tzOffsetMinutes: tzOffset(),
    }

    expect(api.usageSummary).toHaveBeenCalledWith(expectedWindow)
    expect(api.usageReport).toHaveBeenCalledWith({
      ...expectedWindow,
      groupBy: 'day',
      limit: 50,
      offset: 0,
    })

    const text = page.text()
    expect(text).toContain('请求总数')
    expect(text).toContain('120')
    expect(text).toContain('1 小时 30 分')
    expect(text).toContain('200 ms')
    expect(text).toContain('900 ms')
    expect(text).toContain('口径说明')

    const bars = page.findAll('rect.usage-bar')
    expect(bars).toHaveLength(2)
    expect(bars[0]?.find('title').text()).toContain('2026-12-09：80 次请求')
    const svg = page.find('svg.usage-chart')
    expect(svg.attributes('role')).toBe('img')
    expect(svg.attributes('aria-label')).toContain('峰值 80 次请求')
  })

  it('reloads the report when the grouping changes and resets to the first page', async () => {
    const page = await mountPage()
    const pagination = page.findComponent(ElPagination)
    await pagination.vm.$emit('update:current-page', 2)
    await flushPromises()
    expect(api.usageReport).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 50 }))

    await filterSelects(page)[0]!.vm.$emit('update:modelValue', 'user')
    await flushPromises()

    expect(api.usageReport).toHaveBeenLastCalledWith(
      expect.objectContaining({ groupBy: 'user', offset: 0 }),
    )
    expect(page.find('svg.usage-chart').exists()).toBe(false)
    expect(page.text()).toContain('Alice')
    expect(page.text()).toContain('匿名')
  })

  it('applies a new page size from the first page', async () => {
    const page = await mountPage()
    const pagination = page.findComponent(ElPagination)
    await pagination.vm.$emit('update:current-page', 3)
    await flushPromises()
    await pagination.vm.$emit('update:page-size', 100)
    await flushPromises()

    expect(api.usageReport).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 100, offset: 0 }),
    )
  })

  it('sends the project filter and shows the approximation note', async () => {
    vi.mocked(api.usageSummary).mockImplementation(async (query = {}) =>
      query.projectId === undefined
        ? summary()
        : summary({
            approximation: {
              project: 'current_members',
              org: null,
              note: '项目/组织归属按当前成员关系与当前主岗回算；历史窗口内的成员变化不会还原。',
            },
          }),
    )
    const page = await mountPage()
    await filterSelects(page)[1]!.vm.$emit('update:modelValue', '2')
    await flushPromises()

    expect(api.usageSummary).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: 2 }),
    )
    expect(api.usageReport).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: 2 }),
    )
    expect(page.text()).toContain('当前成员关系')
  })

  it('blocks windows longer than 92 days without calling the API', async () => {
    const page = await mountPage()
    const summaryCalls = vi.mocked(api.usageSummary).mock.calls.length
    const reportCalls = vi.mocked(api.usageReport).mock.calls.length

    await page
      .findComponent(ElDatePicker)
      .vm.$emit('update:modelValue', [localDayOffset(120), localDayOffset(0)])
    await flushPromises()

    expect(vi.mocked(api.usageSummary).mock.calls.length).toBe(summaryCalls)
    expect(page.text()).toContain('时间跨度超过 92 天')
    expect(vi.mocked(api.usageReport).mock.calls.length).toBe(reportCalls)
  })

  it('surfaces the report gate as a retryable busy message', async () => {
    vi.mocked(api.usageSummary).mockRejectedValueOnce(new ApiError(503, 'server_overloaded'))
    const page = await mountPage()
    expect(page.text()).toContain('报表查询繁忙')

    await buttonWithText(page, '重试').trigger('click')
    await flushPromises()

    expect(page.text()).toContain('请求总数')
  })

  it('drops a response that lands after unmount', async () => {
    let release!: (value: UsageSummary) => void
    vi.mocked(api.usageSummary).mockReturnValueOnce(
      new Promise<UsageSummary>((resolve) => {
        release = resolve
      }),
    )
    wrapper = mount(UsagePage, { global: { plugins: [ElementPlus] } })
    await flushPromises()
    wrapper.unmount()
    wrapper = null

    release(summary())
    await flushPromises()

    expect(api.usageReport).not.toHaveBeenCalled()
  })
})

describe('UsagePage CSV export', () => {
  it('exports every row with a watermark and BOM', async () => {
    setCurrentUser({
      id: 1,
      username: 'root',
      displayName: '管理员',
      roleId: 1,
      status: 'active',
      mustChangePassword: false,
      isAdmin: true,
    })
    const env = stubDownloadEnvironment()
    try {
      const page = await mountPage()
      await buttonWithText(page, '导出 CSV').trigger('click')
      await flushPromises()

      expect(api.usageReport).toHaveBeenLastCalledWith(
        expect.objectContaining({ groupBy: 'day', limit: 500, offset: 0 }),
      )
      expect(env.createObjectURL).toHaveBeenCalledTimes(1)
      const blob = vi.mocked(env.createObjectURL).mock.calls[0]![0]
      const bytes = await readBlobBytes(blob)
      expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xef, 0xbb, 0xbf])
      const text = await readBlobText(blob)
      const rows = text.split('\r\n')
      expect(rows).toHaveLength(4)
      expect(rows[3]).toContain('"导出水印"')
      expect(rows[3]).toContain('"导出人：管理员"')
      expect(env.clicked[0]?.download).toMatch(/^用量报表_\d{8}_\d{4}\.csv$/)
    } finally {
      env.restore()
    }
  })
})
