// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElMessageBox } from 'element-plus'
import type { ApiKeySummary } from '@hundred-artisans/shared'
import ApiKeysPage from '../src/pages/ApiKeysPage.vue'
import { api } from '../src/api'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listApiKeys: vi.fn(),
      createApiKey: vi.fn(),
      revokeApiKey: vi.fn(),
    },
  }
})

vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, confirm: vi.fn() } }
})

/** jsdom has no ResizeObserver; Element Plus table internals may observe. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const originalResizeObserver = globalThis.ResizeObserver
const NOW = '2026-12-01T00:00:00.000Z'

const activeKey: ApiKeySummary = {
  id: 1,
  name: '发布流水线',
  prefix: 'Abc123def456',
  scopes: ['project:read', 'audit:read'],
  createdBy: 1,
  createdByUsername: 'root',
  createdAt: NOW,
  expiresAt: null,
  lastUsedAt: null,
  revokedAt: null,
}

const revokedKey: ApiKeySummary = {
  ...activeKey,
  id: 2,
  name: '旧密钥',
  prefix: 'revokedprefix1',
  scopes: ['project:read'],
  revokedAt: NOW,
}

const expiredKey: ApiKeySummary = {
  ...activeKey,
  id: 3,
  name: '过期密钥',
  prefix: 'expiredprefix1',
  scopes: ['readiness:read'],
  expiresAt: '2020-01-01T00:00:00.000Z',
}

let wrapper: VueWrapper | null = null

beforeEach(() => {
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver
  vi.mocked(api.listApiKeys).mockResolvedValue({ keys: [activeKey, revokedKey, expiredKey] })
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
  wrapper = mount(ApiKeysPage, { global: { plugins: [ElementPlus] } })
  await flushPromises()
  return wrapper
}

function button(page: VueWrapper, label: string) {
  return page.findAll('button').find((candidate) => candidate.text() === label)
}

describe('ApiKeysPage', () => {
  it('lists keys with scopes and status but never the secret', async () => {
    const page = await mountPage()

    expect(page.text()).toContain('发布流水线')
    expect(page.text()).toContain('Abc123def456')
    expect(page.text()).toContain('project:read')
    expect(page.text()).toContain('audit:read')
    expect(page.text()).toContain('启用中')
    expect(page.text()).toContain('已撤销')
    expect(page.text()).toContain('已过期')
    expect(page.text()).toContain('共 3 把密钥，2 把启用中。')
    expect(page.text()).not.toContain('ha.')
    // Revoked and expired rows do not offer a revoke action.
    expect(page.findAll('button').filter((b) => b.text() === '撤销')).toHaveLength(2)
  })

  it('creates a key and shows the one-time secret dialog', async () => {
    const oneTimeSecret = 'fixture-value-123'
    vi.mocked(api.createApiKey).mockResolvedValue({
      key: { ...activeKey, id: 9, name: 'CI 密钥' },
      secret: oneTimeSecret,
    })

    const page = await mountPage()
    await button(page, '新建密钥')!.trigger('click')
    await flushPromises()

    const name = page.find('#api-key-name')
    expect(name.exists()).toBe(true)
    await name.setValue('CI 密钥')
    await button(page, '创建')!.trigger('click')
    await flushPromises()

    expect(api.createApiKey).toHaveBeenCalledWith({
      name: 'CI 密钥',
      scopes: ['project:read'],
      expiresAt: null,
    })
    expect(api.listApiKeys).toHaveBeenCalledTimes(2)
    // 完整密钥在只读输入框里，而不是表格或普通文本节点中。
    const shown = page
      .findAll('input')
      .find((input) => (input.element as HTMLInputElement).value === oneTimeSecret)
    expect(shown).toBeDefined()
    expect(page.text()).toContain('唯一一次展示完整密钥')
  })

  it('blocks creation without a name and does not call the API', async () => {
    const page = await mountPage()
    await button(page, '新建密钥')!.trigger('click')
    await flushPromises()
    await button(page, '创建')!.trigger('click')
    await flushPromises()

    expect(api.createApiKey).not.toHaveBeenCalled()
    expect(page.text()).toContain('名称需为 1–50 个字符')
  })

  it('revokes a key after confirmation and reloads the list', async () => {
    vi.mocked(api.revokeApiKey).mockResolvedValue({
      key: { ...activeKey, revokedAt: NOW },
    })

    const page = await mountPage()
    await button(page, '撤销')!.trigger('click')
    await flushPromises()

    expect(ElMessageBox.confirm).toHaveBeenCalled()
    expect(api.revokeApiKey).toHaveBeenCalledWith(1)
    expect(api.listApiKeys).toHaveBeenCalledTimes(2)
  })
})
