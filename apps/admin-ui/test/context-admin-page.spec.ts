// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElMessageBox, ElTabs } from 'element-plus'
import type {
  ContextNote,
  ContextProposal,
  ProjectSummary,
  RoleWithCapabilities,
} from '@hundred-artisans/shared'
import ContextAdminPage from '../src/pages/context/ContextAdminPage.vue'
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
      listContextNotes: vi.fn(),
      createContextNote: vi.fn(),
      updateContextNote: vi.fn(),
      deleteContextNote: vi.fn(),
      listContextNoteRevisions: vi.fn(),
      revertContextNote: vi.fn(),
      listContextProposals: vi.fn(),
      applyContextProposal: vi.fn(),
      rejectContextProposal: vi.fn(),
      lintContext: vi.fn(),
      exportContextSnapshot: vi.fn(),
      listRoles: vi.fn(),
      listProjects: vi.fn(),
      listUsers: vi.fn(),
    },
  }
})

// Confirmations are modal; stub them so tests drive the confirmed path.
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, confirm: vi.fn() } }
})

/** jsdom has no ResizeObserver; Element Plus tabs observe their container. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const NOW = '2026-12-08T02:00:00.000Z'

function makeNote(overrides: Partial<ContextNote>): ContextNote {
  return {
    id: 1,
    scope: 'system',
    scopeId: 0,
    slug: 'workspace',
    title: '工作区',
    body: '仓库在 ~/workspace/enterprise，先看 [[system/tool-contracts]]。',
    status: 'active',
    source: 'seed',
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

const systemNote = makeNote({})
const toolContractsNote = makeNote({
  id: 5,
  slug: 'tool-contracts',
  title: '工具契约',
  body: '先 nacos_list 再查询。',
})
const roleNote = makeNote({ id: 2, scope: 'role', scopeId: 7, slug: 'ops', title: '运维经验' })
const projectNote = makeNote({
  id: 3,
  scope: 'project',
  scopeId: 5,
  slug: 'flow',
  title: '项目流程',
  body: '先跑 E2E。',
})
const userNote = makeNote({ id: 4, scope: 'user', scopeId: 2, slug: 'prefs', title: '回复偏好' })

const role: RoleWithCapabilities = {
  id: 7,
  parentId: null,
  name: '运维',
  kind: 'category',
  approverRoleId: null,
  capabilities: {},
}

const project: ProjectSummary = {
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
}

const pendingProposal: ContextProposal = {
  id: 9,
  scope: 'user',
  scopeId: 2,
  slug: 'prefs',
  title: '默认中文回答',
  body: '总是用中文回答。',
  rationale: '3 次跨 2 个会话',
  evidence: { occurrences: 3, sessions: 2 },
  status: 'pending',
  createdBy: 'nightly',
  createdAt: NOW,
  reviewedBy: null,
  reviewedAt: null,
}

let wrapper: VueWrapper | null = null

beforeEach(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = ResizeObserverStub
  }
  vi.mocked(api.listContextNotes).mockResolvedValue({
    notes: [systemNote, toolContractsNote, roleNote, projectNote, userNote],
  })
  vi.mocked(api.listRoles).mockResolvedValue({ roles: [role] })
  vi.mocked(api.listProjects).mockResolvedValue({ projects: [project] })
  vi.mocked(api.listUsers).mockResolvedValue({
    users: [
      {
        id: 2,
        username: 'bob',
        displayName: 'Bob',
        roleId: 7,
        status: 'active',
        mustChangePassword: false,
        roleName: '运维',
        lastLoginAt: null,
      },
    ],
  })
  vi.mocked(api.listContextProposals).mockResolvedValue({ proposals: [pendingProposal] })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.clearAllMocks()
})

async function mountPage(): Promise<VueWrapper> {
  wrapper = mount(ContextAdminPage, { global: { plugins: [ElementPlus] } })
  await flushPromises()
  return wrapper
}

describe('ContextAdminPage', () => {
  it('loads every scope and renders the system note with its links', async () => {
    const page = await mountPage()

    expect(api.listContextNotes).toHaveBeenCalled()
    expect(page.findAllComponents(ContextNotesPanel)).toHaveLength(4)
    expect(page.text()).toContain('工作区')
    expect(page.text()).toContain('运维经验')
    expect(page.text()).toContain('项目流程')
    expect(page.text()).toContain('回复偏好')
    // 已知目标渲染为可点击链接，未知/非法链接保持纯文本。
    const links = page.findAll('button.context-preview__link')
    expect(links.map((link) => link.text())).toContain('system/tool-contracts')
  })

  it('creates a system note through the dialog', async () => {
    const page = await mountPage()
    vi.mocked(api.createContextNote).mockResolvedValue({ note: systemNote })

    page.findComponent(ContextNoteDialog).vm.$emit('submit', {
      slug: 'new-note',
      title: '新笔记',
      body: '正文',
    })
    await flushPromises()

    expect(api.createContextNote).toHaveBeenCalledWith({
      scope: 'system',
      scopeId: 0,
      slug: 'new-note',
      title: '新笔记',
      body: '正文',
    })
    // 保存后会重新拉取列表。
    expect(vi.mocked(api.listContextNotes).mock.calls.length).toBeGreaterThan(1)
  })

  it('follows a cross-scope [[id]] link to the matching tab and note', async () => {
    const page = await mountPage()
    const panels = page.findAllComponents(ContextNotesPanel)

    panels[0]!.vm.$emit('open-id', 'project/5/flow')
    await flushPromises()

    expect(page.findComponent(ElTabs).props('modelValue')).toBe('project')
    expect(page.findAllComponents(ContextNotesPanel)[2]!.props('focusId')).toBe(3)
  })

  it('archives a note after confirmation', async () => {
    vi.mocked(ElMessageBox.confirm).mockResolvedValue('confirm' as never)
    vi.mocked(api.deleteContextNote).mockResolvedValue(undefined)
    const page = await mountPage()

    page.findAllComponents(ContextNotesPanel)[0]!.vm.$emit('archive', systemNote)
    await flushPromises()

    expect(api.deleteContextNote).toHaveBeenCalledWith(1)
  })

  it('applies a pending proposal and refreshes notes', async () => {
    vi.mocked(ElMessageBox.confirm).mockResolvedValue('confirm' as never)
    vi.mocked(api.applyContextProposal).mockResolvedValue({
      proposal: { ...pendingProposal, status: 'applied' },
      note: userNote,
    })
    const page = await mountPage()

    page.findComponent(ContextProposalsPanel).vm.$emit('apply', pendingProposal)
    await flushPromises()

    expect(api.applyContextProposal).toHaveBeenCalledWith(9)
    expect(vi.mocked(api.listContextProposals).mock.calls.length).toBeGreaterThan(1)
  })

  it('runs lint and shows the findings', async () => {
    vi.mocked(api.lintContext).mockResolvedValue({
      findings: [
        {
          kind: 'broken_link',
          noteId: 1,
          id: 'system/workspace',
          detail: '指向不存在的笔记 system/missing',
        },
      ],
    })
    const page = await mountPage()

    const lintButton = page.findAll('button').find((button) => button.text() === '运行检查')
    expect(lintButton).toBeDefined()
    await lintButton!.trigger('click')
    await flushPromises()

    expect(page.text()).toContain('检查发现 1 个问题')
    expect(page.text()).toContain('system/missing')
  })

  it('exports a snapshot and shows the target directory', async () => {
    vi.mocked(api.exportContextSnapshot).mockResolvedValue({
      dir: '/data/context-export',
      notes: 4,
      files: 6,
      generatedAt: NOW,
    })
    const page = await mountPage()

    const exportButton = page.findAll('button').find((button) => button.text() === '导出快照')
    await exportButton!.trigger('click')
    await flushPromises()

    expect(page.text()).toContain('/data/context-export')
    expect(page.text()).toContain('4 条笔记 / 6 个文件')
  })
})
