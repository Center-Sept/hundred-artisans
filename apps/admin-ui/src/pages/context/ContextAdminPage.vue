<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  ElAlert,
  ElButton,
  ElDialog,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElSelect,
  ElSkeleton,
  ElTabPane,
  ElTabs,
} from 'element-plus'
import type {
  ContextLintFinding,
  ContextNote,
  ContextNoteRevision,
  ContextProposal,
  ContextProposalStatus,
  ContextScope,
  RoleWithCapabilities,
} from '@hundred-artisans/shared'
import type { ContextExportResult, UserListItem } from '../../api'
import { api, ApiError } from '../../api'
import ContextNoteDialog from './ContextNoteDialog.vue'
import ContextNotesPanel from './ContextNotesPanel.vue'
import ContextProposalsPanel from './ContextProposalsPanel.vue'
import { LINT_KIND_LABELS, noteStableId, SCOPE_LABELS } from './context-ui'

/**
 * 管理台的「上下文」页：按系统 / 角色 / 项目 / 用户四个作用域浏览与编辑笔记，
 * 审批用户/项目层的夜间提议，运行 lint 与导出 Obsidian 快照。
 *
 * 写入权限全部在网关侧判定；本页只对 admin 路由可见。笔记预览是纯文本，
 * 链接只能跳到本页内的笔记，不解析 HTML、不打开外部地址。
 */
type AdminTab = ContextScope | 'proposals'

const activeTab = ref<AdminTab>('system')
const notes = ref<ContextNote[]>([])
const roles = ref<RoleWithCapabilities[]>([])
const projects = ref<{ id: number; name: string }[]>([])
const users = ref<UserListItem[]>([])
const proposals = ref<ContextProposal[]>([])
const proposalStatus = ref<ContextProposalStatus | 'all'>('pending')
const loading = ref(true)
const error = ref<string | null>(null)

const selectedRoleId = ref<number | null>(null)
const selectedProjectId = ref<number | null>(null)
const selectedUserId = ref<number | null>(null)
const focusId = ref<number | null>(null)

const findings = ref<ContextLintFinding[] | null>(null)
const linting = ref(false)
const exporting = ref(false)
const exportResult = ref<ContextExportResult | null>(null)

const dialogVisible = ref(false)
const editingNote = ref<ContextNote | null>(null)
const saving = ref(false)

const historyVisible = ref(false)
const historyNote = ref<ContextNote | null>(null)
const revisions = ref<ContextNoteRevision[]>([])
const revisionsLoading = ref(false)
const reverting = ref(false)

function normalizeTab(value: unknown): AdminTab {
  return value === 'role' || value === 'project' || value === 'user' || value === 'proposals'
    ? value
    : 'system'
}

function onTabChange(name: string | number): void {
  activeTab.value = normalizeTab(name)
}

function sorted(list: ContextNote[]): ContextNote[] {
  return [...list].sort((left, right) => left.slug.localeCompare(right.slug))
}

const systemNotes = computed(() => sorted(notes.value.filter((note) => note.scope === 'system')))
const roleNotes = computed(() =>
  sorted(
    notes.value.filter(
      (note) => note.scope === 'role' && note.scopeId === selectedRoleId.value,
    ),
  ),
)
const projectNotes = computed(() =>
  sorted(
    notes.value.filter(
      (note) => note.scope === 'project' && note.scopeId === selectedProjectId.value,
    ),
  ),
)
const userNotes = computed(() =>
  sorted(
    notes.value.filter((note) => note.scope === 'user' && note.scopeId === selectedUserId.value),
  ),
)

/** 链接可跳转的范围 = 当前加载的全部活跃笔记。 */
const knownIds = computed(() => notes.value.map((note) => noteStableId(note)))

const subjectNames = computed(() => {
  const names: Record<string, string> = {}
  for (const user of users.value) {
    names[`user:${user.id}`] = user.displayName === '' ? user.username : user.displayName
  }
  for (const project of projects.value) {
    names[`project:${project.id}`] = project.name
  }
  return names
})

