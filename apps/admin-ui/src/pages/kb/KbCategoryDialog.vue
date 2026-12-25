<script setup lang="ts">
import { computed, reactive, watch } from 'vue'
import {
  ElButton,
  ElDialog,
  ElForm,
  ElFormItem,
  ElInput,
  ElInputNumber,
  ElMessage,
} from 'element-plus'
import {
  KB_CATEGORY_DESCRIPTION_MAX,
  KB_CATEGORY_NAME_MAX,
  KB_CATEGORY_SLUG_PATTERN,
  type KbCategory,
} from '@hundred-artisans/shared'

const props = defineProps<{
  modelValue: boolean
  category: KbCategory | null
  saving?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  submit: [payload: { slug: string; name: string; description: string; sortOrder: number }]
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

const form = reactive({ slug: '', name: '', description: '', sortOrder: 0 })

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    form.slug = props.category?.slug ?? ''
    form.name = props.category?.name ?? ''
    form.description = props.category?.description ?? ''
    form.sortOrder = props.category?.sortOrder ?? 0
  },
)

function submit(): void {
  const slug = form.slug.trim()
  const name = form.name.trim()
  if (!KB_CATEGORY_SLUG_PATTERN.test(slug)) {
    ElMessage.error('标识只能包含小写字母、数字与连字符，且以小写字母或数字开头')
    return
  }
  if (name === '' || name.length > KB_CATEGORY_NAME_MAX) {
    ElMessage.error(`名称长度需在 1–${KB_CATEGORY_NAME_MAX} 字符之间`)
    return
  }
  if (form.description.length > KB_CATEGORY_DESCRIPTION_MAX) {
    ElMessage.error(`说明不能超过 ${KB_CATEGORY_DESCRIPTION_MAX} 字符`)
    return
  }
  emit('submit', {
    slug,
    name,
    description: form.description.trim(),
    sortOrder: form.sortOrder,
  })
}
</script>

<template>
  <ElDialog
    v-model="visible"
    :title="category === null ? '新建分类' : '编辑分类'"
    width="460px"
    :close-on-click-modal="false"
  >
    <ElForm label-position="top" @submit.prevent>
      <ElFormItem label="标识（slug）" required>
        <ElInput v-model="form.slug" :maxlength="64" placeholder="如 guides" />
      </ElFormItem>
      <ElFormItem label="名称" required>
        <ElInput
          v-model="form.name"
          :maxlength="KB_CATEGORY_NAME_MAX"
          show-word-limit
          placeholder="如 使用指南"
        />
      </ElFormItem>
      <ElFormItem label="说明">
        <ElInput
          v-model="form.description"
          :maxlength="KB_CATEGORY_DESCRIPTION_MAX"
          show-word-limit
        />
      </ElFormItem>
      <ElFormItem label="排序">
        <ElInputNumber v-model="form.sortOrder" :min="0" :max="9999" />
      </ElFormItem>
    </ElForm>
    <template #footer>
      <ElButton @click="visible = false">取消</ElButton>
      <ElButton type="primary" :loading="saving" @click="submit">
        {{ category === null ? '创建分类' : '保存' }}
      </ElButton>
    </template>
  </ElDialog>
</template>
