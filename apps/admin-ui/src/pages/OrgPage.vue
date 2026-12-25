<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import {
  ElAlert,
  ElButton,
  ElCheckbox,
  ElDatePicker,
  ElDialog,
  ElEmpty,
  ElForm,
  ElFormItem,
  ElInput,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElSelect,
  ElSkeleton,
  ElTable,
  ElTableColumn,
  ElTag,
  ElTree,
} from 'element-plus'
import type { TreeInstance } from 'element-plus'
import {
  ORG_UNIT_KIND_LABELS,
  ORG_UNIT_KINDS,
  type MyOrgMembership,
  type OrgBoundProject,
  type OrgMembershipCandidate,
  type OrgMembershipRole,
  type OrgMembershipView,
  type OrgUnitDetail,
  type OrgUnitKind,
  type OrgUnitNode,
  type ProjectSummary,
} from '@hundred-artisans/shared'
import { api, ApiError } from '../api'
import { currentUser } from '../session'

interface FlatUnit {
  id: number
  name: string
  depth: number
  kind: OrgUnitKind
}

const tree = ref<OrgUnitNode[]>([])
const treeLoading = ref(true)
const treeError = ref<string | null>(null)
const treeRef = ref<TreeInstance | null>(null)
const myMemberships = ref<MyOrgMembership[]>([])

const selectedId = ref<number | null>(null)
const detail = ref<OrgUnitDetail | null>(null)
const detailLoading = ref(false)
const detailError = ref<string | null>(null)

const isAdmin = computed(() => currentUser.value?.isAdmin !== false)
const canManageMembers = computed(() => detail.value?.canManageMembers === true)
const canManageUnit = computed(() => detail.value?.canManageUnit === true)

const ROLE_LABELS: Record<OrgMembershipRole, string> = {
  manager: '负责人',
  member: '成员',
}

function formatDate(value: string | null): string {
  return value === null ? '至今' : value.slice(0, 10)
}

function roleLabel(role: string): string {
  return role === 'manager' ? ROLE_LABELS.manager : ROLE_LABELS.member
}

function kindLabel(kind: string): string {
  return ORG_UNIT_KIND_LABELS[kind as OrgUnitKind] ?? kind
}

/** Table slots hand back Element Plus's loose row type; narrow it to our model. */
function asMember(row: unknown): OrgMembershipView {
  return row as OrgMembershipView
}

function flatten(nodes: readonly OrgUnitNode[], depth = 0, out: FlatUnit[] = []): FlatUnit[] {
  for (const node of nodes) {
    out.push({ id: node.id, name: node.name, depth, kind: node.kind })
    flatten(node.children, depth + 1, out)
  }
  return out
}

const flatUnits = computed(() => flatten(tree.value))

/** 面包屑：从根到当前单元的名称链。 */
const selectedPath = computed(() => {
  const target = selectedId.value
  if (target === null) return [] as string[]
  const path: string[] = []
  const walk = (nodes: readonly OrgUnitNode[], trail: string[]): boolean => {
    for (const node of nodes) {
      const next = [...trail, node.name]
      if (node.id === target) {
        path.push(...next)
        return true
      }
      if (walk(node.children, next)) return true
    }
    return false
  }
  walk(tree.value, [])
  return path
})

async function loadTree(options: { keepSelection?: boolean } = {}): Promise<void> {
  treeLoading.value = true
  treeError.value = null
  try {
    const [org, mine] = await Promise.all([api.getOrgTree(), api.getMyOrg()])
    tree.value = org.tree
    myMemberships.value = mine.memberships
    if (options.keepSelection !== true) return
    if (selectedId.value !== null && !flatUnits.value.some((unit) => unit.id === selectedId.value)) {
      selectedId.value = null
      detail.value = null
    }
    await nextTick()
    if (selectedId.value !== null) treeRef.value?.setCurrentKey(selectedId.value)
  } catch {
    treeError.value = '组织架构加载失败，请检查网络后重试'
  } finally {
    treeLoading.value = false
  }
}

