// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElMessageBox } from 'element-plus'
import type { ContextNote, ContextProposal, ProjectDetail } from '@hundred-artisans/shared'
import ContextTab from '../src/pages/projects/ContextTab.vue'
import ContextNoteDialog from '../src/pages/context/ContextNoteDialog.vue'
import ContextNotesPanel from '../src/pages/context/ContextNotesPanel.vue'
import ContextProposalsPanel from '../src/pages/context/ContextProposalsPanel.vue'
import { api } from '../src/api'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      getProjectContext: vi.fn(),
      createProjectContextNote: vi.fn(),
      updateProjectContextNote: vi.fn(),
      deleteProjectContextNote: vi.fn(),
      applyProjectContextProposal: vi.fn(),
      rejectProjectContextProposal: vi.fn(),
    },
  }
})

vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, confirm: vi.fn() } }
})

const NOW = '2026-12-08T02:00:00.000Z'

const project: ProjectDetail = {
  id: 5,
  name: '团队 dsh',
  description: '',
  isSystem: false,
  accessRole: 'owner',
  memberCount: 3,
  ownerCount: 1,
  integrationEnabledCount: 1,
  integrationTotal: 7,
  updatedAt: NOW,
  createdAt: NOW,
  createdBy: 1,
  canManageMembers: true,
  canManageIntegrations: true,
  canDelete: false,
  orgUnitId: null,
  orgUnitName: null,
}

const projectNote: ContextNote = {
  id: 3,
  scope: 'project',
  scopeId: 5,
  slug: 'flow',
  title: '项目流程',
  body: '先跑 E2E，再发 dev。',
  status: 'active',
  source: 'manual',
  version: 2,
  createdAt: NOW,
  updatedAt: NOW,
}

const pendingProposal: ContextProposal = {
  id: 11,
  scope: 'project',
  scopeId: 5,
  slug: 'release',
  title: '发版纪律',
  body: '发版前先跑增量扫描。',
  rationale: '5 次跨 3 个会话',
  evidence: { occurrences: 5, sessions: 3 },
  status: 'pending',
  createdBy: 'nightly',
  createdAt: NOW,
  reviewedBy: null,
  reviewedAt: null,
}

let wrapper: VueWrapper | null = null

beforeEach(() => {
  vi.mocked(api.getProjectContext).mockResolvedValue({
    notes: [projectNote],
    proposals: [pendingProposal],
    canEdit: true,
  })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.clearAllMocks()
})

async function mountTab(): Promise<VueWrapper> {
  wrapper = mount(ContextTab, {
    props: { project },
    global: { plugins: [ElementPlus] },
  })
  await flushPromises()
  return wrapper
}

describe('Project ContextTab', () => {
  it('lists project notes and lets an owner create one', async () => {
    const page = await mountTab()

    expect(page.text()).toContain('项目流程')
    expect(page.findAll('button').some((button) => button.text() === '新建笔记')).toBe(true)
    expect(page.text()).toContain('发版纪律')
  })

  it('creates a project note through the dialog', async () => {
    const page = await mountTab()
    vi.mocked(api.createProjectContextNote).mockResolvedValue({ note: projectNote })

    page.findComponent(ContextNoteDialog).vm.$emit('submit', {
      slug: 'flow',
      title: '项目流程',
      body: '先跑 E2E',
    })
    await flushPromises()

    expect(api.createProjectContextNote).toHaveBeenCalledWith(5, {
      slug: 'flow',
      title: '项目流程',
      body: '先跑 E2E',
    })
    expect(vi.mocked(api.getProjectContext).mock.calls.length).toBeGreaterThan(1)
  })

  it('keeps a plain member read-only', async () => {
    vi.mocked(api.getProjectContext).mockResolvedValue({
      notes: [projectNote],
      proposals: [pendingProposal],
      canEdit: false,
    })
    const page = await mountTab()

    expect(page.text()).toContain('项目流程')
    expect(page.findAll('button').some((button) => button.text() === '新建笔记')).toBe(false)
    expect(page.text()).toContain('你是项目成员')
    expect(page.findAll('button').some((button) => button.text() === '采纳')).toBe(false)
    expect(page.findComponent(ContextNotesPanel).props('canWrite')).toBe(false)
  })

  it('applies a project proposal for an owner', async () => {
    vi.mocked(ElMessageBox.confirm).mockResolvedValue('confirm' as never)
    vi.mocked(api.applyProjectContextProposal).mockResolvedValue({
      proposal: { ...pendingProposal, status: 'applied' },
      note: projectNote,
    })
    const page = await mountTab()

    page.findComponent(ContextProposalsPanel).vm.$emit('apply', pendingProposal)
    await flushPromises()

    expect(api.applyProjectContextProposal).toHaveBeenCalledWith(5, 11)
  })
})
