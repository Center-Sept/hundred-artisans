<script setup lang="ts">
import { computed, onUnmounted, reactive, ref, watch } from 'vue'
import {
  ElAlert,
  ElButton,
  ElDialog,
  ElEmpty,
  ElForm,
  ElFormItem,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElSelect,
  ElSkeleton,
  ElTable,
  ElTableColumn,
  ElTag,
} from 'element-plus'
import type {
  ProjectDetail,
  ProjectMember,
  ProjectMemberCandidate,
  ProjectRole,
} from '@hundred-artisans/shared'
import { api } from '../../api'
import { formatDateTime, projectRoleLabel, projectRoleTag } from './project-ui'

const props = defineProps<{ project: ProjectDetail }>()
const emit = defineEmits<{ changed: [] }>()

/** The gateway ignores shorter queries too; the UI must not even ask. */
const MIN_SEARCH_LENGTH = 2
/** Debounce before a remote candidate lookup, so typing does not query per keystroke. */
const SEARCH_DEBOUNCE_MS = 300
/** Hard cap on displayed candidates; the gateway also returns at most ten. */
const MAX_CANDIDATES = 10

/** Stable gateway error codes mapped to admin-facing text. */
const MEMBER_ERROR_MESSAGES: Record<string, string> = {
  last_owner: '项目至少保留一名负责人',
  member_exists: '该用户已经是项目成员',
  forbidden: '你没有权限管理该项目的成员',
  not_found: '项目或成员已不存在，请刷新后重试',
  invalid_user: '该用户不存在或已被删除',
  user_disabled: '该账号已停用，不能加入项目',
  invalid_role: '项目角色不合法，请刷新后重试',
  invalid_request: '请求参数不合法，请刷新后重试',
}

const members = ref<ProjectMember[]>([])
const loading = ref(false)
/** True once a member list was applied; drives skeleton vs. failure state. */
const loaded = ref(false)
const loadError = ref('')
/** In-flight row action per user id; other rows stay operable. */
const busyUsers = ref<Record<number, boolean>>({})
/** Monotonic token so only the newest member-list response is applied. */
let loadToken = 0

const canManage = computed(() => props.project.canManageMembers)

/** Owners first; sort is stable, so the server order is kept within each group. */
const orderedMembers = computed<ProjectMember[]>(() => {
  const rank = (member: ProjectMember): number => (member.role === 'owner' ? 0 : 1)
  return [...members.value].sort((left, right) => rank(left) - rank(right))
})

const emptyDescription = computed(() =>
  canManage.value ? '暂无项目成员，点击「添加成员」添加' : '暂无项目成员',
)

/** Only the stable `code` is read: server messages may carry runtime internals. */
function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

function memberErrorMessage(error: unknown, fallback: string): string {
  const code = errorCodeOf(error)
  return code === undefined ? fallback : (MEMBER_ERROR_MESSAGES[code] ?? fallback)
}

function isBusy(userId: number): boolean {
  return busyUsers.value[userId] === true
}

function setBusy(userId: number, busy: boolean): void {
  const next = { ...busyUsers.value }
  if (busy) next[userId] = true
  else delete next[userId]
  busyUsers.value = next
}

/** Table slots hand back Element Plus's loose row type; narrow it to our model. */
function asMember(row: unknown): ProjectMember {
  return row as ProjectMember
}

async function loadMembers(): Promise<void> {
  const token = ++loadToken
  loading.value = true
  try {
    const result = await api.listProjectMembers(props.project.id)
    if (token !== loadToken) return
    members.value = result.members
    loaded.value = true
    loadError.value = ''
  } catch {
    if (token !== loadToken) return
    // A failed refresh keeps the table that is already on screen; only a first
    // load replaces it with the retry state.
    loadError.value = '成员列表加载失败，请重试'
  } finally {
    if (token === loadToken) loading.value = false
  }
}