async function loadDetail(unitId: number): Promise<void> {
  detailLoading.value = true
  detailError.value = null
  try {
    const result = await api.getOrgUnit(unitId)
    if (selectedId.value !== unitId) return
    detail.value = result.unit
  } catch (caught) {
    if (selectedId.value !== unitId) return
    detail.value = null
    detailError.value =
      caught instanceof ApiError && caught.status === 403
        ? '你不是该单元的成员或负责人，无法查看成员名单'
        : '组织单元加载失败，请稍后重试'
  } finally {
    if (selectedId.value === unitId) detailLoading.value = false
  }
}

function selectUnit(unitId: number | null): void {
  selectedId.value = unitId
  if (unitId === null) {
    detail.value = null
    return
  }
  void loadDetail(unitId)
}

function onNodeClick(node: OrgUnitNode): void {
  selectUnit(node.id)
}

onMounted(() => void loadTree())

// —— 新建 / 编辑单元 ——

const unitDialog = reactive({
  visible: false,
  mode: 'create' as 'create' | 'edit',
  id: 0,
  parentId: null as number | null,
  name: '',
  kind: 'department' as OrgUnitKind,
  sort: 0,
})
const unitSaving = ref(false)

function openCreate(parentId: number | null): void {
  unitDialog.visible = true
  unitDialog.mode = 'create'
  unitDialog.id = 0
  unitDialog.parentId = parentId
  unitDialog.name = ''
  unitDialog.kind = parentId === null ? 'group' : 'department'
  unitDialog.sort = 0
}

function openEdit(): void {
  const unit = detail.value?.unit
  if (unit === undefined) return
  unitDialog.visible = true
  unitDialog.mode = 'edit'
  unitDialog.id = unit.id
  unitDialog.parentId = unit.parentId
  unitDialog.name = unit.name
  unitDialog.kind = unit.kind
  unitDialog.sort = unit.sort
}

function unitErrorText(caught: unknown): string {
  if (!(caught instanceof ApiError)) return '保存失败，请稍后重试'
  const messages: Record<string, string> = {
    name_taken: '同一上级下已有同名单元',
    forbidden: '只有管理员可以修改组织单元',
    parent_archived: '上级单元已归档，不能再创建或移动到这里',
    unit_cycle: '不能把单元移动到它自己或它的子树下',
    unit_archived: '单元已归档',
  }
  return messages[caught.code] ?? '保存失败，请稍后重试'
}

async function submitUnit(): Promise<void> {
  const name = unitDialog.name.trim()
  if (name === '') {
    ElMessage.warning('请填写单元名称')
    return
  }
  unitSaving.value = true
  try {
    if (unitDialog.mode === 'create') {
      const result = await api.createOrgUnit({
        parentId: unitDialog.parentId,
        name,
        kind: unitDialog.kind,
        sort: unitDialog.sort,
      })
      unitDialog.visible = false
      await loadTree()
      selectUnit(result.unit.id)
      ElMessage.success(`已创建「${result.unit.name}」`)
    } else {
      const result = await api.updateOrgUnit(unitDialog.id, {
        name,
        kind: unitDialog.kind,
        sort: unitDialog.sort,
      })
      unitDialog.visible = false
      await loadTree({ keepSelection: true })
      await loadDetail(result.unit.id)
      ElMessage.success('已保存')
    }
  } catch (caught) {
    ElMessage.error(unitErrorText(caught))
  } finally {
    unitSaving.value = false
  }
}

// —— 移动 ——

const moveVisible = ref(false)
const moveParentId = ref<number | null>(null)
const moveSaving = ref(false)

const moveOptions = computed(() => {
  const current = selectedId.value
  if (current === null) return flatUnits.value
  // 目标上级不能是当前单元自己，也不能落在它的子树里（否则形成环）。
  const excluded = new Set<number>()
  const collect = (nodes: readonly OrgUnitNode[], insideCurrent: boolean): void => {
    for (const node of nodes) {
      const inSubtree = insideCurrent || node.id === current
      if (inSubtree) excluded.add(node.id)
      collect(node.children, inSubtree)
    }
  }
  collect(tree.value, false)
  return flatUnits.value.filter((unit) => !excluded.has(unit.id))
})

