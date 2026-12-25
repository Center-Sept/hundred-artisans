<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElAlert, ElButton, ElMessage, ElMessageBox, ElSkeleton } from 'element-plus'
import type { ContextNote, ContextProposal, ProjectDetail } from '@hundred-artisans/shared'
import { api, ApiError } from '../../api'
import ContextNoteDialog from '../context/ContextNoteDialog.vue'
import ContextNotesPanel from '../context/ContextNotesPanel.vue'
import ContextProposalsPanel from '../context/ContextProposalsPanel.vue'
import { noteStableId } from '../context/context-ui'

/**
 * 项目详情页的「上下文」tab：项目成员只读，负责人/管理员可编辑并审批提议。
 * 项目笔记会叠加到每个项目成员的生效上下文中（同 slug 覆盖上层）。
 */
const props = defineProps<{ project: ProjectDetail }>()

const notes = ref<ContextNote[]>([])
const proposals = ref<ContextProposal[]>([])
const canEdit = ref(false)
const loading = ref(true)
const error = ref<string | null>(null)

const dialogVisible = ref(false)
const editingNote = ref<ContextNote | null>(null)
const saving = ref(false)

const knownIds = computed(() => notes.value.map((note) => noteStableId(note)))
const subjectNames = computed(() => ({ [`project:${props.project.id}`]: props.project.name }))

let loadSeq = 0

async function load(): Promise<void> {
  const seq = ++loadSeq
  loading.value = true
  error.value = null
  try {
    const result = await api.getProjectContext(props.project.id)
    if (seq !== loadSeq) return
    notes.value = result.notes
    proposals.value = result.proposals
    canEdit.value = result.canEdit
  } catch (caught) {
    if (seq !== loadSeq) return
    error.value =
      caught instanceof ApiError && caught.status === 404
        ? '项目不存在，或你没有访问权限'
        : '项目上下文加载失败，请检查网络后重试'
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

watch(() => props.project.id, () => void load(), { immediate: true })

function toastError(caught: unknown, fallback: string): void {
  if (caught instanceof ApiError) {
    const messages: Record<string, string> = {
      note_exists: '该项目下 slug 已存在',
      note_not_found: '笔记已不存在',
      proposal_decided: '提议已处理',
      invalid_slug: 'slug 不合法',
      invalid_title: '标题不合法',
      invalid_body: '正文超过长度限制',
      forbidden: '只有项目负责人可以编辑',
    }
    ElMessage.error(messages[caught.code] ?? fallback)
    return
  }
  ElMessage.error(fallback)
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
  if (saving.value || !canEdit.value) return
  const current = editingNote.value
  saving.value = true
  try {
    if (current === null) {
      await api.createProjectContextNote(props.project.id, payload)
      ElMessage.success('已创建项目笔记')
    } else {
      await api.updateProjectContextNote(props.project.id, current.id, {
        title: payload.title,
        body: payload.body,
      })
      ElMessage.success('已保存')
    }
    dialogVisible.value = false
    await load()
  } catch (caught) {
    toastError(caught, '保存失败，请稍后重试')
  } finally {
    saving.value = false
  }
}

async function archiveNote(note: ContextNote): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `归档「${note.title}」后不再进入项目成员的上下文。`,
      '归档项目笔记',
      { type: 'warning', confirmButtonText: '归档', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await api.deleteProjectContextNote(props.project.id, note.id)
    ElMessage.success('已归档')
    await load()
  } catch (caught) {
    toastError(caught, '归档失败，请稍后重试')
  }
}

async function applyProposal(proposal: ContextProposal): Promise<void> {
  try {
    await ElMessageBox.confirm(`采纳「${proposal.title}」后会把内容写入项目笔记。`, '采纳提议', {
      type: 'info',
      confirmButtonText: '采纳',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  try {
    await api.applyProjectContextProposal(props.project.id, proposal.id)
    ElMessage.success('已采纳')
    await load()
  } catch (caught) {
    toastError(caught, '采纳失败，请稍后重试')
  }
}

async function rejectProposal(proposal: ContextProposal): Promise<void> {
  try {
    await ElMessageBox.confirm(`拒绝「${proposal.title}」？记录会保留。`, '拒绝提议', {
      type: 'warning',
      confirmButtonText: '拒绝',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  try {
    await api.rejectProjectContextProposal(props.project.id, proposal.id)
    ElMessage.success('已拒绝')
    await load()
  } catch (caught) {
    toastError(caught, '拒绝失败，请稍后重试')
  }
}
</script>

<template>
  <section class="project-context-tab">
    <ElAlert
      class="project-context-tab__note"
      type="info"
      title="项目笔记会叠加到每位项目成员的生效上下文中；成员只读，负责人可编辑与审批。"
      :closable="false"
      show-icon
    />

    <ElAlert
      v-if="!canEdit && !loading && error === null"
      class="project-context-tab__note"
      type="info"
      title="你是项目成员，可以查看笔记，但不能编辑或审批提议。"
      :closable="false"
      show-icon
    />

    <div v-if="loading" class="project-context-tab__state">
      <ElSkeleton :rows="5" animated />
    </div>

    <ElAlert
      v-else-if="error !== null"
      :title="error"
      type="warning"
      :closable="false"
      show-icon
    >
      <ElButton size="small" type="primary" @click="load">重试</ElButton>
    </ElAlert>

    <template v-else>
      <ContextNotesPanel
        title="项目笔记"
        :notes="notes"
        :loading="false"
        :can-write="canEdit"
        :known-ids="knownIds"
        empty-text="该项目还没有上下文笔记"
        @create="startCreate"
        @edit="startEdit"
        @archive="archiveNote"
      />

      <section class="project-context-tab__proposals">
        <h2 class="project-context-tab__title">待确认提议</h2>
        <ContextProposalsPanel
          :proposals="proposals.filter((proposal) => proposal.status === 'pending')"
          :can-review="canEdit"
          :known-ids="knownIds"
          :subject-names="subjectNames"
          empty-text="没有待确认的提议"
          @apply="applyProposal"
          @reject="rejectProposal"
        />
      </section>
    </template>

    <ContextNoteDialog
      v-model="dialogVisible"
      :note="editingNote"
      scope-label="项目"
      :saving="saving"
      @submit="saveNote"
    />
  </section>
</template>

<style scoped>
.project-context-tab {
  padding: 12px 4px 4px;
}

.project-context-tab__note {
  margin-bottom: 12px;
}

.project-context-tab__state {
  padding: 8px 0;
}

.project-context-tab__proposals {
  margin-top: 16px;
}

.project-context-tab__title {
  margin: 0 0 8px;
  font-size: 15px;
  font-weight: 600;
}
</style>
