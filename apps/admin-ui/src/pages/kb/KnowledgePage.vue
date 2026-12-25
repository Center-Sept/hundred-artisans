<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  ElAlert,
  ElButton,
  ElInput,
  ElMessage,
  ElPagination,
  ElSkeleton,
  ElSwitch,
  ElTabPane,
  ElTabs,
} from 'element-plus'
import {
  KB_SEARCH_QUERY_MAX,
  type KbArticleList as KbArticleListResult,
  type KbArticleSummary,
  type KbCategory,
  type KbScope,
  type OrgUnitNode,
} from '@hundred-artisans/shared'
import {
  api,
  type KbArticleCreateInput,
  type KbListQuery,
} from '../../api'
import { currentUser } from '../../session'
import KbArticleEditor from './KbArticleEditor.vue'
import KbArticleList from './KbArticleList.vue'
import KbCategoryDialog from './KbCategoryDialog.vue'
import { toastKbError, type KbEditorSubmit, type KbScopeOption } from './kb-ui'

const PAGE_SIZE = 20

const isAdmin = computed(() => currentUser.value !== null && currentUser.value.isAdmin !== false)

const categories = ref<KbCategory[]>([])
const articles = ref<KbArticleSummary[]>([])
const total = ref(0)
const loading = ref(true)
const error = ref<string | null>(null)

const q = ref('')
const activeScope = ref<'all' | KbScope>('all')
const activeCategoryId = ref<number | null>(null)
const page = ref(1)
/** 管理员的管理视图：包含草稿与归档，走 /api/admin/kb/articles。 */
const manageMode = ref(false)

const scopeOptions = ref<KbScopeOption[]>([])
const editorVisible = ref(false)
const saving = ref(false)

const categoryDialogVisible = ref(false)
const editingCategory = ref<KbCategory | null>(null)
const savingCategory = ref(false)

function flattenActiveUnits(nodes: OrgUnitNode[]): OrgUnitNode[] {
  const result: OrgUnitNode[] = []
  const walk = (items: OrgUnitNode[]): void => {
    for (const item of items) {
      if (item.status === 'active') result.push(item)
      walk(item.children)
    }
  }
  walk(nodes)
  return result
}

/**
 * 新建文章的存放位置跟随权限：
 * - 我的：所有登录用户；
 * - 租户：全局管理员；
 * - 项目：管理员看全部，其余人只看自己负责的项目；
 * - 群组：管理员看全部活动单元，其余人只看自己担任 manager 的单元。
 * 项目/组织接口失败时只保留「我的」，不阻塞个人笔记。
 */
async function loadScopeOptions(): Promise<void> {
  const options: KbScopeOption[] = [{ scope: 'user', label: '我的（仅自己可见）' }]
  try {
    const [projectList, myOrg] = await Promise.all([api.listProjects(), api.getMyOrg()])
    if (isAdmin.value) {
      options.push({ scope: 'tenant', label: '租户（所有登录用户）' })
      for (const project of projectList.projects) {
        options.push({ scope: 'project', label: `项目·${project.name}`, projectId: project.id })
      }
      const orgTree = await api.getOrgTree()
      for (const unit of flattenActiveUnits(orgTree.tree)) {
        options.push({ scope: 'group', label: `群组·${unit.name}`, orgUnitId: unit.id })
      }
    } else {
      for (const project of projectList.projects) {
        if (project.accessRole === 'owner' || project.accessRole === 'admin') {
          options.push({ scope: 'project', label: `项目·${project.name}`, projectId: project.id })
        }
      }
      const seen = new Set<number>()
      for (const membership of myOrg.memberships) {
        if (membership.role !== 'manager' || seen.has(membership.orgUnitId)) continue
        seen.add(membership.orgUnitId)
        options.push({
          scope: 'group',
          label: `群组·${membership.unitPath.join(' / ')}`,
          orgUnitId: membership.orgUnitId,
        })
      }
    }
  } catch {
    // 保留「我的」，其余位置下次刷新时重试。
  }
  scopeOptions.value = options
}

async function loadCategories(): Promise<void> {
  try {
    categories.value = (await api.listKbCategories()).categories
  } catch {
    // 分类侧栏失败不影响文章列表；错误由文章列表的提示兜底。
  }
}

