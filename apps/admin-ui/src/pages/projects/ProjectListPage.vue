<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import {
  ElAlert,
  ElButton,
  ElDialog,
  ElEmpty,
  ElForm,
  ElFormItem,
  ElInput,
  ElMessage,
  ElSkeleton,
  ElTag,
} from 'element-plus'
import type { FormInstance } from 'element-plus'
import type { ProjectSummary } from '@hundred-artisans/shared'
import { api, ApiError } from '../../api'
import { currentUser } from '../../session'
import { recentProjectId } from '../../project-context'
import { accessRoleLabel, accessRoleTag, formatDateTime } from './project-ui'

const router = useRouter()
const projects = ref<ProjectSummary[]>([])
const loading = ref(true)
const error = ref<string | null>(null)
const creating = ref(false)
const createVisible = ref(false)
const formRef = ref<FormInstance>()

const form = reactive({ name: '', description: '' })

const isAdmin = computed(() => currentUser.value?.isAdmin !== false)
const recentId = computed(() => {
  const user = currentUser.value
  return user === null ? null : recentProjectId(user.id)
})

async function load(): Promise<void> {
  loading.value = true
  error.value = null
  try {
    const result = await api.listProjects()
    projects.value = result.projects
  } catch {
    error.value = '项目列表加载失败，请检查网络后重试'
  } finally {
    loading.value = false
  }
}

onMounted(() => void load())

function openCreate(): void {
  form.name = ''
  form.description = ''
  createVisible.value = true
}

async function submitCreate(): Promise<void> {
  const name = form.name.trim()
  if (name === '') {
    ElMessage.warning('请填写项目名称')
    return
  }
  if (name.length > 50) {
    ElMessage.warning('项目名称最多 50 个字符')
    return
  }
  creating.value = true
  try {
    const result = await api.createProject({
      name,
      description: form.description.trim(),
    })
    createVisible.value = false
    ElMessage.success(`已创建项目「${result.project.name}」`)
    await router.push(`/projects/${result.project.id}`)
  } catch (caught) {
    if (caught instanceof ApiError && caught.code === 'name_taken') {
      ElMessage.error('项目名称已存在，请换一个')
    } else if (caught instanceof ApiError && caught.code === 'invalid_name') {
      ElMessage.error('项目名称不合法')
    } else if (caught instanceof ApiError && caught.code === 'forbidden') {
      ElMessage.error('只有管理员可以创建项目')
    } else {
      ElMessage.error('创建失败，请稍后重试')
    }
  } finally {
    creating.value = false
  }
}
</script>

<template>
  <section class="projects-page">
    <header class="projects-page__header">
      <div>
        <h1>项目</h1>
        <p>按项目组织成员、登记企业系统配置，并查看智能体能力供给状态。</p>
      </div>
      <ElButton v-if="isAdmin" type="primary" @click="openCreate">新建项目</ElButton>
    </header>

    <div v-if="loading" class="projects-page__state">
      <ElSkeleton :rows="5" animated />
    </div>

    <ElAlert v-else-if="error !== null" :title="error" type="warning" :closable="false" show-icon>
      <template #default>
        <ElButton size="small" type="primary" @click="load">重新加载</ElButton>
      </template>
    </ElAlert>

    <ElEmpty v-else-if="projects.length === 0" description="还没有可访问的项目">
      <ElButton v-if="isAdmin" type="primary" @click="openCreate">新建第一个项目</ElButton>
      <span v-else class="projects-page__hint">请联系管理员把你加入项目。</span>
    </ElEmpty>

    <div v-else class="projects-grid">
      <article
        v-for="project in projects"
        :key="project.id"
        class="project-card"
        :class="{ 'project-card--recent': recentId === project.id }"
        tabindex="0"
        role="link"
        @click="router.push(`/projects/${project.id}`)"
        @keydown.enter="router.push(`/projects/${project.id}`)"
      >
        <div class="project-card__top">
          <h2 class="project-card__name">{{ project.name }}</h2>
          <ElTag size="small" :type="accessRoleTag(project.accessRole)">
            {{ accessRoleLabel(project.accessRole) }}
          </ElTag>
        </div>
        <p class="project-card__description">
          {{ project.description === '' ? '暂无项目说明' : project.description }}
        </p>
        <dl class="project-card__stats">
          <div>
            <dt>成员</dt>
            <dd>{{ project.memberCount }}</dd>
          </div>
          <div>
            <dt>负责人</dt>
            <dd>{{ project.ownerCount }}</dd>
          </div>
          <div>
            <dt>集成</dt>
            <dd>{{ project.integrationEnabledCount }} / {{ project.integrationTotal }}</dd>
          </div>
        </dl>
        <footer class="project-card__footer">
          <span v-if="project.isSystem">系统默认项目</span>
          <span v-else>更新于 {{ formatDateTime(project.updatedAt) }}</span>
        </footer>
      </article>
    </div>

    <ElDialog v-model="createVisible" title="新建项目" width="460px">
      <ElForm ref="formRef" :model="form" label-position="top" @submit.prevent="submitCreate">
        <ElFormItem label="项目名称" required>
          <ElInput
            v-model="form.name"
            maxlength="50"
            show-word-limit
            placeholder="例如：企业运维"
            autofocus
          />
        </ElFormItem>
        <ElFormItem label="项目说明">
          <ElInput
            v-model="form.description"
            type="textarea"
            :rows="3"
            maxlength="200"
            show-word-limit
            placeholder="这个项目负责什么、有哪些成员"
          />
        </ElFormItem>
      </ElForm>
      <template #footer>
        <ElButton @click="createVisible = false">取消</ElButton>
        <ElButton type="primary" :loading="creating" @click="submitCreate">创建</ElButton>
      </template>
    </ElDialog>
  </section>
</template>

<style scoped>
.projects-page {
  padding: 24px;
  max-width: 1180px;
  margin: 0 auto;
}

.projects-page__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  margin-bottom: 20px;
}

.projects-page__header h1 {
  margin: 0 0 6px;
  font-size: 22px;
  font-weight: 650;
}

.projects-page__header p {
  margin: 0;
  color: var(--ha-text-secondary);
  font-size: 14px;
}

.projects-page__state {
  padding: 24px;
}

.projects-page__hint {
  color: var(--ha-text-secondary);
  font-size: 13px;
}

.projects-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 16px;
}

.project-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 18px;
  border: 1px solid var(--ha-border);
  border-radius: var(--ha-radius);
  background: var(--ha-panel);
  cursor: pointer;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.project-card:hover,
.project-card:focus-visible {
  border-color: var(--ha-primary);
  box-shadow: 0 6px 18px rgba(26, 35, 44, 0.08);
  outline: none;
}

.project-card--recent {
  border-left: 3px solid var(--ha-primary);
}

.project-card__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.project-card__name {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
}

.project-card__description {
  margin: 0;
  min-height: 40px;
  color: var(--ha-text-secondary);
  font-size: 13px;
  line-height: 1.5;
}

.project-card__stats {
  display: flex;
  gap: 24px;
  margin: 2px 0 0;
}

.project-card__stats div {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.project-card__stats dt {
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.project-card__stats dd {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.project-card__footer {
  padding-top: 8px;
  border-top: 1px solid var(--ha-border);
  color: var(--ha-text-secondary);
  font-size: 12px;
}

@media (max-width: 760px) {
  .projects-page {
    padding: 16px;
  }

  .projects-page__header {
    flex-direction: column;
    gap: 12px;
  }
}
</style>
