<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  ElAlert,
  ElButton,
  ElMessage,
  ElMessageBox,
  ElProgress,
  ElSkeleton,
  ElTag,
} from 'element-plus'
import type { ContextNote, ContextProposal, EffectiveContext } from '@hundred-artisans/shared'
import { api, ApiError } from '../../api'
import { currentUser } from '../../session'
import ContextNoteDialog from './ContextNoteDialog.vue'
import ContextNotesPanel from './ContextNotesPanel.vue'
import ContextProposalsPanel from './ContextProposalsPanel.vue'
import { noteStableId } from './context-ui'

/**
 * 「我的上下文」：当前用户合成后的生效上下文、自己的笔记与待确认提议。
 * 用户只能编辑 user 作用域的笔记（网关侧限定），系统/角色/项目笔记在这里
 * 只作为合成结果的一部分可见。
 */
const effective = ref<EffectiveContext | null>(null)
const notes = ref<ContextNote[]>([])
const proposals = ref<ContextProposal[]>([])
const loading = ref(true)
const error = ref<string | null>(null)

const dialogVisible = ref(false)
const editingNote = ref<ContextNote | null>(null)
const saving = ref(false)

const knownIds = computed(() => notes.value.map((note) => noteStableId(note)))

const budgetPercent = computed(() => {
  const current = effective.value
  if (current === null || current.budget <= 0) return 0
  return Math.min(100, Math.round((current.chars / current.budget) * 100))
})

const backlinkRows = computed(() => {
  const graph = effective.value?.graph
  if (graph === undefined) return []
  return Object.entries(graph.backlinks)
    .filter(([, sources]) => sources.length > 0)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, sources]) => ({ id, sources }))
})

const pendingProposals = computed(() =>
  proposals.value.filter((proposal) => proposal.status === 'pending'),
)

const subjectNames = computed(() => {
  const user = currentUser.value
  if (user === null) return {}
  return { [`user:${user.id}`]: '我' }
})

