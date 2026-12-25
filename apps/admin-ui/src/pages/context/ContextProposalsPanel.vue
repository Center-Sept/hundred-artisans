<script setup lang="ts">
import { ElButton, ElEmpty, ElTag } from 'element-plus'
import type { ContextProposal } from '@hundred-artisans/shared'
import ContextNotePreview from './ContextNotePreview.vue'
import {
  formatDateTime,
  PROPOSAL_STATUS_LABELS,
  PROPOSAL_STATUS_TAGS,
  SCOPE_LABELS,
} from './context-ui'

/**
 * 用户/项目层提议的审阅列表。提议只是「待确认的建议」：采纳才写入笔记，
 * 拒绝保留记录。正文按纯文本预览，不解析 HTML。
 */
const props = withDefaults(
  defineProps<{
    proposals: ContextProposal[]
    canReview: boolean
    knownIds?: string[]
    /** 父页面为 `user:<id>` / `project:<id>` 提供的可读名称。 */
    subjectNames?: Record<string, string>
    emptyText?: string
  }>(),
  { knownIds: () => [], subjectNames: () => ({}), emptyText: '没有待确认的提议' },
)

const emit = defineEmits<{
  apply: [proposal: ContextProposal]
  reject: [proposal: ContextProposal]
  'open-id': [id: string]
}>()

function subject(proposal: ContextProposal): string {
  const key = `${proposal.scope}:${proposal.scopeId}`
  return props.subjectNames[key] ?? `${SCOPE_LABELS[proposal.scope]} #${proposal.scopeId}`
}

/** 证据只展示扁平标量，避免把一大段 JSON 直接倒进页面。 */
function evidenceEntries(proposal: ContextProposal): string[] {
  const entries: string[] = []
  for (const [key, value] of Object.entries(proposal.evidence)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      entries.push(`${key}: ${String(value)}`)
    }
  }
  return entries
}
</script>

<template>
  <section class="proposals-panel">
    <ElEmpty v-if="proposals.length === 0" :description="emptyText" :image-size="60" />
    <article v-for="proposal in proposals" :key="proposal.id" class="proposal-card">
      <header class="proposal-card__head">
        <div class="proposal-card__identity">
          <h3 class="proposal-card__title">{{ proposal.title }}</h3>
          <p class="proposal-card__meta">
            {{ proposal.scope }}/{{ proposal.scopeId }}/{{ proposal.slug }} ·
            {{ subject(proposal) }} · 由 {{ proposal.createdBy }} 于
            {{ formatDateTime(proposal.createdAt) }} 生成
          </p>
        </div>
        <div class="proposal-card__tags">
          <ElTag size="small" type="info">{{ SCOPE_LABELS[proposal.scope] }}</ElTag>
          <ElTag size="small" :type="PROPOSAL_STATUS_TAGS[proposal.status]">
            {{ PROPOSAL_STATUS_LABELS[proposal.status] }}
          </ElTag>
        </div>
      </header>

      <p v-if="proposal.rationale !== ''" class="proposal-card__rationale">
        理由：{{ proposal.rationale }}
      </p>
      <p v-if="evidenceEntries(proposal).length > 0" class="proposal-card__evidence">
        证据：{{ evidenceEntries(proposal).join(' · ') }}
      </p>

      <ContextNotePreview
        :body="proposal.body"
        :known-ids="knownIds"
        @open="emit('open-id', $event)"
      />

      <footer
        v-if="canReview && proposal.status === 'pending'"
        class="proposal-card__actions"
      >
        <ElButton size="small" type="primary" @click="emit('apply', proposal)">采纳</ElButton>
        <ElButton size="small" plain @click="emit('reject', proposal)">拒绝</ElButton>
      </footer>
    </article>
  </section>
</template>

<style scoped>
.proposals-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 8px 0 4px;
}

.proposal-card {
  padding: 14px 16px;
  border: 1px solid var(--ha-border);
  border-radius: 10px;
  background: var(--ha-panel);
}

.proposal-card__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
}

.proposal-card__title {
  margin: 0 0 4px;
  font-size: 15px;
  font-weight: 650;
}

.proposal-card__meta {
  margin: 0;
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.proposal-card__tags {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
}

.proposal-card__rationale,
.proposal-card__evidence {
  margin: 0 0 8px;
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.proposal-card__actions {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}
</style>
