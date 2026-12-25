// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElDatePicker, ElMessage, ElPagination, ElSelect } from 'element-plus'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import AuditPage from '../src/pages/AuditPage.vue'
import { api, type AuditEvent, type UserListItem } from '../src/api'

vi.mock('../src/api')

/** jsdom has no ResizeObserver; Element Plus tables observe their container. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

interface MountedPage {
  wrapper: VueWrapper
  router: Router
}

/**
 * Mounts the page inside a memory-history router so `useRoute()` works. The
 * path is applied before mount, so a query prefills the component's setup.
 */
async function mountPageWithRouter(path = '/audit'): Promise<MountedPage> {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = ResizeObserverStub
  }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/audit', component: { template: '<div />' } },
      { path: '/users', component: { template: '<div />' } },
    ],
  })
  await router.push(path)
  await router.isReady()
  const wrapper = mount(AuditPage, {
    global: {
      plugins: [ElementPlus, router],
    },
  })
  return { wrapper, router }
}

async function mountPage(path = '/audit'): Promise<VueWrapper> {
  const { wrapper } = await mountPageWithRouter(path)
  return wrapper
}

function buttonWithText(wrapper: VueWrapper, text: string) {
  const button = wrapper.findAll('button').find((candidate) => candidate.text().includes(text))
  if (button === undefined) throw new Error(`button containing "${text}" not found`)
  return button
}

/** The two filter selects; the pagination also renders a page-size select. */
function filterSelects(wrapper: VueWrapper) {
  return wrapper
    .findAllComponents(ElSelect)
    .filter((select) => select.classes().includes('filter-select'))
}

/** Same local-time formatting the page applies to stored UTC timestamps. */
function localTimestamp(iso: string): string {
  const date = new Date(iso)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}

/** Local day boundaries exactly as the page encodes them for the gateway. */
function localDayStart(day: string): string {
  return new Date(`${day}T00:00:00.000`).toISOString()
}

function localDayEnd(day: string): string {
  return new Date(`${day}T23:59:59.999`).toISOString()
}

/** Local `YYYY-MM-DD` offset from a reference day, matching the page's presets. */
function localDayOffset(daysAgo: number, base = new Date()): string {
  const date = new Date(base)
  date.setHours(0, 0, 0, 0)
  date.setDate(date.getDate() - daysAgo)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

const USERS: UserListItem[] = [
  {
    id: 1,
    username: 'root',
    displayName: '管理员',
    roleId: 1,
    status: 'active',
    mustChangePassword: false,
    roleName: '管理员',
    lastLoginAt: '2026-12-01T07:00:00.000Z',
  },
  {
    id: 2,
    username: 'bob',
    displayName: 'Bob',
    roleId: 2,
    status: 'active',
    mustChangePassword: false,
    roleName: '开发',
    lastLoginAt: null,
  },
]

/** Request metadata columns default to empty for fixtures. */
const AUDIT_META = {
  ip: null,
  userAgent: null,
  requestId: null,
  before: null,
  after: null,
} satisfies Pick<AuditEvent, 'ip' | 'userAgent' | 'requestId' | 'before' | 'after'>

const DEFAULT_EVENTS: AuditEvent[] = [
  {
    id: 3,
    kind: 'user.update',
    actorId: 1,
    target: 'bob',
    detail: { roleId: 3, status: 'disabled' },
    ...AUDIT_META,
    createdAt: '2026-12-01T09:00:00.000Z',
  },
  {
    id: 2,
    kind: 'tenant.idle_stop',
    actorId: null,
    target: 'alice',
    detail: { reason: 'idle' },
    ...AUDIT_META,
    createdAt: '2026-12-01T08:00:00.000Z',
  },
  {
    id: 1,
    kind: 'mystery.event',
    actorId: 99,
    target: null,
    detail: {},
    ...AUDIT_META,
    createdAt: '2026-12-01T07:00:00.000Z',
  },
]

/** Builds a deterministic event list large enough to span export pages. */
function makeAuditEvents(count: number): AuditEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    id: count - index,
    kind: index % 2 === 0 ? 'user.create' : 'user.update',
    actorId: 1,
    target: `user-${index}`,
    detail: { index },
    ...AUDIT_META,
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString(),
  }))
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

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

/** A promise the test releases explicitly, to hold an export mid-flight. */
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/** Captures the CSV download without letting jsdom attempt navigation. */
let restoreDownloadEnvironment: (() => void) | undefined