function openMove(): void {
  moveParentId.value = detail.value?.unit.parentId ?? null
  moveVisible.value = true
}

async function submitMove(): Promise<void> {
  if (selectedId.value === null) return
  moveSaving.value = true
  try {
    await api.moveOrgUnit(selectedId.value, moveParentId.value)
    moveVisible.value = false
    await loadTree({ keepSelection: true })
    await loadDetail(selectedId.value)
    ElMessage.success('已移动单元')
  } catch (caught) {
    ElMessage.error(unitErrorText(caught))
  } finally {
    moveSaving.value = false
  }
}

// —— 归档 ——

async function archiveUnit(): Promise<void> {
  const unit = detail.value?.unit
  if (unit === undefined) return
  try {
    await ElMessageBox.confirm(
      `归档后「${unit.name}」不再出现在组织树中，历史任职记录保留。`,
      '归档组织单元',
      { type: 'warning', confirmButtonText: '归档', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await api.archiveOrgUnit(unit.id)
    selectedId.value = null
    detail.value = null
    await loadTree()
    ElMessage.success('已归档')
  } catch (caught) {
    if (caught instanceof ApiError) {
      const messages: Record<string, string> = {
        unit_has_children: '请先归档其下的子单元',
        unit_has_members: '请先结束该单元全部任职',
        unit_has_projects: '请先解绑该单元的项目',
      }
      ElMessage.error(messages[caught.code] ?? '归档失败，请稍后重试')
    } else {
      ElMessage.error('归档失败，请稍后重试')
    }
  }
}

// —— 任职 ——

const memberDialog = reactive({
  visible: false,
  q: '',
  candidates: [] as OrgMembershipCandidate[],
  searching: false,
  userId: null as number | null,
  title: '',
  role: 'member' as OrgMembershipRole,
  isPrimary: false,
  effectiveFrom: '',
  effectiveTo: '',
})
const memberSaving = ref(false)

function openAddMember(): void {
  memberDialog.visible = true
  memberDialog.q = ''
  memberDialog.candidates = []
  memberDialog.userId = null
  memberDialog.title = ''
  memberDialog.role = 'member'
  memberDialog.isPrimary = false
  memberDialog.effectiveFrom = ''
  memberDialog.effectiveTo = ''
}

let searchTimer: ReturnType<typeof setTimeout> | null = null

function searchCandidates(query: string): void {
  if (selectedId.value === null) return
  if (searchTimer !== null) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => void runSearch(query), 250)
}

async function runSearch(query: string): Promise<void> {
  const unitId = selectedId.value
  if (unitId === null) return
  memberDialog.searching = true
  try {
    const result = await api.listOrgCandidates(unitId, query)
    if (selectedId.value !== unitId) return
    memberDialog.candidates = result.candidates
  } catch {
    memberDialog.candidates = []
  } finally {
    memberDialog.searching = false
  }
}

function membershipErrorText(caught: unknown): string {
  if (!(caught instanceof ApiError)) return '操作失败，请稍后重试'
  const messages: Record<string, string> = {
    membership_overlap: '该用户在这段时间内已有同单元任职',
    membership_ended: '该任职已结束',
    user_disabled: '用户已被停用',
    invalid_user: '用户不存在',
    invalid_effective_range: '日期不合法：结束日期不能早于生效日期',
    forbidden: '没有管理该单元的权限',
  }
  return messages[caught.code] ?? '操作失败，请稍后重试'
}

async function submitMember(): Promise<void> {
  const unitId = selectedId.value
  if (unitId === null) return
  if (memberDialog.userId === null) {
    ElMessage.warning('请选择成员')
    return
  }
  memberSaving.value = true
  try {
    await api.addOrgMembership(unitId, {
      userId: memberDialog.userId,
      ...(memberDialog.title.trim() === '' ? {} : { title: memberDialog.title.trim() }),
      role: memberDialog.role,
      ...(isAdmin.value && memberDialog.isPrimary ? { isPrimary: true } : {}),
      ...(memberDialog.effectiveFrom === '' ? {} : { effectiveFrom: memberDialog.effectiveFrom }),
      ...(memberDialog.effectiveTo === '' ? {} : { effectiveTo: memberDialog.effectiveTo }),
    })
    memberDialog.visible = false
    await loadTree({ keepSelection: true })
    await loadDetail(unitId)
    ElMessage.success('已添加任职')
  } catch (caught) {
    ElMessage.error(membershipErrorText(caught))
  } finally {
    memberSaving.value = false
  }
}

const memberDialog2 = reactive({
  visible: false,
  id: 0,
  username: '',
  title: '',
  role: 'member' as OrgMembershipRole,
  isPrimary: false,
  saving: false,
})

function openEditMember(member: OrgMembershipView): void {
  memberDialog2.visible = true
  memberDialog2.id = member.id
  memberDialog2.username = member.displayName
  memberDialog2.title = member.title
  memberDialog2.role = member.role
  memberDialog2.isPrimary = member.isPrimary
}

async function submitEditMember(): Promise<void> {
  memberDialog2.saving = true
  try {
    await api.updateOrgMembership(memberDialog2.id, {
      title: memberDialog2.title.trim(),
      ...(isAdmin.value ? { role: memberDialog2.role, isPrimary: memberDialog2.isPrimary } : {}),
    })
    memberDialog2.visible = false
    if (selectedId.value !== null) {
      await loadTree({ keepSelection: true })
      await loadDetail(selectedId.value)
    }
    ElMessage.success('已保存任职')
  } catch (caught) {
    ElMessage.error(membershipErrorText(caught))
  } finally {
    memberDialog2.saving = false
  }
}

async function setPrimary(member: OrgMembershipView): Promise<void> {
  const unitId = selectedId.value
  if (unitId === null) return
  try {
    await api.updateOrgMembership(member.id, { isPrimary: true })
    await loadDetail(unitId)
    ElMessage.success('已设为主岗')
  } catch (caught) {
    ElMessage.error(membershipErrorText(caught))
  }
}

async function endMember(member: OrgMembershipView): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `结束「${member.displayName}」在「${detail.value?.unit.name ?? ''}」的任职？历史记录会保留。`,
      '结束任职',
      { type: 'warning', confirmButtonText: '结束任职', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await api.endOrgMembership(member.id)
    if (selectedId.value !== null) {
      await loadTree({ keepSelection: true })
      await loadDetail(selectedId.value)
    }
    ElMessage.success('已结束任职')
  } catch (caught) {
    ElMessage.error(membershipErrorText(caught))
  }
}