/** Shared dangerous-confirm helper for role changes and removals. */
async function confirmDanger(message: string, title: string): Promise<boolean> {
  try {
    await ElMessageBox.confirm(message, title, {
      confirmButtonText: '确定',
      cancelButtonText: '取消',
      type: 'warning',
      confirmButtonType: 'danger',
      closeOnClickModal: false,
    })
    return true
  } catch {
    return false
  }
}

async function refreshAfterWrite(): Promise<void> {
  await loadMembers()
  emit('changed')
}

async function handleRoleSelection(member: ProjectMember, value: unknown): Promise<void> {
  if (value !== 'owner' && value !== 'member') return
  if (value === member.role || isBusy(member.userId)) return
  const confirmed = await confirmDanger(
    `将 ${member.displayName}（${member.username}）的项目角色从「${projectRoleLabel(member.role)}」改为「${projectRoleLabel(value)}」？`,
    '修改项目角色',
  )
  // The list may have refreshed while the confirm dialog was open.
  if (!confirmed || isBusy(member.userId)) return
  setBusy(member.userId, true)
  try {
    await api.updateProjectMemberRole(props.project.id, member.userId, value)
    ElMessage.success(`已将 ${member.displayName} 设为${projectRoleLabel(value)}`)
    await refreshAfterWrite()
  } catch (error) {
    ElMessage.error(memberErrorMessage(error, '修改项目角色失败，请稍后重试'))
    // The member may have disappeared elsewhere; reconcile list and header counts.
    if (errorCodeOf(error) === 'not_found') {
      await loadMembers()
      emit('changed')
    }
  } finally {
    setBusy(member.userId, false)
  }
}

async function removeMember(member: ProjectMember): Promise<void> {
  if (isBusy(member.userId)) return
  const confirmed = await confirmDanger(
    `将 ${member.displayName}（${member.username}）移出项目「${props.project.name}」？此操作不可撤销。`,
    '移除成员',
  )
  if (!confirmed || isBusy(member.userId)) return
  setBusy(member.userId, true)
  try {
    await api.removeProjectMember(props.project.id, member.userId)
    ElMessage.success(`已将 ${member.displayName} 移出项目`)
    await refreshAfterWrite()
  } catch (error) {
    ElMessage.error(memberErrorMessage(error, '移除成员失败，请稍后重试'))
    if (errorCodeOf(error) === 'not_found') {
      await loadMembers()
      emit('changed')
    }
  } finally {
    setBusy(member.userId, false)
  }
}

// ---- Add-member dialog -------------------------------------------------

const addVisible = ref(false)
const addSubmitting = ref(false)
const addError = ref('')
const candidates = ref<ProjectMemberCandidate[]>([])
const candidateLoading = ref(false)
const searchError = ref('')
const addForm = reactive<{ userId: number | null; role: ProjectRole }>({
  userId: null,
  role: 'member',
})
let searchTimer: ReturnType<typeof setTimeout> | null = null
/** Monotonic token so only the newest candidate response is applied. */
let searchToken = 0

function clearSearchTimer(): void {
  if (searchTimer !== null) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
}

function resetCandidates(): void {
  searchToken += 1
  candidates.value = []
  candidateLoading.value = false
  searchError.value = ''
}

function resetAddDialog(): void {
  clearSearchTimer()
  resetCandidates()
  addSubmitting.value = false
  addError.value = ''
  addForm.userId = null
  addForm.role = 'member'
}

function openAddDialog(): void {
  resetAddDialog()
  addVisible.value = true
}

// Closing (cancel, success, or route change) must not let a pending lookup land.
watch(addVisible, (visible) => {
  if (!visible) {
    clearSearchTimer()
    resetCandidates()
  }
})

async function runCandidateSearch(query: string): Promise<void> {
  const token = ++searchToken
  candidateLoading.value = true
  searchError.value = ''
  try {
    const result = await api.searchMemberCandidates(props.project.id, query)
    if (token !== searchToken) return
    candidates.value = result.candidates.slice(0, MAX_CANDIDATES)
  } catch {
    if (token !== searchToken) return
    candidates.value = []
    searchError.value = '候选搜索失败，请稍后重试'
  } finally {
    if (token === searchToken) candidateLoading.value = false
  }
}

