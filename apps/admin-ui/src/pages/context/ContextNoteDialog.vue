<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElButton, ElDialog, ElInput } from 'element-plus'
import {
  CONTEXT_BODY_MAX,
  CONTEXT_SLUG_RE,
  CONTEXT_TITLE_MAX,
  type ContextNote,
} from '@hundred-artisans/shared'

/**
 * 新建/编辑笔记的对话框。slug 创建后不可改（它是稳定 id 的一部分）；
 * 正文按纯文本编辑，不做 Markdown 渲染。
 */
const props = defineProps<{
  modelValue: boolean
  /** null = 新建。 */
  note: ContextNote | null
  scopeLabel: string
  saving: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  submit: [payload: { slug: string; title: string; body: string }]
}>()

const slug = ref('')
const title = ref('')
const body = ref('')
const validationError = ref<string | null>(null)

const isCreate = computed(() => props.note === null)
const dialogTitle = computed(() =>
  isCreate.value ? `新建${props.scopeLabel}笔记` : `编辑${props.scopeLabel}笔记`,
)

watch(
  () => props.modelValue,
  (visible) => {
    if (!visible) return
    slug.value = props.note?.slug ?? ''
    title.value = props.note?.title ?? ''
    body.value = props.note?.body ?? ''
    validationError.value = null
  },
)

function close(): void {
  emit('update:modelValue', false)
}

function submit(): void {
  const trimmedTitle = title.value.trim()
  const trimmedSlug = slug.value.trim()
  if (isCreate.value && !CONTEXT_SLUG_RE.test(trimmedSlug)) {
    validationError.value = 'slug 需为小写字母/数字/连字符，且以字母或数字开头（≤64）'
    return
  }
  if (trimmedTitle === '' || trimmedTitle.length > CONTEXT_TITLE_MAX) {
    validationError.value = `标题不能为空，且不超过 ${CONTEXT_TITLE_MAX} 字符`
    return
  }
  if (body.value.length > CONTEXT_BODY_MAX) {
    validationError.value = `正文不超过 ${CONTEXT_BODY_MAX} 字符`
    return
  }
  validationError.value = null
  emit('submit', { slug: trimmedSlug, title: trimmedTitle, body: body.value })
}
</script>

<template>
  <ElDialog
    :model-value="modelValue"
    :title="dialogTitle"
    width="640px"
    :close-on-click-modal="false"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="note-dialog">
      <label v-if="isCreate" class="note-dialog__field">
        <span class="note-dialog__label">slug（稳定 id，创建后不可改）</span>
        <ElInput v-model="slug" placeholder="如 tool-contracts" maxlength="64" />
      </label>
      <label class="note-dialog__field">
        <span class="note-dialog__label">标题</span>
        <ElInput v-model="title" :maxlength="CONTEXT_TITLE_MAX" show-word-limit />
      </label>
      <label class="note-dialog__field">
        <span class="note-dialog__label">
          正文 · {{ body.length }} / {{ CONTEXT_BODY_MAX }} 字符 · 用 [[system/workspace]] 或
          [[id|显示名]] 建立双向链接
        </span>
        <ElInput
          v-model="body"
          type="textarea"
          :rows="12"
          :maxlength="CONTEXT_BODY_MAX"
          placeholder="一条笔记只讲一件事；用 [[...]] 引用其它笔记。"
        />
      </label>
      <p v-if="validationError !== null" class="note-dialog__error">{{ validationError }}</p>
    </div>
    <template #footer>
      <ElButton @click="close">取消</ElButton>
      <ElButton type="primary" :loading="saving" @click="submit">保存</ElButton>
    </template>
  </ElDialog>
</template>

<style scoped>
.note-dialog {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.note-dialog__field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.note-dialog__label {
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.note-dialog__error {
  margin: 0;
  color: var(--el-color-danger);
  font-size: 12px;
}
</style>
