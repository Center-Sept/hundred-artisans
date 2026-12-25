<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElAlert, ElButton, ElMessage, ElSkeleton } from 'element-plus'
import type { KbArticleSummary, KbCategory, ProjectDetail } from '@hundred-artisans/shared'
import { api, ApiError, type KbArticleCreateInput, type KbListQuery } from '../../api'
import KbArticleEditor from '../kb/KbArticleEditor.vue'
import KbArticleList from '../kb/KbArticleList.vue'
import { toastKbError, type KbEditorSubmit, type KbScopeOption } from '../kb/kb-ui'

/**
 * 项目详情页的「知识库」tab：成员只读；负责人/管理员可见草稿并在本页新建，
 * 编辑/发布/归档在文章详情页完成（列表行即入口）。
 */
const props = defineProps<{ project: ProjectDetail }>()

const canManage = computed(
  () => props.project.accessRole === 'owner' || props.project.accessRole === 'admin',
)

const articles = ref<KbArticleSummary[]>([])
const categories = ref<KbCategory[]>([])
const loading = ref(true)
const error = ref<string | null>(null)
const editorVisible = ref(false)
const saving = ref(false)

const scopeOptions = computed<KbScopeOption[]>(() => [
  { scope: 'project', label: `项目·${props.project.name}`, projectId: props.project.id },
])

let loadSeq = 0

async function load(): Promise<void> {
  const seq = ++loadSeq
  loading.value = true
  error.value = null
  try {
    const query: KbListQuery = { projectId: props.project.id, limit: 50 }
    // 草稿只有项目负责人能看；成员走普通阅读列表。
    if (canManage.value) query.includeAllStatuses = true
    const [list, categoryList] = await Promise.all([
      api.listKbArticles(query),
      // 分类只服务新建对话框；侧载失败不阻塞文章列表。
      api.listKbCategories().catch(() => ({ categories: [] as KbCategory[] })),
    ])
    if (seq !== loadSeq) return
    articles.value = list.articles
    categories.value = categoryList.categories
  } catch (caught) {
    if (seq !== loadSeq) return
    error.value =
      caught instanceof ApiError && caught.status === 404
        ? '项目不存在，或你没有访问权限'
        : '项目知识库加载失败，请检查网络后重试'
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

watch(() => props.project.id, () => void load(), { immediate: true })

async function createArticle(payload: KbEditorSubmit): Promise<void> {
  if (saving.value) return
  saving.value = true
  try {
    const input: KbArticleCreateInput = {
      scope: 'project',
      projectId: props.project.id,
      title: payload.title,
      summary: payload.summary,
      body: payload.body,
      tags: payload.tags,
      categoryId: payload.categoryId,
    }
    await api.createKbArticle(input)
    ElMessage.success('已创建项目文章草稿；发布后成员可见')
    editorVisible.value = false
    await load()
  } catch (caught) {
    toastKbError(caught, '创建失败，请稍后重试')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section class="project-kb-tab">
    <ElAlert
      class="project-kb-tab__note"
      type="info"
      :closable="false"
      show-icon
      title="项目文章仅项目成员可见；成员只读，负责人可新建、编辑与发布。"
    />

    <div class="project-kb-tab__toolbar">
      <span class="project-kb-tab__count">共 {{ articles.length }} 篇</span>
      <div class="project-kb-tab__actions">
        <ElButton size="small" :loading="loading" @click="load">刷新</ElButton>
        <ElButton v-if="canManage" size="small" type="primary" @click="editorVisible = true">
          新建文章
        </ElButton>
      </div>
    </div>

    <div v-if="loading" class="project-kb-tab__state">
      <ElSkeleton :rows="4" animated />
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
      <ElAlert
        v-if="!canManage"
        class="project-kb-tab__note"
        type="info"
        :closable="false"
        title="你是项目成员，可以阅读项目文章；新建与编辑需要项目负责人。"
      />
      <KbArticleList :articles="articles" empty-text="该项目还没有文章" />
    </template>

    <KbArticleEditor
      v-model="editorVisible"
      :article="null"
      :scope-options="scopeOptions"
      :categories="categories"
      :saving="saving"
      @submit="createArticle"
    />
  </section>
</template>

<style scoped>
.project-kb-tab {
  padding: 12px 4px 4px;
}

.project-kb-tab__note {
  margin-bottom: 12px;
}

.project-kb-tab__toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 4px;
}

.project-kb-tab__count {
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.project-kb-tab__actions {
  display: flex;
  gap: 8px;
}

.project-kb-tab__state {
  padding: 8px 0;
}
</style>