async function load(): Promise<void> {
  loading.value = true
  error.value = null
  const term = q.value.trim()
  const query: KbListQuery = {
    limit: PAGE_SIZE,
    offset: (page.value - 1) * PAGE_SIZE,
  }
  if (term !== '') query.q = term
  if (activeCategoryId.value !== null) query.categoryId = activeCategoryId.value
  try {
    let result: KbArticleListResult
    if (activeScope.value === 'user') {
      result = await api.listMyKbArticles({
        q: query.q,
        categoryId: query.categoryId,
        limit: query.limit,
        offset: query.offset,
      })
    } else {
      if (activeScope.value !== 'all') query.scope = activeScope.value
      result =
        manageMode.value && isAdmin.value
          ? await api.listAdminKbArticles(query)
          : await api.listKbArticles(query)
    }
    articles.value = result.articles
    total.value = result.total
  } catch {
    error.value = '知识库加载失败，请检查网络后重试'
  } finally {
    loading.value = false
  }
}

async function init(): Promise<void> {
  await Promise.all([load(), loadCategories(), loadScopeOptions()])
}

void init()

function applySearch(): void {
  page.value = 1
  void load()
}

function onScopeChange(name: string | number): void {
  const value = typeof name === 'string' ? name : 'all'
  activeScope.value =
    value === 'tenant' || value === 'project' || value === 'group' || value === 'user'
      ? value
      : 'all'
  page.value = 1
  void load()
}

function selectCategory(categoryId: number | null): void {
  activeCategoryId.value = categoryId
  page.value = 1
  void load()
}

function onManageChange(): void {
  page.value = 1
  void load()
}

function openCreate(): void {
  editorVisible.value = true
}

function startCreateCategory(): void {
  editingCategory.value = null
  categoryDialogVisible.value = true
}

function startEditCategory(category: KbCategory): void {
  editingCategory.value = category
  categoryDialogVisible.value = true
}

async function createArticle(payload: KbEditorSubmit): Promise<void> {
  if (payload.scope === undefined || saving.value) return
  saving.value = true
  try {
    const input: KbArticleCreateInput = {
      scope: payload.scope,
      title: payload.title,
      summary: payload.summary,
      body: payload.body,
      tags: payload.tags,
      categoryId: payload.categoryId,
    }
    if (payload.projectId !== undefined) input.projectId = payload.projectId
    if (payload.orgUnitId !== undefined) input.orgUnitId = payload.orgUnitId
    await api.createKbArticle(input)
    ElMessage.success('已创建草稿；发布后在列表中可见')
    editorVisible.value = false
    await Promise.all([load(), loadCategories()])
  } catch (caught) {
    toastKbError(caught, '创建失败，请稍后重试')
  } finally {
    saving.value = false
  }
}

async function saveCategory(payload: {
  slug: string
  name: string
  description: string
  sortOrder: number
}): Promise<void> {
  if (savingCategory.value) return
  savingCategory.value = true
  try {
    if (editingCategory.value === null) {
      await api.createKbCategory(payload)
      ElMessage.success('已创建分类')
    } else {
      await api.updateKbCategory(editingCategory.value.id, payload)
      ElMessage.success('已保存分类')
    }
    categoryDialogVisible.value = false
    await Promise.all([loadCategories(), load()])
  } catch (caught) {
    toastKbError(caught, '分类保存失败，请稍后重试')
  } finally {
    savingCategory.value = false
  }
}
</script>