function canEditMember(member: OrgMembershipView): boolean {
  if (!canManageMembers.value || !member.active) return false
  return isAdmin.value || member.role === 'member'
}

function canSetPrimary(member: OrgMembershipView): boolean {
  return isAdmin.value && member.active && !member.isPrimary
}

// —— 项目绑定 ——

const projects = ref<ProjectSummary[]>([])
const bindProjectId = ref<number | null>(null)
const binding = ref(false)

const unboundProjects = computed(() => {
  const bound = new Set(detail.value?.projects.map((project) => project.id) ?? [])
  return projects.value.filter((project) => !bound.has(project.id))
})

async function loadProjects(): Promise<void> {
  if (!isAdmin.value) return
  try {
    projects.value = (await api.listProjects()).projects
  } catch {
    projects.value = []
  }
}

watch(
  () => detail.value?.unit.id,
  () => {
    bindProjectId.value = null
    void loadProjects()
  },
)

async function bindProject(): Promise<void> {
  const unitId = selectedId.value
  if (unitId === null || bindProjectId.value === null) return
  binding.value = true
  try {
    await api.updateProject(bindProjectId.value, { orgUnitId: unitId })
    bindProjectId.value = null
    await loadTree({ keepSelection: true })
    await loadDetail(unitId)
    ElMessage.success('已绑定项目')
  } catch (caught) {
    if (caught instanceof ApiError && caught.code === 'invalid_org_unit') {
      ElMessage.error('组织单元不可用')
    } else {
      ElMessage.error('绑定失败，请稍后重试')
    }
  } finally {
    binding.value = false
  }
}