/** 当前 tab 对应的新建目标；角色/项目/用户未选中对象时不可新建。 */
const editorScope = computed<{ scope: ContextScope; scopeId: number; label: string } | null>(() => {
  switch (activeTab.value) {
    case 'system':
      return { scope: 'system', scopeId: 0, label: '系统' }
    case 'role':
      return selectedRoleId.value === null
        ? null
        : { scope: 'role', scopeId: selectedRoleId.value, label: '角色' }
    case 'project':
      return selectedProjectId.value === null
        ? null
        : { scope: 'project', scopeId: selectedProjectId.value, label: '项目' }
    case 'user':
      return selectedUserId.value === null
        ? null
        : { scope: 'user', scopeId: selectedUserId.value, label: '用户' }
    default:
      return null
  }
})

function toastError(caught: unknown, fallback: string): void {
  if (caught instanceof ApiError) {
    const messages: Record<string, string> = {
      note_exists: '同一作用域下 slug 已存在',
      note_not_found: '笔记已不存在',
      revision_not_found: '该版本不存在',
      proposal_not_found: '提议已不存在',
      proposal_decided: '提议已处理',
      invalid_slug: 'slug 不合法',
      invalid_title: '标题不合法',
      invalid_body: '正文超过长度限制',
      invalid_scope: '作用域不合法',
      invalid_scope_id: '作用域对象不存在',
      forbidden: '没有权限执行该操作',
    }
    ElMessage.error(messages[caught.code] ?? fallback)
    return
  }
  ElMessage.error(fallback)
}

async function load(): Promise<void> {
  loading.value = true
  error.value = null
  try {
    const [noteResult, roleResult, projectResult, userResult, proposalResult] = await Promise.all([
      api.listContextNotes(),
      api.listRoles(),
      api.listProjects(),
      api.listUsers(),
      api.listContextProposals({
        ...(proposalStatus.value === 'all' ? {} : { status: proposalStatus.value }),
      }),
    ])
    notes.value = noteResult.notes
    roles.value = roleResult.roles
    projects.value = projectResult.projects.map((project) => ({
      id: project.id,
      name: project.name,
    }))
    users.value = userResult.users
    proposals.value = proposalResult.proposals
    if (selectedRoleId.value === null && roles.value.length > 0) {
      selectedRoleId.value = roles.value[0]!.id
    }
    if (selectedProjectId.value === null && projects.value.length > 0) {
      selectedProjectId.value = projects.value[0]!.id
    }
    if (selectedUserId.value === null && users.value.length > 0) {
      selectedUserId.value = users.value[0]!.id
    }
  } catch {
    error.value = '上下文数据加载失败，请检查网络后重试'
  } finally {
    loading.value = false
  }
}

async function reloadNotes(): Promise<void> {
  try {
    notes.value = (await api.listContextNotes()).notes
  } catch {
    ElMessage.error('刷新笔记列表失败')
  }
}

async function reloadProposals(): Promise<void> {
  try {
    proposals.value = (
      await api.listContextProposals({
        ...(proposalStatus.value === 'all' ? {} : { status: proposalStatus.value }),
      })
    ).proposals
  } catch {
    ElMessage.error('刷新提议列表失败')
  }
}

/** 点击笔记内的 [[id]]：切到目标笔记所在 tab 并选中它。 */
function openNoteId(id: string): void {
  const target = notes.value.find((note) => noteStableId(note) === id)
  if (target === undefined) return
  activeTab.value = target.scope
  if (target.scope === 'role') selectedRoleId.value = target.scopeId
  if (target.scope === 'project') selectedProjectId.value = target.scopeId
  if (target.scope === 'user') selectedUserId.value = target.scopeId
  focusId.value = target.id
}

function startCreate(): void {
  editingNote.value = null
  dialogVisible.value = true
}

function startEdit(note: ContextNote): void {
  editingNote.value = note
  dialogVisible.value = true
}

async function saveNote(payload: { slug: string; title: string; body: string }): Promise<void> {
  if (saving.value) return
  const current = editingNote.value
  saving.value = true
  try {
    if (current === null) {
      const target = editorScope.value
      if (target === null) return
      const created = await api.createContextNote({
        scope: target.scope,
        scopeId: target.scopeId,
        ...payload,
      })
      focusId.value = created.note.id
      ElMessage.success('已创建笔记')
    } else {
      await api.updateContextNote(current.id, { title: payload.title, body: payload.body })
      ElMessage.success('已保存')
    }
    dialogVisible.value = false
    await reloadNotes()
  } catch (caught) {
    toastError(caught, '保存失败，请稍后重试')
  } finally {
    saving.value = false
  }
}