/** Remote-search entry: debounced; queries shorter than two characters never leave the page. */
function scheduleCandidateSearch(rawQuery: string): void {
  const query = rawQuery.trim()
  clearSearchTimer()
  if (query.length < MIN_SEARCH_LENGTH) {
    resetCandidates()
    return
  }
  searchTimer = setTimeout(() => {
    searchTimer = null
    void runCandidateSearch(query)
  }, SEARCH_DEBOUNCE_MS)
}

async function submitAdd(): Promise<void> {
  if (addSubmitting.value) return
  addError.value = ''
  if (addForm.userId === null) {
    addError.value = '请选择要添加的成员'
    return
  }
  addSubmitting.value = true
  try {
    await api.addProjectMember(props.project.id, addForm.userId, addForm.role)
    clearSearchTimer()
    addVisible.value = false
    ElMessage.success('已添加成员')
    await refreshAfterWrite()
  } catch (error) {
    addError.value = memberErrorMessage(error, '添加成员失败，请稍后重试')
  } finally {
    addSubmitting.value = false
  }
}

// Declared after the dialog state: the immediate run must not touch it in TDZ.
watch(
  () => props.project.id,
  () => {
    members.value = []
    loaded.value = false
    loadError.value = ''
    busyUsers.value = {}
    addVisible.value = false
    resetAddDialog()
    void loadMembers()
  },
  { immediate: true },
)

onUnmounted(clearSearchTimer)
</script>

