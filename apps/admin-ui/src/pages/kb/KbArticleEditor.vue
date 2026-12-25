<script setup lang="ts">
import { computed, reactive, watch } from 'vue'
import {
  ElButton,
  ElDialog,
  ElForm,
  ElFormItem,
  ElInput,
  ElMessage,
  ElOption,
  ElSelect,
  ElTag,
} from 'element-plus'
import {
  KB_BODY_MAX,
  KB_SUMMARY_MAX,
  KB_TAGS_MAX,
  KB_TAG_MAX,
  KB_TITLE_MAX,
  type KbArticleDetail,
  type KbCategory,
} from '@hundred-artisans/shared'
import { scopeBadge, type KbEditorSubmit, type KbScopeOption } from './kb-ui'

const props = defineProps<{
  modelValue: boolean
  /** 非 null 时是编辑模式：范围与归属锁定，只提交内容字段。 */
  article: KbArticleDetail | null
  /** 新建时的可选存放位置；编辑模式下不使用。 */
  scopeOptions: KbScopeOption[]
  categories: KbCategory[]
  saving?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  submit: [payload: KbEditorSubmit]
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

const form = reactive({
  scopeIndex: 0,
  title: '',
  summary: '',
  body: '',
  tagsText: '',
  categoryId: null as number | null,
})

function resetForm(): void {
  const article = props.article
  form.scopeIndex = 0
  form.title = article?.title ?? ''
  form.summary = article?.summary ?? ''
  form.body = article?.body ?? ''
  form.tagsText = article === null ? '' : article.tags.join(', ')
  form.categoryId = article?.categoryId ?? null
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) resetForm()
  },
)

/** 逗号（中英文）分隔；去重后按共享约束校验，不合法返回 null。 */
function parseTags(text: string): string[] | null {
  const tags = Array.from(
    new Set(
      text
        .split(/[,，]/)
        .map((tag) => tag.trim())
        .filter((tag) => tag !== ''),
    ),
  )
  if (tags.length > KB_TAGS_MAX || tags.some((tag) => tag.length > KB_TAG_MAX)) return null
  return tags
}

function submit(): void {
  const title = form.title.trim()
  if (title === '' || title.length > KB_TITLE_MAX) {
    ElMessage.error(`标题长度需在 1–${KB_TITLE_MAX} 字符之间`)
    return
  }
  if (form.summary.length > KB_SUMMARY_MAX) {
    ElMessage.error(`摘要不能超过 ${KB_SUMMARY_MAX} 字符`)
    return
  }
  if (form.body.length > KB_BODY_MAX) {
    ElMessage.error(`正文不能超过 ${KB_BODY_MAX} 字符`)
    return
  }
  const tags = parseTags(form.tagsText)
  if (tags === null) {
    ElMessage.error(`标签最多 ${KB_TAGS_MAX} 个，每个不超过 ${KB_TAG_MAX} 字符`)
    return
  }
  // ElSelect 清空时可能给出空串而非 null；统一收敛成 null。
  const categoryId = typeof form.categoryId === 'number' ? form.categoryId : null
  const payload: KbEditorSubmit = {
    title,
    summary: form.summary.trim(),
    body: form.body,
    tags,
    categoryId,
  }
  if (props.article === null) {
    const option = props.scopeOptions[form.scopeIndex]
    if (option === undefined) {
      ElMessage.error('请选择存放位置')
      return
    }
    payload.scope = option.scope
    if (option.projectId !== undefined) payload.projectId = option.projectId
    if (option.orgUnitId !== undefined) payload.orgUnitId = option.orgUnitId
  }
  emit('submit', payload)
}
</script>

<template>
  <ElDialog
    v-model="visible"
    :title="article === null ? '新建文章' : '编辑文章'"
    width="720px"
    :close-on-click-modal="false"
  >
    <ElForm label-position="top" @submit.prevent>
      <ElFormItem v-if="article === null" label="存放位置" required>
        <ElSelect v-model="form.scopeIndex" class="kb-editor__select" placeholder="选择可见范围">
          <ElOption
            v-for="(option, index) in scopeOptions"
            :key="`${option.scope}-${option.projectId ?? option.orgUnitId ?? ''}`"
            :label="option.label"
            :value="index"
          />
        </ElSelect>
      </ElFormItem>
      <ElFormItem v-else label="存放位置">
        <ElTag size="small">{{ scopeBadge(article) }}</ElTag>
        <span class="kb-editor__locked">范围与归属创建后不可更改</span>
      </ElFormItem>
      <ElFormItem label="标题" required>
        <ElInput
          v-model="form.title"
          :maxlength="KB_TITLE_MAX"
          show-word-limit
          placeholder="一句话说明这篇文章解决什么问题"
        />
      </ElFormItem>
      <ElFormItem label="摘要">
        <ElInput
          v-model="form.summary"
          :maxlength="KB_SUMMARY_MAX"
          show-word-limit
          placeholder="可选；列表页展示"
        />
      </ElFormItem>
      <ElFormItem label="正文（Markdown）" required>
        <ElInput
          v-model="form.body"
          type="textarea"
          :rows="12"
          :maxlength="KB_BODY_MAX"
          placeholder="支持 Markdown；原始 HTML 会在渲染时被过滤"
        />
      </ElFormItem>
      <ElFormItem label="标签">
        <ElInput v-model="form.tagsText" placeholder="用逗号分隔，最多 10 个" />
      </ElFormItem>
      <ElFormItem label="分类">
        <ElSelect v-model="form.categoryId" class="kb-editor__select" clearable placeholder="未分类">
          <ElOption
            v-for="category in categories"
            :key="category.id"
            :label="category.name"
            :value="category.id"
          />
        </ElSelect>
      </ElFormItem>
    </ElForm>
    <template #footer>
      <ElButton @click="visible = false">取消</ElButton>
      <ElButton type="primary" :loading="saving" @click="submit">
        {{ article === null ? '创建草稿' : '保存' }}
      </ElButton>
    </template>
  </ElDialog>
</template>

<style scoped>
.kb-editor__select {
  width: 100%;
  max-width: 360px;
}

.kb-editor__locked {
  margin-left: 10px;
  color: var(--ha-text-secondary);
  font-size: 12px;
}
</style>