function stubDownloadEnvironment() {
  const createObjectURL = vi.fn((_blob: Blob) => 'blob:audit-csv')
  const revokeObjectURL = vi.fn()
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: createObjectURL,
  })
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: revokeObjectURL,
  })
  const clicked: Array<{ href: string; download: string }> = []
  const clickSpy = vi
    .spyOn(HTMLElement.prototype, 'click')
    .mockImplementation(function (this: HTMLElement) {
      if (this instanceof HTMLAnchorElement) {
        clicked.push({ href: this.href, download: this.download })
      }
    })
  restoreDownloadEnvironment = () => {
    clickSpy.mockRestore()
    delete (URL as unknown as Record<string, unknown>).createObjectURL
    delete (URL as unknown as Record<string, unknown>).revokeObjectURL
  }
  return { createObjectURL, revokeObjectURL, clicked }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(api.listUsers).mockResolvedValue({ users: USERS })
  vi.mocked(api.listAudit).mockResolvedValue({
    events: DEFAULT_EVENTS,
    total: DEFAULT_EVENTS.length,
  })
})

afterEach(() => {
  restoreDownloadEnvironment?.()
  restoreDownloadEnvironment = undefined
  document.body.replaceChildren()
})

describe('AuditPage', () => {
  it('renders audit events with Chinese kind labels, display names and local times', async () => {
    const wrapper = await mountPage()
    await flushPromises()

    expect(api.listAudit).toHaveBeenCalledWith({ limit: 20, offset: 0 })
    expect(api.listUsers).toHaveBeenCalledTimes(1)

    const rows = wrapper.findAll('.el-table__body tbody tr')
    expect(rows).toHaveLength(3)

    const text = wrapper.text()
    // Chinese label plus the original kind code.
    expect(text).toContain('更新用户')
    expect(text).toContain('user.update')
    expect(text).toContain('空闲停止租户')
    expect(text).toContain('tenant.idle_stop')
    // Actor column: “显示名（用户名）”, 系统 for null, numeric id when unknown.
    expect(rows[0].text()).toContain('管理员（root）')
    expect(rows[1].text()).toContain('系统')
    expect(rows[2].text()).toContain('99')
    // Single-line JSON summary in the detail column.
    expect(text).toContain('{"roleId":3,"status":"disabled"}')
    // Stored UTC timestamps are shown in local time.
    expect(text).toContain(localTimestamp('2026-12-01T09:00:00.000Z'))
    expect(text).not.toContain('2026-12-01T09:00:00.000Z')
  })

  it('lets both filter selects be typed into for quick narrowing', async () => {
    const wrapper = await mountPage()
    await flushPromises()

    // Event kinds span 16 codes and the actor list can be long; typing to filter
    // beats scrolling through a dropdown.
    for (const select of filterSelects(wrapper)) {
      expect(select.props('filterable')).toBe(true)
    }
  })

  it('expands a row to show the full pretty-printed detail JSON', async () => {
    const wrapper = await mountPage()
    await flushPromises()

    expect(wrapper.find('.detail-full').exists()).toBe(false)
    const expandIcon = wrapper.findAll('.el-table__expand-icon')[0]
    await expandIcon.trigger('click')
    await flushPromises()

    const detail = wrapper.find('.detail-full')
    expect(detail.exists()).toBe(true)
    expect(detail.text()).toContain('"roleId": 3')
    expect(detail.text()).toContain('"status": "disabled"')
  })

  it('copies the expanded detail and titles the compact summary', async () => {
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    const successToast = vi.spyOn(ElMessage, 'success')
    try {
      const wrapper = await mountPage()
      await flushPromises()

      // The hover title repeats the compact JSON so a truncated cell is readable.
      expect(wrapper.find('.detail-summary').attributes('title')).toBe(
        '{"roleId":3,"status":"disabled"}',
      )

      await wrapper.findAll('.el-table__expand-icon')[0].trigger('click')
      await flushPromises()
      await wrapper.find('.detail-copy').trigger('click')
      await flushPromises()

      expect(writeText).toHaveBeenCalledWith('{\n  "roleId": 3,\n  "status": "disabled"\n}')
      expect(successToast).toHaveBeenCalledWith('详情已复制')
    } finally {
      successToast.mockRestore()
      if (clipboardDescriptor === undefined) {
        delete (navigator as { clipboard?: unknown }).clipboard
      } else {
        Object.defineProperty(navigator, 'clipboard', clipboardDescriptor)
      }
    }
  })

  it('names the filter controls and the detail copy action for assistive tech', async () => {
    const wrapper = await mountPage()
    await flushPromises()

    // ElSelect/DatePicker forward aria-label to their real focusable inputs.
    expect(wrapper.find('input[aria-label="事件类型筛选"]').exists()).toBe(true)
    expect(wrapper.find('input[aria-label="操作者筛选"]').exists()).toBe(true)
    expect(wrapper.find('input[aria-label="日期范围筛选"]').exists()).toBe(true)

    const expandIcons = wrapper.findAll('.el-table__expand-icon')
    await expandIcons[0].trigger('click')
    await flushPromises()
    expect(wrapper.find('.detail-copy').attributes('aria-label')).toBe(
      '复制详情：更新用户 / bob',
    )
    expect(wrapper.find('.detail-summary').attributes('title')).toBe(
      '{"roleId":3,"status":"disabled"}',
    )

    // A null target is announced as 无对象, and unknown kinds fall back to code.
    await expandIcons[2].trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.detail-copy')[1].attributes('aria-label')).toBe(
      '复制详情：mystery.event / 无对象',
    )
  })

  it('sends kind, actor and local date-boundary instants and resets to the first page', async () => {
    const wrapper = await mountPage()
    await flushPromises()
    expect(api.listAudit).toHaveBeenLastCalledWith({ limit: 20, offset: 0 })

    const selects = filterSelects(wrapper)
    expect(selects).toHaveLength(2)

    await selects[0].vm.$emit('update:modelValue', 'user.create')
    await flushPromises()
    expect(api.listAudit).toHaveBeenLastCalledWith({
      limit: 20,
      offset: 0,
      kind: 'user.create',
    })

    await selects[1].vm.$emit('update:modelValue', '1')
    await flushPromises()
    expect(api.listAudit).toHaveBeenLastCalledWith({
      limit: 20,
      offset: 0,
      kind: 'user.create',
      actor: 1,
    })

    const from = localDayStart('2026-11-30')
    const to = localDayEnd('2026-12-02')
    await wrapper
      .findComponent(ElDatePicker)
      .vm.$emit('update:modelValue', ['2026-11-30', '2026-12-02'])
    await flushPromises()
    expect(api.listAudit).toHaveBeenLastCalledWith({
      limit: 20,
      offset: 0,
      kind: 'user.create',
      actor: 1,
      from,
      to,
    })

    // The bounds are local-day instants, not bare UTC day strings.
    expect(from).toMatch(/Z$/)
    expect(to).toMatch(/Z$/)
    const fromLocal = new Date(from)
    expect([
      fromLocal.getHours(),
      fromLocal.getMinutes(),
      fromLocal.getSeconds(),
      fromLocal.getMilliseconds(),
    ]).toEqual([0, 0, 0, 0])
    const toLocal = new Date(to)
    expect([
      toLocal.getHours(),
      toLocal.getMinutes(),
      toLocal.getSeconds(),
      toLocal.getMilliseconds(),
    ]).toEqual([23, 59, 59, 999])

    await selects[1].vm.$emit('update:modelValue', 'system')
    await flushPromises()
    expect(api.listAudit).toHaveBeenLastCalledWith({
      limit: 20,
      offset: 0,
      kind: 'user.create',
      actor: 'system',
      from,
      to,
    })

    // Paging keeps the active filters; a later filter change resets to page 1.
    const pagination = wrapper.findComponent(ElPagination)
    await pagination.vm.$emit('update:current-page', 3)
    await flushPromises()
    expect(api.listAudit).toHaveBeenLastCalledWith({
      limit: 20,
      offset: 40,
      kind: 'user.create',
      actor: 'system',
      from,
      to,
    })

    await selects[0].vm.$emit('update:modelValue', 'tenant.error')
    await flushPromises()
    expect(api.listAudit).toHaveBeenLastCalledWith({
      limit: 20,
      offset: 0,
      kind: 'tenant.error',
      actor: 'system',
      from,
      to,
    })
  })

  it('applies the 近7天 preset as local day boundaries ending today', async () => {
    const wrapper = await mountPage()
    await flushPromises()

    // One reference day for both bounds, captured before the click so the
    // expectation cannot straddle local midnight.
    const today = new Date()
    const endDay = localDayOffset(0, today)
    const startDay = localDayOffset(6, today)
    await buttonWithText(wrapper, '近7天').trigger('click')
    await flushPromises()

    expect(api.listAudit).toHaveBeenLastCalledWith({
      limit: 20,
      offset: 0,
      from: localDayStart(startDay),
      to: localDayEnd(endDay),
    })
    expect(wrapper.findComponent(ElDatePicker).props('modelValue')).toEqual([startDay, endDay])
  })

  it('shows the load-failure empty state instead of “no records” on the first load', async () => {
    vi.mocked(api.listAudit).mockRejectedValueOnce(new Error('boom'))
    const wrapper = await mountPage()
    await flushPromises()

    const empty = wrapper.find('.el-table__empty-text')
    expect(empty.text()).toBe('审计日志加载失败，请点击上方「重试」重新加载')
    expect(empty.text()).not.toContain('暂无审计记录')
    // The banner keeps its established wording.
    expect(wrapper.text()).toContain('加载审计日志失败')
    // The failed load leaves no meaningful total, so paging is hidden.
    expect(wrapper.findComponent(ElPagination).exists()).toBe(false)
  })

  it('clears stale rows when a filtered reload fails and recovers via 重试', async () => {
    const wrapper = await mountPage()
    await flushPromises()
    expect(wrapper.text()).toContain('更新用户')

    vi.mocked(api.listAudit).mockRejectedValueOnce(new Error('boom'))
    await filterSelects(wrapper)[0].vm.$emit('update:modelValue', 'tenant.error')
    await flushPromises()

    // The old rows belonged to the previous filter set; they must disappear.
    expect(wrapper.text()).not.toContain('更新用户')
    const empty = wrapper.find('.el-table__empty-text')
    expect(empty.text()).toBe('审计日志加载失败，请点击上方「重试」重新加载')
    expect(empty.text()).not.toContain('没有符合条件的记录')
    expect(wrapper.text()).toContain('加载审计日志失败')
    expect(wrapper.findComponent(ElPagination).exists()).toBe(false)

    await buttonWithText(wrapper, '重试').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('更新用户')
    expect(wrapper.find('.el-table__empty-text').exists()).toBe(false)
    expect(wrapper.findComponent(ElPagination).props('total')).toBe(3)
  })

  it('shows a filter-aware empty state', async () => {
    vi.mocked(api.listAudit).mockResolvedValue({ events: [], total: 0 })
    const wrapper = await mountPage()
    await flushPromises()
    expect(wrapper.find('.el-table__empty-text').text()).toBe('暂无审计记录')

    await filterSelects(wrapper)[0].vm.$emit('update:modelValue', 'tenant.error')
    await flushPromises()
    expect(wrapper.find('.el-table__empty-text').text()).toBe(
      '没有符合条件的记录，试试清空筛选',
    )
  })

  it('uses the filtered total returned by the api for pagination', async () => {
    const wrapper = await mountPage()
    await flushPromises()
    const pagination = wrapper.findComponent(ElPagination)
    expect(pagination.props('total')).toBe(3)

    vi.mocked(api.listAudit).mockResolvedValue({ events: [], total: 1 })
    await filterSelects(wrapper)[0].vm.$emit('update:modelValue', 'tenant.error')
    await flushPromises()
    expect(pagination.props('total')).toBe(1)
  })

  it('shows a dismissible error banner and retries the failed load', async () => {
    vi.mocked(api.listAudit).mockRejectedValueOnce(new Error('boom'))
    const wrapper = await mountPage()
    await flushPromises()
    expect(wrapper.text()).toContain('加载审计日志失败')

    await buttonWithText(wrapper, '重试').trigger('click')
    await flushPromises()
    expect(api.listAudit).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).not.toContain('加载审计日志失败')
    expect(wrapper.text()).toContain('更新用户')
  })

  it('lets the operator dismiss the error banner', async () => {
    vi.mocked(api.listAudit).mockRejectedValueOnce(new Error('boom'))
    const wrapper = await mountPage()
    await flushPromises()
    expect(wrapper.text()).toContain('加载审计日志失败')

    await wrapper.find('.el-alert__close-btn').trigger('click')
    await flushPromises()
    expect(wrapper.find('.page-error').exists()).toBe(false)
    // The dismissed banner no longer hosts 重试, so the empty state points at
    // the header's 刷新 instead of a control that is gone.
    expect(wrapper.find('.el-table__empty-text').text()).toBe(
      '审计日志加载失败，请点击右上角「刷新」重新加载',
    )
  })

  it('reloads the list and the actor-name map from the refresh button', async () => {
    const wrapper = await mountPage()
    await flushPromises()
    expect(api.listAudit).toHaveBeenCalledTimes(1)
    expect(api.listUsers).toHaveBeenCalledTimes(1)

    await buttonWithText(wrapper, '刷新').trigger('click')
    await flushPromises()
    expect(api.listAudit).toHaveBeenCalledTimes(2)
    expect(api.listUsers).toHaveBeenCalledTimes(2)
  })

  it('changes the page size, restarts at page one and reloads', async () => {
    const wrapper = await mountPage()
    await flushPromises()
    const pagination = wrapper.findComponent(ElPagination)
    expect(pagination.props('pageSize')).toBe(20)

    await pagination.vm.$emit('update:current-page', 2)
    await flushPromises()
    expect(api.listAudit).toHaveBeenLastCalledWith({ limit: 20, offset: 20 })

    // Element Plus emits the size change and a page clamp in the same tick.
    const callsBefore = vi.mocked(api.listAudit).mock.calls.length
    await pagination.vm.$emit('update:page-size', 50)
    await pagination.vm.$emit('update:current-page', 1)
    await flushPromises()
    expect(vi.mocked(api.listAudit).mock.calls.length).toBe(callsBefore + 1)
    expect(api.listAudit).toHaveBeenLastCalledWith({ limit: 50, offset: 0 })
    expect(pagination.props('pageSize')).toBe(50)
    expect(pagination.props('currentPage')).toBe(1)
    expect(pagination.props('pageSizes')).toEqual([10, 20, 50])
    // At 20 + pages an admin can jump straight to a page number by typing it.
    expect(pagination.props('layout')).toContain('jumper')
  })

  it('clears every filter at once and reloads a single time from page one', async () => {
    const wrapper = await mountPage()
    await flushPromises()
    expect(wrapper.text()).not.toContain('清空筛选')

    const selects = filterSelects(wrapper)
    await selects[0].vm.$emit('update:modelValue', 'user.create')
    await selects[1].vm.$emit('update:modelValue', '1')
    await wrapper
      .findComponent(ElDatePicker)
      .vm.$emit('update:modelValue', ['2026-11-30', '2026-12-02'])
    await flushPromises()
    expect(wrapper.text()).toContain('清空筛选')

    await wrapper.findComponent(ElPagination).vm.$emit('update:current-page', 3)
    await flushPromises()
    expect(api.listAudit).toHaveBeenLastCalledWith({
      limit: 20,
      offset: 40,
      kind: 'user.create',
      actor: 1,
      from: localDayStart('2026-11-30'),
      to: localDayEnd('2026-12-02'),
    })

    const callsBefore = vi.mocked(api.listAudit).mock.calls.length
    await buttonWithText(wrapper, '清空筛选').trigger('click')
    await flushPromises()
    expect(vi.mocked(api.listAudit).mock.calls.length).toBe(callsBefore + 1)
    expect(api.listAudit).toHaveBeenLastCalledWith({ limit: 20, offset: 0 })
    expect(wrapper.findComponent(ElPagination).props('currentPage')).toBe(1)
    expect(filterSelects(wrapper)[0].props('modelValue')).toBe('')
    expect(filterSelects(wrapper)[1].props('modelValue')).toBe('')
    expect(wrapper.text()).not.toContain('清空筛选')
  })

  it('drops the actor query from the URL when clearing filters', async () => {
    const { wrapper, router } = await mountPageWithRouter('/audit?actor=2')
    await flushPromises()
    expect(wrapper.find('.clear-filters').exists()).toBe(true)

    const replaceSpy = vi.spyOn(router, 'replace')
    await buttonWithText(wrapper, '清空筛选').trigger('click')
    await flushPromises()

    expect(replaceSpy).toHaveBeenCalledTimes(1)
    const location = replaceSpy.mock.calls[0][0] as { query?: Record<string, unknown> }
    expect(location.query?.actor).toBeUndefined()
    expect(router.currentRoute.value.query.actor).toBeUndefined()
  })

  it('keeps ?actor= in sync when the actor filter changes, and drops it on clear', async () => {
    const { wrapper, router } = await mountPageWithRouter('/audit?actor=1')
    await flushPromises()

    await filterSelects(wrapper)[1].vm.$emit('update:modelValue', '2')
    await flushPromises()
    expect(router.currentRoute.value.query.actor).toBe('2')
    expect(api.listAudit).toHaveBeenLastCalledWith({ limit: 20, offset: 0, actor: 2 })

    await buttonWithText(wrapper, '清空筛选').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.query.actor).toBeUndefined()
    expect(api.listAudit).toHaveBeenLastCalledWith({ limit: 20, offset: 0 })
  })

  it('prefills the actor filter from the URL before the first load', async () => {
    const wrapper = await mountPage('/audit?actor=2')
    await flushPromises()

    expect(api.listAudit).toHaveBeenCalledTimes(1)
    expect(api.listAudit).toHaveBeenCalledWith({ limit: 20, offset: 0, actor: 2 })
    expect(filterSelects(wrapper)[1].props('modelValue')).toBe('2')
    expect(wrapper.find('.clear-filters').exists()).toBe(true)
  })

  it('accepts actor=system from the URL', async () => {
    await mountPage('/audit?actor=system')
    await flushPromises()
    expect(api.listAudit).toHaveBeenCalledWith({ limit: 20, offset: 0, actor: 'system' })
  })

  it('ignores malformed actor query values', async () => {
    const wrapper = await mountPage('/audit?actor=0')
    await flushPromises()
    expect(api.listAudit).toHaveBeenCalledWith({ limit: 20, offset: 0 })
    expect(wrapper.find('.clear-filters').exists()).toBe(false)
  })

  it('re-applies the actor filter when navigating with the page mounted', async () => {
    const { wrapper, router } = await mountPageWithRouter('/users')
    await flushPromises()
    expect(api.listAudit).toHaveBeenLastCalledWith({ limit: 20, offset: 0 })

    await router.push('/audit?actor=2')
    await flushPromises()
    expect(api.listAudit).toHaveBeenLastCalledWith({ limit: 20, offset: 0, actor: 2 })
    expect(filterSelects(wrapper)[1].props('modelValue')).toBe('2')

    await router.push('/audit?actor=system')
    await flushPromises()
    expect(api.listAudit).toHaveBeenLastCalledWith({ limit: 20, offset: 0, actor: 'system' })
    expect(filterSelects(wrapper)[1].props('modelValue')).toBe('system')
  })

  it('exports every page matching the current filters as BOM-prefixed CSV', async () => {
    const wrapper = await mountPage()
    await flushPromises()

    const all = makeAuditEvents(650)
    vi.mocked(api.listAudit).mockImplementation(async (query = {}) => {
      const limit = query.limit ?? 50
      const offset = query.offset ?? 0
      return { events: all.slice(offset, offset + limit), total: all.length }
    })

    const selects = filterSelects(wrapper)
    await selects[0].vm.$emit('update:modelValue', 'user.create')
    await selects[1].vm.$emit('update:modelValue', '1')
    await wrapper
      .findComponent(ElDatePicker)
      .vm.$emit('update:modelValue', ['2026-11-30', '2026-12-02'])
    await flushPromises()

    const filters = {
      kind: 'user.create',
      actor: 1,
      from: localDayStart('2026-11-30'),
      to: localDayEnd('2026-12-02'),
    }
    const { createObjectURL, revokeObjectURL, clicked } = stubDownloadEnvironment()

    await buttonWithText(wrapper, '导出 CSV').trigger('click')
    await flushPromises()

    expect(api.listAudit).toHaveBeenCalledWith({ ...filters, limit: 500, offset: 0 })
    expect(api.listAudit).toHaveBeenCalledWith({ ...filters, limit: 500, offset: 500 })
    expect(createObjectURL).toHaveBeenCalledTimes(1)

    const blob = vi.mocked(createObjectURL).mock.calls[0][0]
    const bytes = await readBlobBytes(blob)
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf])
    const text = await readBlobText(blob)
    expect(text).toContain('"时间","事件","事件代码","操作者","对象","详情"')
    expect(text).toContain('"创建用户","user.create","管理员（root）"')
    // 数据行 + 表头 + 末尾导出水印行。
    const rows = text.trimEnd().split('\r\n')
    expect(rows).toHaveLength(all.length + 2)
    expect(rows[rows.length - 1]).toContain('"导出水印","export.watermark"')
    expect(rows[rows.length - 1]).toContain('"审计核查"')
    expect(rows[rows.length - 1]).toContain('user.create')

    expect(clicked).toHaveLength(1)
    expect(clicked[0].download).toMatch(/^审计日志_\d{8}_\d{4}\.csv$/)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:audit-csv')

    // The visible page is untouched: same filtered total and the first 20 rows.
    const pagination = wrapper.findComponent(ElPagination)
    expect(pagination.props('total')).toBe(all.length)
    expect(wrapper.findAll('.el-table__body tbody tr')).toHaveLength(20)
  })

  it('keeps exporting the filter snapshot after the live filters change', async () => {
    const wrapper = await mountPage()
    await flushPromises()

    const all = makeAuditEvents(650)
    const firstExportPage = deferred<{ events: AuditEvent[]; total: number }>()
    const exportQueries: Array<Record<string, unknown>> = []
    vi.mocked(api.listAudit).mockImplementation(async (query = {}) => {
      const limit = query.limit ?? 20
      const offset = query.offset ?? 0
      if (limit === 500) {
        exportQueries.push({ ...query })
        if (exportQueries.length === 1) return firstExportPage.promise
      }
      return { events: all.slice(offset, offset + limit), total: all.length }
    })

    await filterSelects(wrapper)[0].vm.$emit('update:modelValue', 'user.create')
    await flushPromises()
    const { createObjectURL } = stubDownloadEnvironment()

    await buttonWithText(wrapper, '导出 CSV').trigger('click')
    expect(exportQueries).toHaveLength(1)
    expect(exportQueries[0].kind).toBe('user.create')

    // Change the live filter while the first export page is still in flight.
    await filterSelects(wrapper)[0].vm.$emit('update:modelValue', 'tenant.error')
    await flushPromises()

    // Every filter control is locked for the duration of the export.
    const selects = filterSelects(wrapper)
    expect(selects[0].props('disabled')).toBe(true)
    expect(selects[1].props('disabled')).toBe(true)
    expect(wrapper.findComponent(ElDatePicker).props('disabled')).toBe(true)
    expect(buttonWithText(wrapper, '近7天').attributes('disabled')).toBeDefined()
    expect(buttonWithText(wrapper, '清空筛选').attributes('disabled')).toBeDefined()
    expect(buttonWithText(wrapper, '导出 CSV').classes()).toContain('is-loading')

    firstExportPage.resolve({ events: all.slice(0, 500), total: all.length })
    await flushPromises()

    // The next page still carries the snapshot kind, not the changed filter.
    expect(exportQueries).toHaveLength(2)
    expect(exportQueries[1]).toMatchObject({ kind: 'user.create', limit: 500, offset: 500 })
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    const blob = vi.mocked(createObjectURL).mock.calls[0][0]
    const text = await readBlobText(blob)
    // 数据行 + 表头 + 末尾导出水印行。
    const rows = text.trimEnd().split('\r\n')
    expect(rows).toHaveLength(all.length + 2)
    expect(rows[rows.length - 1]).toContain('"导出水印","export.watermark"')

    // Controls are released once the export finishes.
    expect(filterSelects(wrapper)[0].props('disabled')).toBe(false)
    expect(buttonWithText(wrapper, '导出 CSV').classes()).not.toContain('is-loading')
  })

  it('reports an empty export instead of downloading a file', async () => {
    const wrapper = await mountPage()
    await flushPromises()
    vi.mocked(api.listAudit).mockResolvedValue({ events: [], total: 0 })
    const { createObjectURL } = stubDownloadEnvironment()

    await buttonWithText(wrapper, '导出 CSV').trigger('click')
    await flushPromises()

    expect(createObjectURL).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('没有可导出的记录')
  })

  it('refuses a runaway export above the row ceiling', async () => {
    const wrapper = await mountPage()
    await flushPromises()
    vi.mocked(api.listAudit).mockResolvedValue({ events: makeAuditEvents(10), total: 50_001 })
    const { createObjectURL } = stubDownloadEnvironment()

    await buttonWithText(wrapper, '导出 CSV').trigger('click')
    await flushPromises()

    expect(createObjectURL).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('请先缩小筛选范围')
  })

  it('shows an error toast when the export request fails', async () => {
    const wrapper = await mountPage()
    await flushPromises()
    vi.mocked(api.listAudit).mockRejectedValue(new Error('boom'))
    stubDownloadEnvironment()

    await buttonWithText(wrapper, '导出 CSV').trigger('click')
    await flushPromises()

    expect(document.body.textContent).toContain('导出审计日志失败')
  })
})