<template>
  <section class="members-tab">
    <header class="members-tab__toolbar">
      <span class="members-tab__count">共 {{ members.length }} 名成员</span>
      <ElButton v-if="canManage" type="primary" @click="openAddDialog">添加成员</ElButton>
    </header>

    <ElAlert
      v-if="!loaded && loadError !== ''"
      :title="loadError"
      type="error"
      :closable="false"
      show-icon
    >
      <template #default>
        <ElButton size="small" @click="loadMembers()">重试</ElButton>
      </template>
    </ElAlert>

    <div v-else-if="!loaded" class="members-tab__state">
      <ElSkeleton :rows="4" animated />
    </div>

    <template v-else>
      <ElAlert
        v-if="loadError !== ''"
        class="members-tab__refresh-error"
        :title="loadError"
        type="warning"
        :closable="false"
        show-icon
      >
        <template #default>
          <ElButton size="small" @click="loadMembers()">重试</ElButton>
        </template>
      </ElAlert>

      <ElEmpty v-if="orderedMembers.length === 0" :description="emptyDescription" />

      <ElTable
        v-else
        v-loading="loading"
        :data="orderedMembers"
        row-key="userId"
        border
      >
        <ElTableColumn prop="displayName" label="姓名" min-width="120" />
        <ElTableColumn label="账号" min-width="140">
          <template #default="scope">
            <code class="members-tab__username">{{ asMember(scope.row).username }}</code>
          </template>
        </ElTableColumn>
        <ElTableColumn label="项目角色" min-width="140">
          <template #default="scope">
            <ElSelect
              v-if="canManage"
              class="members-tab__role-select"
              size="small"
              :model-value="asMember(scope.row).role"
              :disabled="isBusy(asMember(scope.row).userId)"
              :loading="isBusy(asMember(scope.row).userId)"
              :aria-label="`修改 ${asMember(scope.row).displayName} 的项目角色`"
              @change="handleRoleSelection(asMember(scope.row), $event)"
            >
              <ElOption label="负责人" value="owner" />
              <ElOption label="成员" value="member" />
            </ElSelect>
            <ElTag
              v-else
              :type="projectRoleTag(asMember(scope.row).role)"
              size="small"
            >
              {{ projectRoleLabel(asMember(scope.row).role) }}
            </ElTag>
          </template>
        </ElTableColumn>
        <ElTableColumn label="全局角色" width="110">
          <template #default="scope">
            <ElTag
              v-if="asMember(scope.row).isAdmin"
              type="danger"
              size="small"
              effect="plain"
            >
              管理员
            </ElTag>
            <span v-else class="members-tab__muted">—</span>
          </template>
        </ElTableColumn>
        <ElTableColumn label="账号状态" width="110">
          <template #default="scope">
            <ElTag :type="asMember(scope.row).status === 'active' ? 'success' : 'info'">
              {{ asMember(scope.row).status === 'active' ? '启用' : '停用' }}
            </ElTag>
          </template>
        </ElTableColumn>
        <ElTableColumn label="加入时间" min-width="170">
          <template #default="scope">
            {{ formatDateTime(asMember(scope.row).createdAt) }}
          </template>
        </ElTableColumn>
        <ElTableColumn v-if="canManage" label="操作" width="100">
          <template #default="scope">
            <ElButton
              link
              type="danger"
              :loading="isBusy(asMember(scope.row).userId)"
              :disabled="isBusy(asMember(scope.row).userId)"
              :aria-label="`移除成员 ${asMember(scope.row).displayName}`"
              @click="removeMember(asMember(scope.row))"
            >
              移除
            </ElButton>
          </template>
        </ElTableColumn>
      </ElTable>
    </template>

    <ElDialog
      v-model="addVisible"
      title="添加成员"
      width="460px"
      :close-on-click-modal="!addSubmitting"
      :close-on-press-escape="!addSubmitting"
      :show-close="!addSubmitting"
      @closed="resetAddDialog"
    >
      <ElAlert
        v-if="addError !== ''"
        class="members-tab__dialog-error"
        :title="addError"
        type="error"
        show-icon
        :closable="false"
      />
      <ElForm label-width="80px" @submit.prevent="submitAdd">
        <ElFormItem label="用户">
          <ElSelect
            v-model="addForm.userId"
            class="members-tab__field"
            filterable
            remote
            :remote-method="scheduleCandidateSearch"
            :loading="candidateLoading"
            placeholder="输入姓名或账号搜索"
            no-data-text="输入姓名或账号至少 2 个字符"
            aria-label="搜索要添加的用户"
          >
            <ElOption
              v-for="candidate in candidates"
              :key="candidate.id"
              :label="`${candidate.displayName}（${candidate.username}）`"
              :value="candidate.id"
            />
          </ElSelect>
          <p v-if="searchError !== ''" class="members-tab__hint members-tab__hint--error">
            {{ searchError }}
          </p>
          <p v-else class="members-tab__hint">
            输入姓名或账号至少 2 个字符；最多显示 10 条候选。
          </p>
        </ElFormItem>
        <ElFormItem label="项目角色">
          <ElSelect
            v-model="addForm.role"
            class="members-tab__field"
            aria-label="新成员的项目角色"
          >
            <ElOption label="负责人" value="owner" />
            <ElOption label="成员" value="member" />
          </ElSelect>
        </ElFormItem>
      </ElForm>
      <template #footer>
        <ElButton :disabled="addSubmitting" @click="addVisible = false">取消</ElButton>
        <ElButton type="primary" :loading="addSubmitting" @click="submitAdd">添加</ElButton>
      </template>
    </ElDialog>
  </section>
</template>

<style scoped>
.members-tab {
  padding-top: 8px;
}

.members-tab__toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}

.members-tab__count {
  color: var(--ha-text-secondary);
  font-size: 13px;
}

.members-tab__state {
  padding: 12px 4px;
}

.members-tab__refresh-error,
.members-tab__dialog-error {
  margin-bottom: 14px;
}

.members-tab__username {
  font-family: Menlo, Monaco, Consolas, monospace;
  font-size: 13px;
}

.members-tab__muted {
  color: var(--ha-text-secondary);
}

.members-tab__role-select {
  width: 110px;
}

.members-tab__field {
  width: 100%;
}

.members-tab__hint {
  margin: 6px 0 0;
  width: 100%;
  font-size: 12px;
  line-height: 1.4;
  color: var(--ha-text-secondary);
}

.members-tab__hint--error {
  color: var(--el-color-danger);
}
</style>