function toastError(caught: unknown, fallback: string): void {
  if (caught instanceof ApiError) {
    const messages: Record<string, string> = {
      note_exists: '已有同名 slug 的笔记',
      note_not_found: '笔记已不存在',
      proposal_decided: '提议已处理',
      invalid_slug: 'slug 不合法',
      invalid_title: '标题不合法',
      invalid_body: '正文超过长度限制',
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
    const result = await api.getMyContext()
    effective.value = result.effective
    notes.value = result.notes
    proposals.value = result.proposals
  } catch {
    error.value = '我的上下文加载失败，请检查网络后重试'
  } finally {
    loading.value = false
  }
}

void load()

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
      await api.createMyContextNote(payload)
      ElMessage.success('已创建笔记；新会话或容器重建后生效')
    } else {
      await api.updateMyContextNote(current.id, { title: payload.title, body: payload.body })
      ElMessage.success('已保存；新会话或容器重建后生效')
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
    await ElMessageBox.confirm(`归档「${note.title}」后不再进入你的生效上下文。`, '归档笔记', {
      type: 'warning',
      confirmButtonText: '归档',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  try {
    await api.deleteMyContextNote(note.id)
    ElMessage.success('已归档')
    await load()
  } catch (caught) {
    toastError(caught, '归档失败，请稍后重试')
  }
}

async function applyProposal(proposal: ContextProposal): Promise<void> {
  try {
    await ElMessageBox.confirm(`采纳「${proposal.title}」后会把内容写入你的笔记。`, '采纳提议', {
      type: 'info',
      confirmButtonText: '采纳',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  try {
    await api.applyMyContextProposal(proposal.id)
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
    await api.rejectMyContextProposal(proposal.id)
    ElMessage.success('已拒绝')
    await load()
  } catch (caught) {
    toastError(caught, '拒绝失败，请稍后重试')
  }
}
</script>

<template>
  <section class="my-context">
    <header class="my-context__header">
      <div>
        <h1 class="my-context__title">我的上下文</h1>
        <p class="my-context__hint">
          系统、角色与项目笔记由管理员维护；你的笔记只影响你本人。改动会在新会话或容器
          重建后进入智能体的起始上下文。
        </p>
      </div>
      <ElButton size="small" type="primary" plain :loading="loading" @click="load">
        刷新
      </ElButton>
    </header>

    <ElAlert
      v-if="error !== null"
      class="my-context__alert"
      :title="error"
      type="warning"
      :closable="false"
      show-icon
    >
      <ElButton size="small" type="primary" @click="load">重新加载</ElButton>
    </ElAlert>

    <div v-if="loading" class="my-context__state">
      <ElSkeleton :rows="6" animated />
    </div>

    <template v-else-if="effective !== null">
      <section class="my-context__card">
        <div class="my-context__card-head">
          <h2 class="my-context__section-title">生效上下文</h2>
          <div class="my-context__budget">
            <span class="my-context__budget-text">
              {{ effective.chars }} / {{ effective.budget }} 字符
            </span>
            <ElProgress
              class="my-context__budget-bar"
              :percentage="budgetPercent"
              :stroke-width="8"
              :show-text="false"
            />
          </div>
        </div>

        <p class="my-context__meta">
          纳入 {{ effective.notes.length }} 条笔记
          <template v-if="effective.omitted.length > 0">
            · 因预算省略 {{ effective.omitted.length }} 条（{{ effective.omitted.join('、') }}）
          </template>
        </p>

        <pre v-if="effective.markdown !== ''" class="my-context__markdown">{{ effective.markdown }}</pre>
        <p v-else class="my-context__empty">
          当前没有可纳入的上下文笔记。可以新建一条自己的笔记，或等管理员配置系统层。
        </p>

        <div v-if="backlinkRows.length > 0" class="my-context__backlinks">
          <h3 class="my-context__subtitle">反向链接</h3>
          <ul>
            <li v-for="row in backlinkRows" :key="row.id">
              <span class="my-context__backlink-id">{{ row.id }}</span>
              <ElTag
                v-for="source in row.sources"
                :key="source"
                size="small"
                type="info"
                class="my-context__backlink-tag"
              >{{ source }}</ElTag>
            </li>
          </ul>
        </div>
      </section>

      <section class="my-context__card">
        <ContextNotesPanel
          title="我的笔记"
          :notes="notes"
          :loading="false"
          can-write
          :known-ids="knownIds"
          empty-text="还没有自己的笔记"
          @create="startCreate"
          @edit="startEdit"
          @archive="archiveNote"
        />
      </section>

      <section class="my-context__card">
        <h2 class="my-context__section-title">待确认提议</h2>
        <p class="my-context__meta">
          夜间复盘只生成建议；采纳后才写入你的笔记。
        </p>
        <ContextProposalsPanel
          :proposals="pendingProposals"
          can-review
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
      scope-label="用户"
      :saving="saving"
      @submit="saveNote"
    />
  </section>
</template>

<style scoped>
.my-context {
  padding: 24px;
  max-width: 1180px;
  margin: 0 auto;
}

.my-context__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  margin-bottom: 14px;
}

.my-context__title {
  margin: 0 0 6px;
  font-size: 22px;
  font-weight: 650;
}

.my-context__hint {
  margin: 0;
  max-width: 720px;
  color: var(--ha-text-secondary);
  font-size: 13px;
}

.my-context__alert {
  margin-bottom: 12px;
}

.my-context__state {
  padding: 24px;
}

.my-context__card {
  margin-bottom: 16px;
  padding: 16px 18px;
  border: 1px solid var(--ha-border);
  border-radius: 10px;
  background: var(--ha-panel);
}

.my-context__card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
}

.my-context__section-title {
  margin: 0 0 6px;
  font-size: 15px;
  font-weight: 600;
}

.my-context__budget {
  min-width: 220px;
}

.my-context__budget-text {
  display: block;
  margin-bottom: 4px;
  color: var(--ha-text-secondary);
  font-size: 12px;
  text-align: right;
}

.my-context__meta {
  margin: 0 0 10px;
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.my-context__markdown {
  margin: 0;
  padding: 12px 14px;
  max-height: 420px;
  overflow: auto;
  border: 1px solid var(--ha-border);
  border-radius: 8px;
  background: #fbfcfe;
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  font-size: 13px;
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
}

.my-context__empty {
  margin: 0;
  color: var(--ha-text-secondary);
  font-size: 13px;
}

.my-context__backlinks {
  margin-top: 12px;
}

.my-context__subtitle {
  margin: 0 0 6px;
  font-size: 13px;
  font-weight: 600;
}

.my-context__backlinks ul {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.my-context__backlink-id {
  margin-right: 8px;
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  font-size: 12px;
}

.my-context__backlink-tag {
  margin-right: 4px;
}

@media (max-width: 760px) {
  .my-context {
    padding: 16px;
  }

  .my-context__header {
    flex-direction: column;
    gap: 12px;
  }

  .my-context__card-head {
    flex-direction: column;
  }

  .my-context__budget {
    width: 100%;
  }

  .my-context__budget-text {
    text-align: left;
  }
}
</style>