async function archiveNote(note: ContextNote): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `归档「${note.title}」后不再参与上下文合成；历史版本仍保留。`,
      '归档笔记',
      { type: 'warning', confirmButtonText: '归档', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await api.deleteContextNote(note.id)
    ElMessage.success('已归档')
    await reloadNotes()
  } catch (caught) {
    toastError(caught, '归档失败，请稍后重试')
  }
}

async function openHistory(note: ContextNote): Promise<void> {
  historyNote.value = note
  historyVisible.value = true
  revisionsLoading.value = true
  revisions.value = []
  try {
    revisions.value = (await api.listContextNoteRevisions(note.id)).revisions
  } catch {
    ElMessage.error('版本历史加载失败')
  } finally {
    revisionsLoading.value = false
  }
}

async function revertTo(revision: ContextNoteRevision): Promise<void> {
  const note = historyNote.value
  if (note === null || reverting.value) return
  try {
    await ElMessageBox.confirm(
      `把「${note.title}」回滚到 v${revision.version}？回滚会写入一个新版本，历史不丢。`,
      '回滚版本',
      { type: 'warning', confirmButtonText: '回滚', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  reverting.value = true
  try {
    await api.revertContextNote(note.id, revision.version)
    ElMessage.success(`已回滚到 v${revision.version}`)
    historyVisible.value = false
    await reloadNotes()
  } catch (caught) {
    toastError(caught, '回滚失败，请稍后重试')
  } finally {
    reverting.value = false
  }
}

async function changeProposalStatus(): Promise<void> {
  await reloadProposals()
}

async function applyProposal(proposal: ContextProposal): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `采纳后会把提议内容写入${SCOPE_LABELS[proposal.scope]}笔记「${proposal.title}」。`,
      '采纳提议',
      { type: 'info', confirmButtonText: '采纳', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await api.applyContextProposal(proposal.id)
    ElMessage.success('已采纳并写入笔记')
    await Promise.all([reloadNotes(), reloadProposals()])
  } catch (caught) {
    toastError(caught, '采纳失败，请稍后重试')
  }
}

async function rejectProposal(proposal: ContextProposal): Promise<void> {
  try {
    await ElMessageBox.confirm(`拒绝提议「${proposal.title}」？记录会保留。`, '拒绝提议', {
      type: 'warning',
      confirmButtonText: '拒绝',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  try {
    await api.rejectContextProposal(proposal.id)
    ElMessage.success('已拒绝')
    await reloadProposals()
  } catch (caught) {
    toastError(caught, '拒绝失败，请稍后重试')
  }
}

async function runLint(): Promise<void> {
  if (linting.value) return
  linting.value = true
  try {
    findings.value = (await api.lintContext()).findings
    if (findings.value.length === 0) ElMessage.success('检查通过，未发现问题')
  } catch {
    ElMessage.error('检查失败，请稍后重试')
  } finally {
    linting.value = false
  }
}

async function exportSnapshot(): Promise<void> {
  if (exporting.value) return
  exporting.value = true
  try {
    exportResult.value = await api.exportContextSnapshot()
    ElMessage.success(`已导出 ${exportResult.value.files} 个文件`)
  } catch {
    ElMessage.error('导出失败，请稍后重试')
  } finally {
    exporting.value = false
  }
}

void load()
</script>

<template>
  <section class="context-page">
    <header class="context-page__header">
      <div>
        <h1 class="context-page__title">上下文管理</h1>
        <p class="context-page__hint">
          按系统 / 角色 / 项目 / 用户四层维护笔记；容器在下次访问时读取新上下文。
          用 [[system/workspace]] 或 [[id|显示名]] 建立双向链接。
        </p>
      </div>
      <div class="context-page__actions">
        <ElButton size="small" :loading="linting" @click="runLint">运行检查</ElButton>
        <ElButton size="small" :loading="exporting" @click="exportSnapshot">导出快照</ElButton>
        <ElButton size="small" type="primary" plain :loading="loading" @click="load">刷新</ElButton>
      </div>
    </header>

    <ElAlert
      v-if="exportResult !== null"
      class="context-page__alert"
      type="success"
      :closable="true"
      show-icon
      :title="`快照已导出：${exportResult.notes} 条笔记 / ${exportResult.files} 个文件`"
      @close="exportResult = null"
    >
      <p class="context-page__alert-detail">
        容器内目录：{{ exportResult.dir }} · 生成于 {{ exportResult.generatedAt }}
      </p>
    </ElAlert>

    <ElAlert
      v-if="findings !== null"
      class="context-page__alert"
      :type="findings.length === 0 ? 'success' : 'warning'"
      :closable="true"
      show-icon
      :title="findings.length === 0 ? '检查通过' : `检查发现 ${findings.length} 个问题`"
      @close="findings = null"
    >
      <ul v-if="findings.length > 0" class="context-page__findings">
        <li v-for="finding in findings" :key="`${finding.kind}:${finding.id}`">
          {{ LINT_KIND_LABELS[finding.kind] ?? finding.kind }} · {{ finding.id }} ·
          {{ finding.detail }}
        </li>
      </ul>
    </ElAlert>

    <ElAlert
      v-if="error !== null"
      class="context-page__alert"
      :title="error"
      type="warning"
      :closable="false"
      show-icon
    >
      <ElButton size="small" type="primary" @click="load">重新加载</ElButton>
    </ElAlert>

    <div v-if="loading" class="context-page__state">
      <ElSkeleton :rows="6" animated />
    </div>

    <ElTabs v-else :model-value="activeTab" class="context-tabs" @tab-change="onTabChange">
      <ElTabPane label="系统" name="system">
        <ContextNotesPanel
          title="系统笔记"
          :notes="systemNotes"
          :loading="false"
          can-write
          can-see-history
          :known-ids="knownIds"
          :focus-id="focusId"
          empty-text="系统层还没有笔记"
          @create="startCreate"
          @edit="startEdit"
          @archive="archiveNote"
          @history="openHistory"
          @open-id="openNoteId"
        />
      </ElTabPane>

      <ElTabPane label="角色" name="role">
        <div class="context-scope-select">
          <span class="context-scope-select__label">角色</span>
          <ElSelect
            v-model="selectedRoleId"
            size="small"
            placeholder="选择角色"
            class="context-scope-select__select"
          >
            <ElOption
              v-for="role in roles"
              :key="role.id"
              :label="role.name"
              :value="role.id"
            />
          </ElSelect>
        </div>
        <ContextNotesPanel
          title="角色笔记（沿继承链生效）"
          :notes="roleNotes"
          :loading="false"
          :can-write="selectedRoleId !== null"
          can-see-history
          :known-ids="knownIds"
          :focus-id="focusId"
          empty-text="该角色还没有笔记"
          @create="startCreate"
          @edit="startEdit"
          @archive="archiveNote"
          @history="openHistory"
          @open-id="openNoteId"
        />
      </ElTabPane>

      <ElTabPane label="项目" name="project">
        <div class="context-scope-select">
          <span class="context-scope-select__label">项目</span>
          <ElSelect
            v-model="selectedProjectId"
            size="small"
            placeholder="选择项目"
            class="context-scope-select__select"
          >
            <ElOption
              v-for="project in projects"
              :key="project.id"
              :label="project.name"
              :value="project.id"
            />
          </ElSelect>
        </div>
        <ContextNotesPanel
          title="项目笔记（项目成员可见）"
          :notes="projectNotes"
          :loading="false"
          :can-write="selectedProjectId !== null"
          can-see-history
          :known-ids="knownIds"
          :focus-id="focusId"
          empty-text="该项目还没有笔记"
          @create="startCreate"
          @edit="startEdit"
          @archive="archiveNote"
          @history="openHistory"
          @open-id="openNoteId"
        />
      </ElTabPane>

      <ElTabPane label="用户" name="user">
        <div class="context-scope-select">
          <span class="context-scope-select__label">用户</span>
          <ElSelect
            v-model="selectedUserId"
            size="small"
            filterable
            placeholder="选择用户"
            class="context-scope-select__select"
          >
            <ElOption
              v-for="user in users"
              :key="user.id"
              :label="`${user.displayName}（${user.username}）`"
              :value="user.id"
            />
          </ElSelect>
        </div>
        <ContextNotesPanel
          title="用户笔记（仅本人生效）"
          :notes="userNotes"
          :loading="false"
          :can-write="selectedUserId !== null"
          can-see-history
          :known-ids="knownIds"
          :focus-id="focusId"
          empty-text="该用户还没有笔记"
          @create="startCreate"
          @edit="startEdit"
          @archive="archiveNote"
          @history="openHistory"
          @open-id="openNoteId"
        />
      </ElTabPane>

      <ElTabPane label="提议" name="proposals">
        <div class="context-scope-select">
          <span class="context-scope-select__label">状态</span>
          <ElSelect
            v-model="proposalStatus"
            size="small"
            class="context-scope-select__select"
            @change="changeProposalStatus"
          >
            <ElOption label="待确认" value="pending" />
            <ElOption label="已采纳" value="applied" />
            <ElOption label="已拒绝" value="rejected" />
            <ElOption label="全部" value="all" />
          </ElSelect>
        </div>
        <ContextProposalsPanel
          :proposals="proposals"
          can-review
          :known-ids="knownIds"
          :subject-names="subjectNames"
          :empty-text="proposalStatus === 'pending' ? '没有待确认的提议' : '没有匹配的提议'"
          @apply="applyProposal"
          @reject="rejectProposal"
          @open-id="openNoteId"
        />
      </ElTabPane>
    </ElTabs>

    <ContextNoteDialog
      v-model="dialogVisible"
      :note="editingNote"
      :scope-label="editingNote === null ? (editorScope?.label ?? '') : SCOPE_LABELS[editingNote.scope]"
      :saving="saving"
      @submit="saveNote"
    />

    <ElDialog
      v-model="historyVisible"
      :title="historyNote === null ? '版本历史' : `版本历史 · ${historyNote.title}`"
      width="640px"
    >
      <ElSkeleton v-if="revisionsLoading" :rows="4" animated />
      <p v-else-if="revisions.length === 0" class="context-history__empty">
        还没有历史版本（当前即第一个版本）。
      </p>
      <ul v-else class="context-history__list">
        <li v-for="revision in revisions" :key="revision.id" class="context-history__item">
          <div class="context-history__head">
            <strong>v{{ revision.version }}</strong>
            <span class="context-history__meta">
              {{ revision.source }} · {{ revision.createdAt.slice(0, 16).replace('T', ' ') }}
            </span>
            <ElButton size="small" :loading="reverting" @click="revertTo(revision)">
              回滚到该版本
            </ElButton>
          </div>
          <pre class="context-history__body">{{ revision.body }}</pre>
        </li>
      </ul>
    </ElDialog>
  </section>
</template>

<style scoped>
.context-page {
  padding: 24px;
  max-width: 1180px;
  margin: 0 auto;
}

.context-page__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  margin-bottom: 14px;
}

.context-page__title {
  margin: 0 0 6px;
  font-size: 22px;
  font-weight: 650;
}

.context-page__hint {
  margin: 0;
  max-width: 720px;
  color: var(--ha-text-secondary);
  font-size: 13px;
}

.context-page__actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.context-page__alert {
  margin-bottom: 12px;
}

.context-page__alert-detail {
  margin: 4px 0 0;
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  font-size: 12px;
}

.context-page__findings {
  margin: 4px 0 0;
  padding-left: 18px;
  font-size: 12px;
}

.context-page__state {
  padding: 24px;
}

.context-tabs {
  padding: 4px 18px 18px;
  border: 1px solid var(--ha-border);
  border-radius: 10px;
  background: var(--ha-panel);
}

.context-scope-select {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 0 2px;
}

.context-scope-select__label {
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.context-scope-select__select {
  width: 220px;
}

.context-history__empty {
  color: var(--ha-text-secondary);
  font-size: 13px;
}

.context-history__list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-height: 460px;
  overflow: auto;
}

.context-history__item {
  padding: 10px 12px;
  border: 1px solid var(--ha-border);
  border-radius: 8px;
}

.context-history__head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
}

.context-history__meta {
  color: var(--ha-text-secondary);
  font-size: 12px;
  flex: 1;
}

.context-history__body {
  margin: 0;
  max-height: 160px;
  overflow: auto;
  color: var(--ha-text);
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
}

@media (max-width: 760px) {
  .context-page {
    padding: 16px;
  }

  .context-page__header {
    flex-direction: column;
    gap: 12px;
  }

  .context-page__actions {
    width: 100%;
    flex-wrap: wrap;
  }
}
</style>