async function unbindProject(project: OrgBoundProject): Promise<void> {
  const unitId = selectedId.value
  if (unitId === null) return
  try {
    await api.updateProject(project.id, { orgUnitId: null })
    await loadTree({ keepSelection: true })
    await loadDetail(unitId)
    ElMessage.success('已解绑项目')
  } catch {
    ElMessage.error('解绑失败，请稍后重试')
  }
}
</script>

<template>
  <section class="org-page">
    <header class="org-header">
      <div>
        <h1>组织</h1>
        <p>维护组织单元树与多岗任职；组织范围用于审计与项目归属，不替代项目成员制。</p>
      </div>
      <ElButton v-if="isAdmin" type="primary" @click="openCreate(null)">新建根单元</ElButton>
    </header>

    <section v-if="myMemberships.length > 0" class="my-org" aria-label="我的岗位">
      <h2>我的岗位</h2>
      <div class="my-org__list">
        <div v-for="membership in myMemberships" :key="membership.id" class="my-org__item">
          <div class="my-org__unit">{{ membership.unitPath.join(' / ') }}</div>
          <div class="my-org__meta">
            <span>{{ membership.title === '' ? '未填写职务' : membership.title }}</span>
            <ElTag size="small" :type="membership.role === 'manager' ? 'warning' : 'info'">
              {{ ROLE_LABELS[membership.role] }}
            </ElTag>
            <ElTag v-if="membership.isPrimary" size="small" type="success">主岗</ElTag>
          </div>
        </div>
      </div>
    </section>

    <div class="org-layout">
      <aside class="org-tree-card">
        <ElSkeleton v-if="treeLoading" :rows="6" animated />
        <ElAlert v-else-if="treeError !== null" :title="treeError" type="warning" :closable="false">
          <ElButton size="small" @click="loadTree()">重新加载</ElButton>
        </ElAlert>
        <ElEmpty v-else-if="tree.length === 0" description="还没有组织单元">
          <ElButton v-if="isAdmin" type="primary" @click="openCreate(null)">创建第一个单元</ElButton>
        </ElEmpty>
        <ElTree
          v-else
          ref="treeRef"
          :data="tree"
          node-key="id"
          default-expand-all
          highlight-current
          :expand-on-click-node="false"
          :props="{ label: 'name', children: 'children' }"
          @node-click="onNodeClick"
        >
          <template #default="{ data }">
            <span class="org-tree-node">
              <span class="org-tree-node__name">{{ data.name }}</span>
              <span class="org-tree-node__kind">{{ kindLabel(data.kind) }}</span>
              <span class="org-tree-node__count">{{ data.memberCount }}</span>
            </span>
          </template>
        </ElTree>
      </aside>

      <main class="org-detail">
        <ElSkeleton v-if="detailLoading" :rows="8" animated />
        <ElAlert v-else-if="detailError !== null" :title="detailError" type="warning" :closable="false">
          <ElButton size="small" @click="selectUnit(selectedId)">重新加载</ElButton>
        </ElAlert>
        <ElEmpty v-else-if="detail === null" description="从左侧选择一个组织单元" />
        <template v-else>
          <header class="org-detail__header">
            <div>
              <p class="org-detail__path">{{ selectedPath.join(' / ') }}</p>
              <h2 class="org-detail__name">
                {{ detail.unit.name }}
                <ElTag size="small">{{ ORG_UNIT_KIND_LABELS[detail.unit.kind] }}</ElTag>
              </h2>
              <p class="org-detail__stats">
                {{ detail.unit.memberCount }} 名成员 · {{ detail.unit.projectCount }} 个绑定项目
              </p>
            </div>
            <div class="org-detail__actions">
              <ElButton v-if="canManageUnit" @click="openCreate(detail.unit.id)">新建子单元</ElButton>
              <ElButton v-if="canManageUnit" @click="openEdit">编辑</ElButton>
              <ElButton v-if="canManageUnit" @click="openMove">移动</ElButton>
              <ElButton v-if="canManageUnit" type="danger" plain @click="archiveUnit">归档</ElButton>
              <ElButton v-if="canManageMembers" type="primary" @click="openAddMember">添加成员</ElButton>
            </div>
          </header>

          <section class="org-section">
            <div class="org-section__title-row">
              <h3>成员</h3>
              <span class="org-section__hint">一人可有多段任职；主岗每用户至多一个。</span>
            </div>
            <ElTable :data="detail.members" size="small" empty-text="该单元还没有成员">
              <ElTableColumn label="成员" min-width="130">
                <template #default="{ row }">
                  <div class="member-cell">
                    <span class="member-cell__name">{{ row.displayName }}</span>
                    <span class="member-cell__username">@{{ row.username }}</span>
                  </div>
                </template>
              </ElTableColumn>
              <ElTableColumn label="职务" min-width="100">
                <template #default="{ row }">{{ row.title === '' ? '—' : row.title }}</template>
              </ElTableColumn>
              <ElTableColumn label="角色" width="70">
                <template #default="{ row }">
                  <ElTag size="small" :type="row.role === 'manager' ? 'warning' : 'info'">
                    {{ roleLabel(row.role) }}
                  </ElTag>
                </template>
              </ElTableColumn>
              <ElTableColumn label="主岗" width="56">
                <template #default="{ row }">
                  <ElTag v-if="row.isPrimary" size="small" type="success">主岗</ElTag>
                  <span v-else>—</span>
                </template>
              </ElTableColumn>
              <ElTableColumn label="有效期" min-width="150">
                <template #default="{ row }">
                  {{ formatDate(row.effectiveFrom) }} ~ {{ formatDate(row.effectiveTo) }}
                </template>
              </ElTableColumn>
              <ElTableColumn label="状态" width="72">
                <template #default="{ row }">
                  <ElTag size="small" :type="row.active ? 'success' : 'info'">
                    {{ row.active ? '生效中' : '已结束' }}
                  </ElTag>
                </template>
              </ElTableColumn>
              <ElTableColumn label="操作" width="190">
                <template #default="{ row }">
                  <ElButton
                    v-if="canEditMember(asMember(row))"
                    link
                    type="primary"
                    @click="openEditMember(asMember(row))"
                  >编辑</ElButton>
                  <ElButton
                    v-if="canSetPrimary(asMember(row))"
                    link
                    type="primary"
                    @click="setPrimary(asMember(row))"
                  >设为主岗</ElButton>
                  <ElButton
                    v-if="canEditMember(asMember(row))"
                    link
                    type="danger"
                    @click="endMember(asMember(row))"
                  >结束任职</ElButton>
                </template>
              </ElTableColumn>
            </ElTable>
          </section>

          <section class="org-section">
            <div class="org-section__title-row">
              <h3>绑定项目</h3>
              <span class="org-section__hint">绑定只表示归属；项目访问仍由项目成员决定。</span>
            </div>
            <div v-if="detail.projects.length === 0" class="org-empty-line">尚未绑定项目</div>
            <ul v-else class="org-projects">
              <li v-for="project in detail.projects" :key="project.id">
                <RouterLink :to="`/projects/${project.id}`">{{ project.name }}</RouterLink>
                <ElTag v-if="project.isSystem" size="small" type="info">系统默认</ElTag>
                <ElButton
                  v-if="canManageUnit"
                  link
                  type="danger"
                  @click="unbindProject(project)"
                >解绑</ElButton>
              </li>
            </ul>
            <div v-if="canManageUnit" class="org-bind">
              <ElSelect
                v-model="bindProjectId"
                filterable
                clearable
                placeholder="选择要绑定的项目"
                class="org-bind__select"
              >
                <ElOption
                  v-for="project in unboundProjects"
                  :key="project.id"
                  :label="project.name"
                  :value="project.id"
                />
              </ElSelect>
              <ElButton
                type="primary"
                :disabled="bindProjectId === null"
                :loading="binding"
                @click="bindProject"
              >绑定</ElButton>
            </div>
          </section>
        </template>
      </main>
    </div>

    <ElDialog
      v-model="unitDialog.visible"
      :title="unitDialog.mode === 'create' ? '新建组织单元' : '编辑组织单元'"
      width="460px"
    >
      <ElForm label-width="80px">
        <ElFormItem label="名称" required>
          <ElInput v-model="unitDialog.name" maxlength="50" show-word-limit />
        </ElFormItem>
        <ElFormItem label="类型">
          <ElSelect v-model="unitDialog.kind">
            <ElOption
              v-for="kind in ORG_UNIT_KINDS"
              :key="kind"
              :label="ORG_UNIT_KIND_LABELS[kind]"
              :value="kind"
            />
          </ElSelect>
        </ElFormItem>
        <ElFormItem label="排序">
          <ElInput v-model.number="unitDialog.sort" type="number" />
        </ElFormItem>
      </ElForm>
      <template #footer>
        <ElButton @click="unitDialog.visible = false">取消</ElButton>
        <ElButton type="primary" :loading="unitSaving" @click="submitUnit">保存</ElButton>
      </template>
    </ElDialog>

    <ElDialog v-model="moveVisible" title="移动组织单元" width="460px">
      <p class="dialog-hint">把当前单元及其整棵子树移动到新的上级下。</p>
      <ElSelect v-model="moveParentId" clearable placeholder="作为根单元" class="dialog-select">
        <ElOption
          v-for="option in moveOptions"
          :key="option.id"
          :label="`${'　'.repeat(option.depth)}${option.name}`"
          :value="option.id"
        />
      </ElSelect>
      <template #footer>
        <ElButton @click="moveVisible = false">取消</ElButton>
        <ElButton type="primary" :loading="moveSaving" @click="submitMove">移动</ElButton>
      </template>
    </ElDialog>

    <ElDialog v-model="memberDialog.visible" title="添加成员" width="520px">
      <ElForm label-width="90px">
        <ElFormItem label="成员" required>
          <ElSelect
            v-model="memberDialog.userId"
            filterable
            remote
            clearable
            :remote-method="searchCandidates"
            :loading="memberDialog.searching"
            placeholder="输入用户名或姓名至少两个字"
            class="dialog-select"
          >
            <ElOption
              v-for="candidate in memberDialog.candidates"
              :key="candidate.id"
              :label="`${candidate.displayName} (@${candidate.username})`"
              :value="candidate.id"
            />
          </ElSelect>
        </ElFormItem>
        <ElFormItem label="职务">
          <ElInput v-model="memberDialog.title" maxlength="50" placeholder="例如：平台组长" />
        </ElFormItem>
        <ElFormItem label="角色">
          <ElSelect v-model="memberDialog.role">
            <ElOption label="成员" value="member" />
            <ElOption v-if="isAdmin" label="负责人" value="manager" />
          </ElSelect>
        </ElFormItem>
        <ElFormItem v-if="isAdmin" label="主岗">
          <ElCheckbox v-model="memberDialog.isPrimary">设为主岗</ElCheckbox>
        </ElFormItem>
        <ElFormItem label="生效日期">
          <ElDatePicker
            v-model="memberDialog.effectiveFrom"
            type="date"
            value-format="YYYY-MM-DD"
            placeholder="默认为今天"
          />
        </ElFormItem>
        <ElFormItem label="结束日期">
          <ElDatePicker
            v-model="memberDialog.effectiveTo"
            type="date"
            value-format="YYYY-MM-DD"
            placeholder="留空表示长期"
          />
        </ElFormItem>
      </ElForm>
      <template #footer>
        <ElButton @click="memberDialog.visible = false">取消</ElButton>
        <ElButton type="primary" :loading="memberSaving" @click="submitMember">添加</ElButton>
      </template>
    </ElDialog>

    <ElDialog v-model="memberDialog2.visible" :title="`编辑任职：${memberDialog2.username}`" width="460px">
      <ElForm label-width="80px">
        <ElFormItem label="职务">
          <ElInput v-model="memberDialog2.title" maxlength="50" />
        </ElFormItem>
        <ElFormItem v-if="isAdmin" label="角色">
          <ElSelect v-model="memberDialog2.role">
            <ElOption label="成员" value="member" />
            <ElOption label="负责人" value="manager" />
          </ElSelect>
        </ElFormItem>
        <ElFormItem v-if="isAdmin" label="主岗">
          <ElCheckbox v-model="memberDialog2.isPrimary">设为主岗</ElCheckbox>
        </ElFormItem>
      </ElForm>
      <template #footer>
        <ElButton @click="memberDialog2.visible = false">取消</ElButton>
        <ElButton type="primary" :loading="memberDialog2.saving" @click="submitEditMember">保存</ElButton>
      </template>
    </ElDialog>
  </section>
