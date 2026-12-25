<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import {
  ElAlert,
  ElButton,
  ElDialog,
  ElMessage,
  ElMessageBox,
  ElSkeleton,
  ElTable,
  ElTableColumn,
  ElTag,
} from 'element-plus'
import {
  KB_STATUS_LABELS,
  type KbArticleDetail,
  type KbArticleRevisionSummary,
  type KbArticleStatus,
  type KbCategory,
} from '@hundred-artisans/shared'
import { api, ApiError } from '../../api'
import KbArticleEditor from './KbArticleEditor.vue'
import {
  formatDateTime,
  scopeBadge,
  scopeTagType,
  statusLabel,
  statusTagType,
  toastKbError,
  type KbEditorSubmit,
} from './kb-ui'

const route = useRoute()
const router = useRouter()

const articleId = computed(() => {
  const raw = route.params.articleId
  return typeof raw === 'string' && /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : null
})

const article = ref<KbArticleDetail | null>(null)
const categories = ref<KbCategory[]>([])
const revisions = ref<KbArticleRevisionSummary[]>([])
const loading = ref(true)
const error = ref<string | null>(null)
const acting = ref(false)

const editorVisible = ref(false)
const saving = ref(false)

const historyVisible = ref(false)
const historyLoading = ref(false)

let loadSeq = 0

