<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import {
  ElAlert,
  ElButton,
  ElMessage,
  ElMessageBox,
  ElSkeleton,
  ElTabPane,
  ElTabs,
  ElTag,
} from 'element-plus'
import type { ProjectDetail, ProjectSummary } from '@hundred-artisans/shared'
import { api, ApiError } from '../../api'
import { rememberProject } from '../../project-context'
import { currentUser } from '../../session'
import ProjectSwitcher from '../../components/ProjectSwitcher.vue'
import ContextTab from './ContextTab.vue'
import IntegrationsTab from './IntegrationsTab.vue'
import KnowledgeTab from './KnowledgeTab.vue'
import MembersTab from './MembersTab.vue'
import ReadinessTab from './ReadinessTab.vue'
import { accessRoleLabel, accessRoleTag } from './project-ui'

type TabKey = 'members' | 'integrations' | 'readiness' | 'knowledge' | 'context'

const route = useRoute()
const router = useRouter()

const projectId = computed(() => {
  const raw = route.params.projectId
  return typeof raw === 'string' && /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : null
})
const project = ref<ProjectDetail | null>(null)
const projects = ref<ProjectSummary[]>([])
const loading = ref(true)
const error = ref<string | null>(null)
const deleting = ref(false)

function normalizeTab(value: unknown): TabKey {
  return value === 'integrations' ||
    value === 'readiness' ||
    value === 'knowledge' ||
    value === 'context'
    ? value
    : 'members'
}

const activeTab = ref<TabKey>(normalizeTab(route.query.tab))
watch(
  () => route.query.tab,
  (value) => {
    activeTab.value = normalizeTab(value)
  },
)

function onTabChange(name: string | number): void {
  const tab = normalizeTab(name)
  void router.replace({
    query: { ...route.query, tab: tab === 'members' ? undefined : tab },
  })
}

// 快速切换项目时，较早的请求可能较晚返回；只允许最新一次 load 写回页面状态。
let loadSeq = 0

