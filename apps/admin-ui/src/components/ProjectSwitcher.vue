<script setup lang="ts">
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import { ElOption, ElSelect } from 'element-plus'
import type { ProjectSummary } from '@hundred-artisans/shared'
import { accessRoleLabel } from '../pages/projects/project-ui'

const props = defineProps<{
  projects: ProjectSummary[]
  currentId: number
}>()

const router = useRouter()

const current = computed(() => props.projects.find((project) => project.id === props.currentId))

function onChange(projectId: number): void {
  if (projectId === props.currentId) return
  void router.push(`/projects/${projectId}`)
}
</script>

<template>
  <ElSelect
    v-if="projects.length > 1"
    :model-value="currentId"
    class="project-switcher"
    aria-label="切换项目"
    placeholder="切换项目"
    @update:model-value="onChange(Number($event))"
  >
    <ElOption
      v-for="project in projects"
      :key="project.id"
      :value="project.id"
      :label="project.name"
    >
      <span class="project-switcher__option">
        <span>{{ project.name }}</span>
        <span class="project-switcher__role">{{ accessRoleLabel(project.accessRole) }}</span>
      </span>
    </ElOption>
  </ElSelect>
  <span v-else-if="current !== undefined" class="project-switcher__single">{{ current.name }}</span>
</template>

<style scoped>
.project-switcher {
  width: 220px;
}

.project-switcher__option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.project-switcher__role {
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.project-switcher__single {
  color: var(--ha-text-secondary);
  font-size: 13px;
}
</style>
