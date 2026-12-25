// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElMessageBox } from 'element-plus'
import type { WebhookDeliverySummary, WebhookSubscription } from '@hundred-artisans/shared'
import WebhooksPage from '../src/pages/WebhooksPage.vue'
import { api } from '../src/api'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listWebhooks: vi.fn(),
      listProjects: vi.fn(),
      createWebhook: vi.fn(),
      updateWebhook: vi.fn(),
      disableWebhook: vi.fn(),
      rotateWebhookSecret: vi.fn(),
      testWebhook: vi.fn(),
      listWebhookDeliveries: vi.fn(),
    },
  }
})

vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, confirm: vi.fn() } }
})

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const originalResizeObserver = globalThis.ResizeObserver
const NOW = '2026-12-10T08:00:00.000Z'

const globalHook: WebhookSubscription = {
  id: 1,
  name: '发布回调',
  url: 'https://hooks.example.com/dsh',
  events: ['project.created', 'project.updated'],
  projectId: null,
  projectName: null,
  enabled: true,
  createdBy: 1,
  createdByUsername: 'root',
  createdAt: NOW,
  updatedAt: NOW,
  disabledReason: null,
  lastDeliveryAt: null,
  lastSuccessAt: NOW,
}

const projectHook: WebhookSubscription = {
  ...globalHook,
  id: 2,
  name: '项目回调',
  events: ['project.member.added'],
  projectId: 101,
  projectName: 'Alpha',
  enabled: false,
  disabledReason: 'receiver down',
  lastSuccessAt: null,
}

const successDelivery: WebhookDeliverySummary = {
  id: 10,
  subscriptionId: 1,
  eventId: 'evt-1',
  eventKind: 'project.created',
  status: 'success',
  attempts: 1,
  responseStatus: 200,
  lastError: null,
  createdAt: NOW,
  updatedAt: NOW,
  nextAttemptAt: NOW,
  deliveredAt: NOW,
}

let wrapper: VueWrapper | null = null

beforeEach(() => {
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver
  vi.mocked(api.listWebhooks).mockResolvedValue({ webhooks: [globalHook, projectHook] })
  vi.mocked(api.listProjects).mockResolvedValue({
    projects: [
      {
        id: 101,
        name: 'Alpha',
        description: '',
        isSystem: false,
        accessRole: 'owner',
        memberCount: 1,
        ownerCount: 1,
        integrationEnabledCount: 0,
        integrationTotal: 0,
        updatedAt: NOW,
      },
    ],
  })
  vi.mocked(ElMessageBox.confirm).mockResolvedValue('confirm' as never)
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.clearAllMocks()
  if (originalResizeObserver === undefined) {
    Reflect.deleteProperty(globalThis, 'ResizeObserver')
  } else {
    globalThis.ResizeObserver = originalResizeObserver
  }
})

async function mountPage(): Promise<VueWrapper> {
  wrapper = mount(WebhooksPage, { global: { plugins: [ElementPlus] } })
  await flushPromises()
  return wrapper
}

function button(page: VueWrapper, label: string) {
  return page.findAll('button').find((candidate) => candidate.text() === label)
}

describe('WebhooksPage', () => {
  it('lists subscriptions, scopes and statuses without signing secrets', async () => {
    const page = await mountPage()

    expect(page.text()).toContain('发布回调')
    expect(page.text()).toContain('项目回调')
    expect(page.text()).toContain('全部项目')
    expect(page.text()).toContain('Alpha')
    expect(page.text()).toContain('启用中')
    expect(page.text()).toContain('已停用')
    expect(page.text()).toContain('共 2 个订阅，1 个启用中。')
    expect(page.text()).not.toContain('whsec_')
    // 两个订阅都有「编辑/测试/投递/轮换/停用或启用」五个动作。
    expect(page.findAll('button').filter((b) => b.text() === '编辑')).toHaveLength(2)
  })

  it('creates a subscription and shows the one-time signing secret', async () => {
    const oneTimeSecret = ['whsec', 'demo-only-secret'].join('_')
    vi.mocked(api.createWebhook).mockResolvedValue({
      subscription: { ...globalHook, id: 9, name: '新回调' },
      secret: oneTimeSecret,
    })

    const page = await mountPage()
    await button(page, '新建订阅')!.trigger('click')
    await flushPromises()

    await page.find('#webhook-name').setValue('新回调')
    await page.find('#webhook-url').setValue('https://hooks.example.com/new')
    await button(page, '创建')!.trigger('click')
    await flushPromises()

    expect(api.createWebhook).toHaveBeenCalledWith({
      name: '新回调',
      url: 'https://hooks.example.com/new',
      events: ['project.created'],
      projectId: null,
    })
    expect(api.listWebhooks).toHaveBeenCalledTimes(2)
    const shown = page
      .findAll('input')
      .find((input) => (input.element as HTMLInputElement).value === oneTimeSecret)
    expect(shown).toBeDefined()
    expect(page.text()).toContain('唯一一次展示完整密钥')
  })

  it('blocks creation without a URL and does not call the API', async () => {
    const page = await mountPage()
    await button(page, '新建订阅')!.trigger('click')
    await flushPromises()
    await page.find('#webhook-name').setValue('只有名称')
    await button(page, '创建')!.trigger('click')
    await flushPromises()

    expect(api.createWebhook).not.toHaveBeenCalled()
    expect(page.text()).toContain('请填写回调 URL')
  })

  it('runs a test delivery and opens the delivery history', async () => {
    vi.mocked(api.testWebhook).mockResolvedValue({
      result: { ok: true, deliveryId: 10, status: 200 },
    })
    vi.mocked(api.listWebhookDeliveries).mockResolvedValue({ deliveries: [successDelivery] })

    const page = await mountPage()
    await button(page, '测试')!.trigger('click')
    await flushPromises()
    expect(api.testWebhook).toHaveBeenCalledWith(1)

    await button(page, '投递')!.trigger('click')
    await flushPromises()
    expect(api.listWebhookDeliveries).toHaveBeenCalledWith(1)
    expect(page.text()).toContain('project.created')
    expect(page.text()).toContain('成功')
  })

  it('rotates the signing secret after confirmation', async () => {
    const rotatedSecret = ['whsec', 'rotated-only'].join('_')
    vi.mocked(api.rotateWebhookSecret).mockResolvedValue({
      subscription: globalHook,
      secret: rotatedSecret,
    })

    const page = await mountPage()
    await button(page, '轮换')!.trigger('click')
    await flushPromises()

    expect(ElMessageBox.confirm).toHaveBeenCalled()
    expect(api.rotateWebhookSecret).toHaveBeenCalledWith(1)
    const shown = page
      .findAll('input')
      .find((input) => (input.element as HTMLInputElement).value === rotatedSecret)
    expect(shown).toBeDefined()
  })
})