async function load(): Promise<void> {
  const id = projectId.value
  const seq = ++loadSeq
  if (id === null) {
    project.value = null
    loading.value = false
    error.value = '项目不存在'
    return
  }
  loading.value = true
  error.value = null
  try {
    const [detail, list] = await Promise.all([api.getProject(id), api.listProjects()])
    if (seq !== loadSeq) return
    project.value = detail.project
    projects.value = list.projects
    const user = currentUser.value
    if (user !== null) rememberProject(user.id, id)
  } catch (caught) {
    if (seq !== loadSeq) return
    project.value = null
    if (caught instanceof ApiError && caught.status === 404) {
      error.value = '项目不存在，或你没有访问权限'
    } else {
      error.value = '项目加载失败，请检查网络后重试'
    }
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

watch(projectId, () => void load(), { immediate: true })

async function refreshHeader(): Promise<void> {
  const id = projectId.value
  if (id === null) return
  try {
    const [detail, list] = await Promise.all([api.getProject(id), api.listProjects()])
    if (projectId.value !== id) return
    project.value = detail.project
    projects.value = list.projects
  } catch {
    // 页头刷新失败不打断正在编辑的 tab；保留旧值。
  }
}

async function removeProject(): Promise<void> {
  const current = project.value
  if (current === null || !current.canDelete || deleting.value) return
  let confirmation: string
  try {
    const result = await ElMessageBox.prompt(
      `删除后不可恢复。请输入项目名「${current.name}」确认：`,
      '删除项目',
      {
        type: 'warning',
        confirmButtonText: '删除项目',
        cancelButtonText: '取消',
        confirmButtonType: 'danger',
        inputValidator: (value) => value === current.name || '项目名不匹配',
      },
    )
    confirmation = result.value
  } catch {
    return
  }
  if (projectId.value !== current.id) return
  deleting.value = true
  try {
    await api.deleteProject(current.id, confirmation)
    ElMessage.success(`已删除项目「${current.name}」`)
    await router.push('/projects')
  } catch (caught) {
    if (caught instanceof ApiError) {
      const messages: Record<string, string> = {
        confirm_mismatch: '项目名不匹配，未删除',
        system_project: '系统默认项目不能删除',
        forbidden: '只有管理员可以删除项目',
        not_found: '项目已不存在',
      }
      ElMessage.error(messages[caught.code] ?? '删除失败，请稍后重试')
    } else {
      ElMessage.error('删除失败，请稍后重试')
    }
  } finally {
    deleting.value = false
  }
}
</script>

<template>
  <section class="project-page">
    <div v-if="loading" class="project-page__state">
      <ElSkeleton :rows="6" animated />
    </div>

    <ElAlert
      v-else-if="error !== null"
      :title="error"
      type="warning"
      :closable="false"
      show-icon
    >
      <template #default>
        <div class="project-page__actions">
          <ElButton size="small" @click="router.push('/projects')">返回项目列表</ElButton>
          <ElButton size="small" type="primary" @click="load">重新加载</ElButton>
        </div>
      </template>
    </ElAlert>

    <template v-else-if="project !== null">
      <header class="project-header">
        <div class="project-header__top">
          <div class="project-header__identity">
            <RouterLink to="/projects" class="project-header__back">← 项目列表</RouterLink>
            <h1 class="project-header__name">
              {{ project.name }}
              <ElTag v-if="project.isSystem" size="small" type="info">系统默认</ElTag>
              <ElTag size="small" :type="accessRoleTag(project.accessRole)">
                {{ accessRoleLabel(project.accessRole) }}
              </ElTag>
            </h1>
            <p class="project-header__description">
              {{ project.description === '' ? '暂无项目说明' : project.description }}
            </p>
          </div>
          <div class="project-header__aside">
            <ProjectSwitcher :projects="projects" :current-id="project.id" />
            <ElButton
              v-if="project.canDelete"
              type="danger"
              plain
              :loading="deleting"
              @click="removeProject"
            >删除项目</ElButton>
          </div>
        </div>
        <dl class="project-header__stats">
          <div>
            <dt>成员</dt>
            <dd>{{ project.memberCount }}</dd>
          </div>
          <div>
            <dt>负责人</dt>
            <dd>{{ project.ownerCount }}</dd>
          </div>
          <div>
            <dt>所属组织</dt>
            <dd>{{ project.orgUnitName === null ? '未绑定' : project.orgUnitName }}</dd>
          </div>
          <div>
            <dt>已启用集成</dt>
            <dd>{{ project.integrationEnabledCount }} / {{ project.integrationTotal }}</dd>
          </div>
          <div>
            <dt>最近更新</dt>
            <dd>{{ project.updatedAt.slice(0, 10) }}</dd>
          </div>
        </dl>
      </header>

      <ElTabs :model-value="activeTab" class="project-tabs" @tab-change="onTabChange">
        <ElTabPane label="成员" name="members">
          <MembersTab :project="project" @changed="refreshHeader" />
        </ElTabPane>
        <ElTabPane label="企业系统" name="integrations">
          <IntegrationsTab :project="project" @changed="refreshHeader" />
        </ElTabPane>
        <ElTabPane label="能力就绪" name="readiness">
          <ReadinessTab :project="project" />
        </ElTabPane>
        <ElTabPane label="知识库" name="knowledge">
          <KnowledgeTab :project="project" />
        </ElTabPane>
        <ElTabPane label="上下文" name="context">
          <ContextTab :project="project" />
        </ElTabPane>
      </ElTabs>
    </template>
  </section>
</template>

<style scoped>
.project-page {
  padding: 24px;
  max-width: 1180px;
  margin: 0 auto;
}

.project-page__state {
  padding: 24px;
}

.project-page__actions {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}

.project-header {
  margin-bottom: 16px;
}

.project-header__top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
}

.project-header__identity {
  min-width: 0;
}

.project-header__back {
  color: var(--ha-text-secondary);
  font-size: 13px;
  text-decoration: none;
}

.project-header__back:hover {
  color: var(--ha-primary);
}

.project-header__name {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 8px 0 6px;
  font-size: 22px;
  font-weight: 650;
}

.project-header__description {
  margin: 0;
  color: var(--ha-text-secondary);
  font-size: 14px;
}

.project-header__aside {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-shrink: 0;
}

.project-header__stats {
  display: flex;
  gap: 32px;
  margin: 18px 0 0;
  padding: 14px 18px;
  border: 1px solid var(--ha-border);
  border-radius: 10px;
  background: var(--ha-panel);
}

.project-header__stats div {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.project-header__stats dt {
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.project-header__stats dd {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.project-tabs {
  padding: 4px 18px 18px;
  border: 1px solid var(--ha-border);
  border-radius: 10px;
  background: var(--ha-panel);
}

@media (max-width: 760px) {
  .project-page {
    padding: 16px;
  }

  .project-header__top {
    flex-direction: column;
    gap: 12px;
  }

  .project-header__aside {
    width: 100%;
    justify-content: space-between;
  }

  .project-header__stats {
    flex-wrap: wrap;
    gap: 18px;
  }
}
</style>