<template>
  <section class="kb-page">
    <header class="kb-page__header">
      <div>
        <h1 class="kb-page__title">知识库</h1>
        <p class="kb-page__hint">
          按租户、项目、群组与个人四级可见范围组织；正文由服务端渲染并消毒。项目文章仅
          项目成员可见，群组文章对下辖成员广播，个人文章只有你自己能看到。
        </p>
      </div>
      <div class="kb-page__actions">
        <ElSwitch
          v-if="isAdmin"
          v-model="manageMode"
          active-text="管理视图"
          @change="onManageChange"
        />
        <ElButton size="small" plain :loading="loading" @click="init">刷新</ElButton>
        <ElButton size="small" type="primary" @click="openCreate">新建文章</ElButton>
      </div>
    </header>

    <ElAlert
      v-if="error !== null"
      class="kb-page__alert"
      :title="error"
      type="warning"
      :closable="false"
      show-icon
    >
      <ElButton size="small" type="primary" @click="load">重新加载</ElButton>
    </ElAlert>

    <div class="kb-page__search">
      <ElInput
        v-model="q"
        :maxlength="KB_SEARCH_QUERY_MAX"
        clearable
        placeholder="搜索标题、正文或标签…"
        @keyup.enter="applySearch"
        @clear="applySearch"
      />
      <ElButton @click="applySearch">搜索</ElButton>
    </div>

    <ElTabs :model-value="activeScope" class="kb-page__tabs" @tab-change="onScopeChange">
      <ElTabPane label="全部" name="all" />
      <ElTabPane label="租户" name="tenant" />
      <ElTabPane label="项目" name="project" />
      <ElTabPane label="群组" name="group" />
      <ElTabPane label="我的" name="user" />
    </ElTabs>

    <div class="kb-page__body">
      <aside class="kb-page__aside">
        <h2 class="kb-page__aside-title">分类</h2>
        <ul class="kb-page__categories">
          <li>
            <button
              type="button"
              class="kb-page__category"
              :class="{ 'kb-page__category--active': activeCategoryId === null }"
              @click="selectCategory(null)"
            >
              全部
            </button>
          </li>
          <li v-for="category in categories" :key="category.id" class="kb-page__category-row">
            <button
              type="button"
              class="kb-page__category"
              :class="{ 'kb-page__category--active': activeCategoryId === category.id }"
              @click="selectCategory(category.id)"
            >
              <span class="kb-page__category-name">{{ category.name }}</span>
              <span class="kb-page__category-count">{{ category.articleCount }}</span>
            </button>
            <ElButton
              v-if="isAdmin"
              link
              size="small"
              class="kb-page__category-edit"
              @click="startEditCategory(category)"
            >编辑</ElButton>
          </li>
        </ul>
        <ElButton v-if="isAdmin" size="small" plain @click="startCreateCategory">新建分类</ElButton>
      </aside>

      <div class="kb-page__main">
        <div v-if="loading" class="kb-page__state">
          <ElSkeleton :rows="6" animated />
        </div>
        <template v-else>
          <p class="kb-page__count">共 {{ total }} 篇</p>
          <KbArticleList :articles="articles" :show-status="manageMode" empty-text="没有匹配的文章" />
          <ElPagination
            v-if="total > PAGE_SIZE"
            v-model:current-page="page"
            class="kb-page__pagination"
            :page-size="PAGE_SIZE"
            :total="total"
            layout="prev, pager, next, total"
            @current-change="load"
          />
        </template>
      </div>
    </div>

    <KbArticleEditor
      v-model="editorVisible"
      :article="null"
      :scope-options="scopeOptions"
      :categories="categories"
      :saving="saving"
      @submit="createArticle"
    />
    <KbCategoryDialog
      v-model="categoryDialogVisible"
      :category="editingCategory"
      :saving="savingCategory"
      @submit="saveCategory"
    />
  </section>
</template>

<style scoped>
.kb-page {
  padding: 24px;
  max-width: 1180px;
  margin: 0 auto;
}

.kb-page__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  margin-bottom: 14px;
}

.kb-page__title {
  margin: 0 0 6px;
  font-size: 22px;
  font-weight: 650;
}

.kb-page__hint {
  margin: 0;
  max-width: 720px;
  color: var(--ha-text-secondary);
  font-size: 13px;
}

.kb-page__actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-shrink: 0;
}

.kb-page__alert {
  margin-bottom: 12px;
}

.kb-page__search {
  display: flex;
  gap: 8px;
  max-width: 560px;
  margin-bottom: 8px;
}

.kb-page__tabs {
  margin-bottom: 4px;
}

.kb-page__body {
  display: flex;
  align-items: flex-start;
  gap: 24px;
}

.kb-page__aside {
  width: 200px;
  flex-shrink: 0;
  padding: 12px 14px;
  border: 1px solid var(--ha-border);
  border-radius: 10px;
  background: var(--ha-panel);
}

.kb-page__aside-title {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 600;
}

.kb-page__categories {
  margin: 0 0 10px;
  padding: 0;
  list-style: none;
}

.kb-page__category-row {
  display: flex;
  align-items: center;
  gap: 4px;
}

.kb-page__category {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: 6px;
  background: none;
  color: var(--ha-text);
  font-size: 13px;
  cursor: pointer;
  text-align: left;
}

.kb-page__category:hover {
  background: var(--ha-hover, #f2f5f9);
}

.kb-page__category--active {
  background: var(--ha-primary-soft, #eaf2ff);
  color: var(--ha-primary);
  font-weight: 600;
}

.kb-page__category-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kb-page__category-count {
  color: var(--ha-text-secondary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.kb-page__category-edit {
  flex-shrink: 0;
}

.kb-page__main {
  flex: 1;
  min-width: 0;
  padding: 4px 18px 16px;
  border: 1px solid var(--ha-border);
  border-radius: 10px;
  background: var(--ha-panel);
}

.kb-page__count {
  margin: 8px 0 0;
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.kb-page__state {
  padding: 8px 0;
}

.kb-page__pagination {
  margin-top: 12px;
  justify-content: flex-end;
}

@media (max-width: 760px) {
  .kb-page {
    padding: 16px;
  }

  .kb-page__header {
    flex-direction: column;
    gap: 12px;
  }

  .kb-page__body {
    flex-direction: column;
  }

  .kb-page__aside {
    width: 100%;
  }
}
</style>
