<script setup lang="ts">
import { computed } from 'vue'
import { parseBodyTokens } from './context-ui'

/**
 * 笔记正文的只读预览：等宽纯文本 + `[[id]]` 行内链接。
 * 只有「合法且在本页已知集合里」的链接才可点击；其余原样显示为文本，
 * 绝不解析 HTML，也不允许跳转到外部地址。
 */
const props = defineProps<{
  body: string
  knownIds: string[]
}>()

const emit = defineEmits<{ open: [id: string] }>()

const known = computed(() => new Set(props.knownIds))
const tokens = computed(() => parseBodyTokens(props.body))
const empty = computed(() => props.body.trim() === '')

function canOpen(id: string): boolean {
  return known.value.has(id)
}

function open(id: string): void {
  if (canOpen(id)) emit('open', id)
}
</script>

<template>
  <pre v-if="!empty" class="context-preview"><template v-for="(token, index) in tokens" :key="index"><button
      v-if="token.kind === 'link' && token.valid && canOpen(token.id)"
      type="button"
      class="context-preview__link"
      :title="token.id"
      @click="open(token.id)"
    >{{ token.label }}</button><span v-else-if="token.kind === 'link'" class="context-preview__plain">{{ token.label }}</span><template v-else>{{ token.text }}</template></template></pre>
  <p v-else class="context-preview__empty">（正文为空）</p>
</template>

<style scoped>
.context-preview {
  margin: 0;
  padding: 12px 14px;
  max-height: 420px;
  overflow: auto;
  border: 1px solid var(--ha-border);
  border-radius: 8px;
  background: #fbfcfe;
  color: var(--ha-text);
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  font-size: 13px;
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
}

.context-preview__link {
  padding: 0 2px;
  border: none;
  background: none;
  color: var(--ha-primary);
  font: inherit;
  text-decoration: underline;
  cursor: pointer;
}

.context-preview__link:hover,
.context-preview__link:focus-visible {
  color: var(--ha-primary-hover);
}

.context-preview__plain {
  color: var(--ha-text-secondary);
}

.context-preview__empty {
  margin: 0;
  color: var(--ha-text-secondary);
  font-size: 13px;
}
</style>