async function load(): Promise<void> {
  const id = articleId.value
  const seq = ++loadSeq
  if (id === null) {
    article.value = null
    loading.value = false
    error.value = '文章不存在或无权访问'
    return
  }
  loading.value = true
  error.value = null
  try {
    const [detail, categoryList] = await Promise.all([
      api.getKbArticle(id),
      // 分类侧载失败不影响阅读；错误提示只针对文章本身。
      api.listKbCategories().catch(() => ({ categories: [] as KbCategory[] })),
    ])
    if (seq !== loadSeq) return
    article.value = detail.article
    categories.value = categoryList.categories
  } catch (caught) {
    if (seq !== loadSeq) return
    article.value = null
    error.value =
      caught instanceof ApiError && caught.status === 404
        ? '文章不存在，或你没有访问权限'
        : '文章加载失败，请检查网络后重试'
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

watch(articleId, () => void load(), { immediate: true })

const TRANSITIONS = {
  publish: {
    title: '发布文章',
    message: '发布后，可见范围内的用户都能读到这篇文章。',
    success: '已发布',
  },
  archive: {
    title: '归档文章',
    message: '归档后文章从列表和搜索中移除，管理者可随时恢复。',
    success: '已归档',
  },
  restore: {
    title: '恢复文章',
    message: '恢复后文章回到草稿状态，需要重新发布才对读者可见。',
    success: '已恢复为草稿',
  },
} as const

type TransitionAction = keyof typeof TRANSITIONS

async function act(action: TransitionAction): Promise<void> {
  const current = article.value
  if (current === null || acting.value) return
  const meta = TRANSITIONS[action]
  try {
    await ElMessageBox.confirm(meta.message, meta.title, {
      type: 'warning',
      confirmButtonText: '确定',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  acting.value = true
  try {
    if (action === 'publish') await api.publishKbArticle(current.id)
    else if (action === 'archive') await api.archiveKbArticle(current.id)
    else await api.restoreKbArticle(current.id)
    ElMessage.success(meta.success)
    await load()
  } catch (caught) {
    toastKbError(caught, '操作失败，请稍后重试')
  } finally {
    acting.value = false
  }
}

async function saveEdit(payload: KbEditorSubmit): Promise<void> {
  const current = article.value
  if (current === null || saving.value) return
  saving.value = true
  try {
    await api.updateKbArticle(current.id, {
      title: payload.title,
      summary: payload.summary,
      body: payload.body,
      tags: payload.tags,
      categoryId: payload.categoryId,
    })
    ElMessage.success('已保存')
    editorVisible.value = false
    await load()
  } catch (caught) {
    toastKbError(caught, '保存失败，请稍后重试')
  } finally {
    saving.value = false
  }
}

async function openHistory(): Promise<void> {
  const current = article.value
  if (current === null) return
  historyVisible.value = true
  historyLoading.value = true
  try {
    revisions.value = (await api.listKbRevisions(current.id)).revisions
  } catch (caught) {
    toastKbError(caught, '版本历史加载失败')
  } finally {
    historyLoading.value = false
  }
}

async function revertTo(version: number): Promise<void> {
  const current = article.value
  if (current === null || acting.value) return
  try {
    await ElMessageBox.confirm(
      `回滚到第 ${version} 版？当前内容会先保存为一个历史版本，回滚结果以新版本写入。`,
      '回滚版本',
      { type: 'warning', confirmButtonText: '回滚', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  acting.value = true
  try {
    await api.revertKbArticle(current.id, version)
    ElMessage.success(`已回滚到第 ${version} 版`)
    historyVisible.value = false
    await load()
  } catch (caught) {
    toastKbError(caught, '回滚失败，请稍后重试')
  } finally {
    acting.value = false
  }
}

function rowStatusLabel(status: KbArticleStatus): string {
  return statusLabel(status)
}
</script>

<template>
  <section class="kb-article-page">
    <div v-if="loading" class="kb-article-page__state">
      <ElSkeleton :rows="8" animated />
    </div>

    <ElAlert
      v-else-if="error !== null"
      :title="error"
      type="warning"
      :closable="false"
      show-icon
    >
      <div class="kb-article-page__actions">
        <ElButton size="small" @click="router.push('/kb')">返回知识库</ElButton>
        <ElButton size="small" type="primary" @click="load">重新加载</ElButton>
      </div>
    </ElAlert>

    <article v-else-if="article !== null" class="kb-article">
      <header class="kb-article__header">
        <RouterLink to="/kb" class="kb-article__back">← 知识库</RouterLink>
        <h1 class="kb-article__title">{{ article.title }}</h1>
        <div class="kb-article__meta">
          <ElTag size="small" :type="scopeTagType(article.scope)">{{ scopeBadge(article) }}</ElTag>
          <ElTag size="small" :type="statusTagType(article.status)" effect="plain">
            {{ statusLabel(article.status) }}
          </ElTag>
          <span v-if="article.categoryName !== null" class="kb-article__meta-item">
            {{ article.categoryName }}
          </span>
          <span class="kb-article__meta-item">更新于 {{ formatDateTime(article.updatedAt) }}</span>
          <span v-if="article.importSource !== null" class="kb-article__meta-item">
            来源：{{ article.importSource }}
          </span>
        </div>
        <div v-if="article.tags.length > 0" class="kb-article__tags">
          <ElTag v-for="tag in article.tags" :key="tag" size="small" type="info">{{ tag }}</ElTag>
        </div>
        <p v-if="article.summary !== ''" class="kb-article__summary">{{ article.summary }}</p>
        <div v-if="article.canManage" class="kb-article__actions">
          <ElButton
            size="small"
            type="primary"
            plain
            :disabled="article.status === 'archived'"
            @click="editorVisible = true"
          >编辑</ElButton>
          <ElButton
            v-if="article.status === 'draft'"
            size="small"
            type="success"
            :loading="acting"
            @click="act('publish')"
          >发布</ElButton>
          <ElButton
            v-if="article.status !== 'archived'"
            size="small"
            :loading="acting"
            @click="act('archive')"
          >归档</ElButton>
          <ElButton
            v-if="article.status === 'archived'"
            size="small"
            :loading="acting"
            @click="act('restore')"
          >恢复</ElButton>
          <ElButton size="small" link @click="openHistory">历史版本</ElButton>
        </div>
      </header>

      <!--
        全站唯一的 v-html 例外：bodyHtml 由网关用 markdown-it（禁 raw HTML）
        + sanitize-html 白名单消毒后下发。不要用 v-html 渲染任何其他字段。
      -->
      <div class="kb-article__body" v-html="article.bodyHtml"></div>
    </article>

    <KbArticleEditor
      v-model="editorVisible"
      :article="article"
      :scope-options="[]"
      :categories="categories"
      :saving="saving"
      @submit="saveEdit"
    />

    <ElDialog v-model="historyVisible" title="历史版本" width="600px">
      <div v-if="historyLoading" class="kb-article-page__state">
        <ElSkeleton :rows="4" animated />
      </div>
      <ElTable v-else-if="revisions.length > 0" :data="revisions" size="small">
        <ElTableColumn prop="version" label="版本" width="70" />
        <ElTableColumn prop="title" label="标题" />
        <ElTableColumn label="状态" width="90">
          <template #default="{ row }">{{ rowStatusLabel(row.status) }}</template>
        </ElTableColumn>
        <ElTableColumn label="时间" width="150">
          <template #default="{ row }">{{ formatDateTime(row.createdAt) }}</template>
        </ElTableColumn>
        <ElTableColumn label="操作" width="80">
          <template #default="{ row }">
            <ElButton
              link
              size="small"
              type="primary"
              :disabled="acting"
              @click="revertTo(row.version)"
            >回滚</ElButton>
          </template>
        </ElTableColumn>
      </ElTable>
      <p v-else class="kb-article__empty">还没有历史版本；每次保存会留下上一版。</p>
    </ElDialog>
  </section>
</template>

<style scoped>
.kb-article-page {
  padding: 24px;
  max-width: 960px;
  margin: 0 auto;
}

.kb-article-page__state {
  padding: 24px;
}

.kb-article-page__actions {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}

.kb-article__header {
  margin-bottom: 18px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--ha-border);
}

.kb-article__back {
  color: var(--ha-text-secondary);
  font-size: 13px;
  text-decoration: none;
}

.kb-article__back:hover {
  color: var(--ha-primary);
}

.kb-article__title {
  margin: 8px 0 8px;
  font-size: 24px;
  font-weight: 650;
  line-height: 1.35;
}

.kb-article__meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.kb-article__meta-item {
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.kb-article__tags {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 8px;
}

.kb-article__summary {
  margin: 10px 0 0;
  color: var(--ha-text-secondary);
  font-size: 14px;
}

.kb-article__actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 12px;
}

.kb-article__body {
  color: var(--ha-text);
  font-size: 15px;
  line-height: 1.75;
  word-break: break-word;
}

.kb-article__body :deep(h1),
.kb-article__body :deep(h2),
.kb-article__body :deep(h3) {
  margin: 1.2em 0 0.5em;
  line-height: 1.4;
}

.kb-article__body :deep(pre) {
  padding: 12px 14px;
  overflow: auto;
  border-radius: 8px;
  background: #f5f7fa;
}

.kb-article__body :deep(code) {
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  font-size: 13px;
}

.kb-article__body :deep(table) {
  border-collapse: collapse;
}

.kb-article__body :deep(th),
.kb-article__body :deep(td) {
  padding: 6px 10px;
  border: 1px solid var(--ha-border);
}

.kb-article__body :deep(blockquote) {
  margin: 1em 0;
  padding: 4px 12px;
  border-left: 3px solid var(--ha-border);
  color: var(--ha-text-secondary);
}

.kb-article__body :deep(img) {
  max-width: 100%;
}

.kb-article__empty {
  margin: 0;
  padding: 12px 0;
  color: var(--ha-text-secondary);
  font-size: 13px;
}

@media (max-width: 760px) {
  .kb-article-page {
    padding: 16px;
  }

  .kb-article__title {
    font-size: 20px;
  }
}
</style>
