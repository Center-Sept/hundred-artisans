<script setup lang="ts">
import { computed } from 'vue'
import { ElButton, ElInput } from 'element-plus'
import type { CardDef } from './secret-cards'

const props = withDefaults(
  defineProps<{
    card: CardDef
    status: string
    configured: boolean
    /** False while the first metadata load is pending or after it failed. */
    statusKnown?: boolean
    /** The input holds text that has not been saved yet. */
    dirty: boolean
    value: string
    saving: boolean
    clearing: boolean
    /** Another card on the page is writing; every action here is blocked. */
    busy?: boolean
    /** Bumped by the page after a write; remounts the input to reset its reveal state. */
    resetToken: number
  }>(),
  { statusKnown: true, busy: false },
)

const emit = defineEmits<{
  'update:value': [value: string]
  save: []
  clear: []
}>()

function onInput(value: string): void {
  emit('update:value', value)
}

/** Whitespace-only input is not a credential; saving it would clear nothing useful. */
const canSave = computed(() => props.value.trim() !== '' && !props.saving && !props.busy)

interface GuidePart {
  text: string
  href: string | null
}

/**
 * Splits a guide step into plain text and http(s) links, so URLs that appear
 * in the instructions are clickable instead of something to copy by hand.
 */
function linkify(step: string): GuidePart[] {
  const pattern = /https?:\/\/[^\s，。；、）)】]+/g
  const parts: GuidePart[] = []
  let lastIndex = 0
  for (const match of step.matchAll(pattern)) {
    const index = match.index ?? 0
    // Sentence punctuation after a URL is not part of it.
    const href = match[0].replace(/[.,;:!?]+$/, '')
    if (index > lastIndex) parts.push({ text: step.slice(lastIndex, index), href: null })
    parts.push({ text: href, href })
    lastIndex = index + href.length
  }
  if (lastIndex < step.length) parts.push({ text: step.slice(lastIndex), href: null })
  return parts
}
</script>

<template>
  <article class="secret-card" :data-secret-card="props.card.kind">
    <header class="secret-card__head">
      <h2 class="secret-card__title">{{ props.card.title }}</h2>
      <div class="secret-card__badges">
        <span v-if="props.dirty" class="secret-card__dirty">未保存</span>
        <span
          class="secret-card__status"
          role="status"
          aria-live="polite"
          :class="{ 'is-configured': props.statusKnown && props.configured }"
        >
          {{ props.status }}
        </span>
      </div>
    </header>

    <div v-if="props.card.guide !== undefined" class="secret-card__guide">
      <p class="secret-card__guide-heading">{{ props.card.guide.heading }}</p>
      <ol>
        <li v-for="step in props.card.guide.steps" :key="step">
          <template v-for="(part, index) in linkify(step)" :key="index">
            <a
              v-if="part.href !== null"
              :href="part.href"
              target="_blank"
              rel="noopener noreferrer"
            >{{ part.text }}</a>
            <template v-else>{{ part.text }}</template>
          </template>
        </li>
      </ol>
      <p v-if="props.card.kind === 'gitlab-ssh-key'" class="secret-card__note">
        同时配置 PAT 与 SSH 私钥时，克隆仓库优先使用 SSH。
      </p>
    </div>

    <el-input
      :key="props.resetToken"
      class="secret-card__input"
      :model-value="props.value"
      :type="props.card.multiline ? 'textarea' : 'password'"
      :show-password="!props.card.multiline"
      :rows="props.card.multiline ? 6 : undefined"
      :placeholder="props.card.placeholder"
      :autocomplete="props.card.multiline ? 'off' : 'new-password'"
      :aria-label="`${props.card.title} 凭据`"
      @update:model-value="onInput"
    >
      <template #password-icon="{ visible }">
        <button
          type="button"
          class="secret-card__eye"
          :aria-label="visible ? '隐藏凭据' : '显示凭据'"
          :title="visible ? '隐藏凭据' : '显示凭据'"
        >
          <svg
            class="secret-card__eye-icon"
            viewBox="0 0 24 24"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z" />
            <circle cx="12" cy="12" r="2.8" />
            <line v-if="visible" x1="4.5" y1="19.5" x2="19.5" y2="4.5" />
          </svg>
        </button>
      </template>
    </el-input>

    <p class="secret-card__hint">
      {{ props.card.hint }}（上限 {{ props.card.limitLabel }}；保存后不回显）
    </p>

    <div class="secret-card__actions">
      <el-button
        type="primary"
        :loading="props.saving"
        :disabled="!canSave"
        :aria-label="`保存${props.card.title}`"
        @click="emit('save')"
      >
        保存
      </el-button>
      <el-button
        :loading="props.clearing"
        :disabled="!props.configured || !props.statusKnown || props.busy"
        :aria-label="`清除${props.card.title}`"
        @click="emit('clear')"
      >
        清除
      </el-button>
    </div>
  </article>
</template>

<style scoped>
.secret-card {
  padding: 16px;
  background: var(--ha-panel);
  border: 1px solid var(--ha-border);
  border-radius: var(--ha-radius);
}

.secret-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}

.secret-card__title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.secret-card__badges {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
}

.secret-card__status {
  flex: none;
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.secret-card__dirty {
  font-size: 12px;
  color: var(--el-color-warning);
}

.secret-card__status.is-configured {
  color: var(--el-color-success);
}

.secret-card__guide {
  margin-bottom: 12px;
  padding: 12px 14px;
  background: var(--ha-bg);
  border-radius: 8px;
  font-size: 13px;
  line-height: 1.7;
}

.secret-card__guide-heading {
  margin: 0 0 4px;
  font-weight: 600;
}

.secret-card__guide ol {
  margin: 0;
  padding-left: 20px;
}

.secret-card__guide a {
  color: var(--ha-primary);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.secret-card__guide a:hover {
  color: var(--ha-primary-hover);
}

.secret-card__note {
  margin: 8px 0 0;
  color: var(--ha-primary-hover);
}

.secret-card__input {
  width: 100%;
}

.secret-card__eye {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--ha-text-secondary);
  cursor: pointer;
}

.secret-card__eye:hover,
.secret-card__eye:focus-visible {
  color: var(--ha-primary);
}

.secret-card__eye-icon {
  display: block;
}

.secret-card__hint {
  margin: 6px 0 12px;
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.secret-card__actions {
  display: flex;
  gap: 8px;
}
</style>