</template>

<style scoped>
.org-page {
  padding: 24px;
  max-width: 1180px;
  margin: 0 auto;
}

.org-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}

.org-header h1 {
  margin: 0 0 4px;
  font-size: 22px;
}

.org-header p {
  margin: 0;
  color: var(--ha-text-secondary);
  font-size: 13px;
}

.my-org {
  background: var(--ha-panel);
  border: 1px solid var(--ha-border);
  border-radius: var(--ha-radius);
  padding: 14px 16px;
  margin-bottom: 16px;
}

.my-org h2 {
  margin: 0 0 10px;
  font-size: 14px;
}

.my-org__list {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.my-org__item {
  border: 1px solid var(--ha-border);
  border-radius: 8px;
  padding: 8px 12px;
  min-width: 220px;
}

.my-org__unit {
  font-size: 13px;
  font-weight: 600;
}

.my-org__meta {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.org-layout {
  display: grid;
  grid-template-columns: 300px minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}

.org-tree-card,
.org-detail {
  background: var(--ha-panel);
  border: 1px solid var(--ha-border);
  border-radius: var(--ha-radius);
  padding: 14px;
  min-height: 320px;
}

.org-tree-node {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}

.org-tree-node__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.org-tree-node__kind {
  color: var(--ha-text-secondary);
  font-size: 11px;
}

.org-tree-node__count {
  min-width: 20px;
  height: 18px;
  padding: 0 5px;
  border-radius: 9px;
  background: #eef2ff;
  color: var(--ha-primary);
  font-size: 11px;
  line-height: 18px;
  text-align: center;
}

.org-detail__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  border-bottom: 1px solid var(--ha-border);
  padding-bottom: 12px;
}

.org-detail__path {
  margin: 0 0 4px;
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.org-detail__name {
  margin: 0;
  font-size: 18px;
  display: flex;
  align-items: center;
  gap: 8px;
}

.org-detail__stats {
  margin: 6px 0 0;
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.org-detail__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
}

.org-section {
  margin-top: 18px;
}

.org-section__title-row {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 10px;
}

.org-section h3 {
  margin: 0;
  font-size: 14px;
}

.org-section__hint {
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.member-cell {
  display: flex;
  flex-direction: column;
}

.member-cell__name {
  font-weight: 600;
}

.member-cell__username {
  color: var(--ha-text-secondary);
  font-size: 11px;
}

.org-projects {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.org-projects li {
  display: flex;
  align-items: center;
  gap: 10px;
}

.org-empty-line {
  color: var(--ha-text-secondary);
  font-size: 13px;
  padding: 8px 0;
}

.org-bind {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}

.org-bind__select,
.dialog-select {
  width: 100%;
  max-width: 320px;
}

.dialog-hint {
  margin: 0 0 12px;
  color: var(--ha-text-secondary);
  font-size: 13px;
}

@media (max-width: 860px) {
  .org-layout {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
