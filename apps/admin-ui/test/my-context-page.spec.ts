// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElMessageBox } from 'element-plus'
import type { ContextNote, ContextProposal, EffectiveContext } from '@hundred-artisans/shared'
import MyContextPage from '../src/pages/context/MyContextPage.vue'
import ContextNoteDialog from '../src/pages/context/ContextNoteDialog.vue'
import ContextProposalsPanel from '../src/pages/context/ContextProposalsPanel.vue'
import { api } from '../src/api'
import { clearSession, setCurrentUser } from '../src/session'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      getMyContext: vi.fn(),
      createMyContextNote: vi.fn(),
      updateMyContextNote: vi.fn(),
      deleteMyContextNote: vi.fn(),
      applyMyContextProposal: vi.fn(),
      rejectMyContextProposal: vi.fn(),
    },
  }
})

vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, confirm: vi.fn() } }
})

const NOW = '2026-12-08T02:00:00.000Z'

const myNote: ContextNote = {
  id: 4,
  scope: 'user',
  scopeId: 2,
  slug: 'prefs',
  title: '回复偏好',
  body: '默认用中文回答。',
  status: 'active',
  source: 'manual',
  version: 1,
  createdAt: NOW,
  updatedAt: NOW,
}

const pendingProposal: ContextProposal = {
  id: 9,
  scope: 'user',
  scopeId: 2,
  slug: 'style',
  title: '先给结论',
  body: '回答时先给结论再展开。',
  rationale: '4 次跨 2 个会话',
  evidence: { occurrences: 4, sessions: 2 },
  status: 'pending',
  createdBy: 'nightly',
  createdAt: NOW,
  reviewedBy: null,
  reviewedAt: null,
}

const effective: EffectiveContext = {
  markdown: '# 生效上下文\n\n## 系统\n\n- 工作区在 ~/workspace/enterprise\n',
  fingerprint: 'abc123',
  chars: 120,
  budget: 12000,
  notes: [
    {
      id: 'system/workspace',
      noteId: 1,
      scope: 'system',
      scopeId: 0,
      slug: 'workspace',
      title: '工作区',
      chars: 120,
    },
  ],
  omitted: [],
  graph: {
    links: { 'system/workspace': ['user/2/prefs'] },
    backlinks: { 'system/workspace': ['user/2/prefs'] },
  },
}

let wrapper: VueWrapper | null = null

beforeEach(() => {
  setCurrentUser({
    id: 2,
    username: 'bob',
    displayName: 'Bob',
    roleId: 7,
    status: 'active',
    mustChangePassword: false,
  })
  vi.mocked(api.getMyContext).mockResolvedValue({
    effective,
    notes: [myNote],
    proposals: [pendingProposal],
  })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  clearSession()
  vi.clearAllMocks()
})

async function mountPage(): Promise<VueWrapper> {
  wrapper = mount(MyContextPage, { global: { plugins: [ElementPlus] } })
  await flushPromises()
  return wrapper
}

describe('MyContextPage', () => {
  it('shows the effective context, budget usage and backlinks', async () => {
    const page = await mountPage()

    expect(page.text()).toContain('120 / 12000 字符')
    expect(page.text()).toContain('~/workspace/enterprise')
    expect(page.text()).toContain('纳入 1 条笔记')
    expect(page.text()).toContain('反向链接')
    expect(page.text()).toContain('user/2/prefs')
  })

  it('creates a personal note and reloads the context', async () => {
    const page = await mountPage()
    vi.mocked(api.createMyContextNote).mockResolvedValue({ note: myNote })

    page.findComponent(ContextNoteDialog).vm.$emit('submit', {
      slug: 'habit',
      title: '习惯',
      body: '回答先给结论',
    })
    await flushPromises()

    expect(api.createMyContextNote).toHaveBeenCalledWith({
      slug: 'habit',
      title: '习惯',
      body: '回答先给结论',
    })
    expect(vi.mocked(api.getMyContext).mock.calls.length).toBeGreaterThan(1)
  })

  it('applies a personal proposal', async () => {
    vi.mocked(ElMessageBox.confirm).mockResolvedValue('confirm' as never)
    vi.mocked(api.applyMyContextProposal).mockResolvedValue({
      proposal: { ...pendingProposal, status: 'applied' },
      note: myNote,
    })
    const page = await mountPage()

    page.findComponent(ContextProposalsPanel).vm.$emit('apply', pendingProposal)
    await flushPromises()

    expect(api.applyMyContextProposal).toHaveBeenCalledWith(9)
    expect(vi.mocked(api.getMyContext).mock.calls.length).toBeGreaterThan(1)
  })

  it('hides proposals once none are pending', async () => {
    vi.mocked(api.getMyContext).mockResolvedValue({
      effective,
      notes: [myNote],
      proposals: [{ ...pendingProposal, status: 'rejected' }],
    })
    const page = await mountPage()

    expect(page.text()).toContain('没有待确认的提议')
    expect(page.text()).not.toContain('先给结论')
  })
})
