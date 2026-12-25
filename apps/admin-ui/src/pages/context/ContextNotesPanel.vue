<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElButton, ElEmpty, ElSkeleton, ElTag } from 'element-plus'
import type { ContextNote } from '@hundred-artisans/shared'
import ContextNotePreview from './ContextNotePreview.vue'
import {
  formatDateTime,
  noteStableId,
  SOURCE_LABELS,
  SOURCE_TAGS,
  scopeLabel,
} from './context-ui'

/**
 * 一个作用域内的笔记浏览/编辑面板（系统、角色、项目、用户与「我的上下文」
 * 共用）。列表 + 纯文本预览 + 操作按钮；具体写接口由父页面通过事件决定。
 */
const props = withDefaults(
  defineProps<{
    title: string
    notes: ContextNote[]
    loading: boolean
    canWrite: boolean
    /** 管理台有版本历史接口；我的上下文/项目 tab 暂不提供。 */
    canSeeHistory?: boolean
    /** 可点击跳转的笔记稳定 id；不在其中的链接按纯文本渲染。 */
    knownIds?: string[]
    /** 跨 tab 跳转时由父页面指定要选中的笔记。 */
    focusId?: number | null
    emptyText?: string
  }>(),
  {
    canSeeHistory: false,
    knownIds: () => [],
    focusId: null,
    emptyText: '暂无笔记',
  },
)

const emit = defineEmits<{
  create: []
  edit: [note: ContextNote]
  archive: [note: ContextNote]
  history: [note: ContextNote]
  'open-id': [id: string]
}>()

const selectedId = ref<number | null>(null)

const selected = computed(() => {
  const current = props.notes.find((note) => note.id === selectedId.value)
  return current ?? null
})

watch(
  () => props.notes,
  (notes) => {
    if (notes.length === 0) {
      selectedId.value = null
      return
    }
    if (!notes.some((note) => note.id === selectedId.value)) {
      selectedId.value = notes[0]!.id
    }
  },
  { immediate: true },
)

watch(
  () => props.focusId,
  (id) => {
    if (id === null) return
    if (props.notes.some((note) => note.id === id)) selectedId.value = id
  },
  { immediate: true },
)

/** 页面内可直达的链接先在本面板内选中；跨作用域的交给父页面。 */
function openLink(id: string): void {
  const target = props.notes.find((note) => noteStableId(note) === id)
  if (target !== undefined) {
    selectedId.value = target.id
    return
  }
  emit('open-id', id)
}
</script>

<template>
  <section class="notes-panel">
    <header class="notes-panel__header">
      <h2 class="notes-panel__title">{{ title }}</h2>
      <ElButton v-if="canWrite" type="primary" size="small" @click="emit('create')">
        新建笔记
      </ElButton>
    </header>

    <div v-if="loading" class="notes-panel__state">
      <ElSkeleton :rows="4" animated />
    </div>

    <ElEmpty v-else-if="notes.length === 0" :description="emptyText" :image-size="60">
      <ElButton v-if="canWrite" size="small" @click="emit('create')">新建笔记</ElButton>
    </ElEmpty>

    <div v-else class="notes-panel__body">
      <ul class="notes-panel__list" aria-label="笔记列表">
        <li v-for="note in notes" :key="note.id">
          <button
            type="button"
            class="notes-panel__item"
            :class="{ 'notes-panel__item--active': note.id === selectedId }"
            @click="selectedId = note.id"
          >
            <span class="notes-panel__item-title">{{ note.title }}</span>
            <span class="notes-panel__item-meta">{{ note.slug }} · v{{ note.version }}</span>
            <ElTag :type="SOURCE_TAGS[note.source]" size="small">
              {{ SOURCE_LABELS[note.source] }}
            </ElTag>
          </button>
        </li>
      </ul>

      <article v-if="selected !== null" class="notes-panel__detail">
        <div class="notes-panel__detail-head">
          <div>
            <h3 class="notes-panel__detail-title">{{ selected.title }}</h3>
            <p class="notes-panel__detail-meta">
              {{ noteStableId(selected) }} · {{ scopeLabel(selected) }} · v{{ selected.version }} ·
              {{ selected.body.length }} 字符 · 更新于 {{ formatDateTime(selected.updatedAt) }}
            </p>
          </div>
          <div class="notes-panel__detail-actions">
            <ElButton v-if="canSeeHistory" size="small" @click="emit('history', selected)">
              历史
            </ElButton>
            <ElButton v-if="canWrite" size="small" @click="emit('edit', selected)">编辑</ElButton>
            <ElButton v-if="canWrite" size="small" type="danger" plain @click="emit('archive', selected)">
              归档
            </ElButton>
          </div>
        </div>
        <ContextNotePreview
          :body="selected.body"
          :known-ids="knownIds"
          @open="openLink"
        />
      </article>
    </div>
  </section>
</template>

<style scoped>
.notes-panel {
  padding: 8px 0 4px;
}

.notes-panel__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 12px;
}

.notes-panel__title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.notes-panel__state {
  padding: 8px 0;
}

.notes-panel__body {
  display: flex;
  gap: 16px;
  align-items: flex-start;
}

.notes-panel__list {
  flex: 0 0 240px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 520px;
  overflow: auto;
}

.notes-panel__item {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  padding: 9px 12px;
  border: 1px solid var(--ha-border);
  border-radius: 8px;
  background: var(--ha-panel);
  color: var(--ha-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.notes-panel__item:hover {
  border-color: var(--ha-primary);
}

.notes-panel__item--active {
  border-color: var(--ha-primary);
  background: #eef1ff;
}

.notes-panel__item-title {
  font-size: 14px;
  font-weight: 600;
}

.notes-panel__item-meta {
  color: var(--ha-text-secondary);
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  font-size: 11px;
}

.notes-panel__detail {
  flex: 1;
  min-width: 0;
}

.notes-panel__detail-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}

.notes-panel__detail-title {
  margin: 0 0 4px;
  font-size: 17px;
  font-weight: 650;
}

.notes-panel__detail-meta {
  margin: 0;
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.notes-panel__detail-actions {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
}

@media (max-width: 760px) {
  .notes-panel__body {
    flex-direction: column;
  }

  .notes-panel__list {
    flex: none;
    width: 100%;
    max-height: 240px;
  }

  .notes-panel__detail-head {
    flex-direction: column;
  }
}
</style>
