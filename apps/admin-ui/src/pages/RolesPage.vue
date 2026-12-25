<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import {
  ElAlert,
  ElButton,
  ElCheckbox,
  ElDialog,
  ElForm,
  ElFormItem,
  ElInput,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElRadioButton,
  ElRadioGroup,
  ElSelect,
  ElTag,
  ElTree,
  type TreeInstance,
} from 'element-plus'
import type {
  ApprovalPolicy,
  CapabilityTemplate,
  Role,
  RoleKind,
  RoleWithCapabilities,
  SandboxMode,
} from '@hundred-artisans/shared'
import { api } from '../api'
import { currentUser } from '../session'

interface RoleTreeNode {
  id: number
  label: string
  children: RoleTreeNode[]
}

/**
 * A capability field is either inherited from ancestors (omitted from the PUT
 * payload entirely) or explicitly set on this role.
 */
type CapabilityMode = 'inherit' | 'custom'
type CapabilityField = keyof CapabilityTemplate
type ValueDescriber = (value: unknown) => string

interface ListField {
  mode: CapabilityMode
  value: string[]
}

interface TextField {
  mode: CapabilityMode
  value: string
}

interface ScalarField<T> {
  mode: CapabilityMode
  value: T
}

interface InheritanceSource {
  roleName: string
  value: unknown
}

const SANDBOX_MODES: readonly SandboxMode[] = [
  'read-only',
  'workspace-write',
  'danger-full-access',
]
const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ['ask', 'never']
const DEFAULT_SANDBOX_MODE: SandboxMode = 'read-only'
const DEFAULT_APPROVAL_POLICY: ApprovalPolicy = 'ask'

/** Every capability field, in the order the editor renders them. */
const CAPABILITY_FIELDS: readonly CapabilityField[] = [
  'tools',
  'mcpServers',
  'skills',
  'networkEgress',
  'approvalRules',
  'sandboxMode',
  'approvalPolicy',
  'pluginInstall',
  'webAccess',
  'subagents',
  'shell',
]

const SANDBOX_MODE_LABELS: Record<SandboxMode, string> = {
  'read-only': '只读',
  'workspace-write': '工作区可写',
  'danger-full-access': '完全访问',
}
const APPROVAL_POLICY_LABELS: Record<ApprovalPolicy, string> = {
  ask: '每次询问',
  never: '从不询问（自动批准）',
}
const ROLE_KIND_LABELS: Record<RoleKind, string> = {
  admin: '管理员',
  category: '分类',
  subrole: '子角色',
}

/** Seed options for the array fields; free-form values are still accepted. */
const TOOL_OPTIONS = ['read', 'grep', 'glob', 'write', 'edit', 'bash'] as const
const MCP_SERVER_OPTIONS = ['enterprise-gitlab', 'enterprise-oag', 'enterprise-ops'] as const

interface SkillOption {
  name: string
  description: string
}

/**
 * Skills the admin console knows about. The select renders `description` as a
 * second line while the option label (and the selected tag) stays the bare name.
 */
const SKILL_OPTIONS: readonly SkillOption[] = [
  { name: 'enterprise-lifecycle', description: '企业开发全流程编排' },
  { name: 'enterprise-code-scan', description: '上线前增量代码扫描' },
  { name: 'enterprise-deploy', description: '测试环境发包与排障' },
  { name: 'enterprise-ticket', description: 'OAG 上线工单填报' },
  { name: 'enterprise-launch-merge', description: '合并 master 邮件' },
  { name: 'tencent-docs', description: '腾讯文档读写与云文档管理' },
  { name: 'tencent-meeting-mcp', description: '腾讯会议预约/录制/纪要' },
]

/** Sentinel select value for the "admin fallback" approver (maps to null on save). */
const APPROVER_FALLBACK = 0
/** Sentinel select value for "no parent" (role ids are always positive). */
const ROOT_PARENT = 0

/** Stable gateway error codes for the two write steps, mapped to admin-facing text. */
const UPDATE_ROLE_ERRORS: Record<string, string> = {
  invalid_name: '角色名称不合法',
  invalid_approver: '审批角色必须是当前角色的上级角色或管理员兜底',
  not_found: '角色不存在，请刷新角色树后重试',
}
const SAVE_CAPABILITIES_ERRORS: Record<string, string> = {
  invalid_capability: '能力模板字段不合法，请检查工具、MCP 服务或技能等字段',
  not_found: '角色不存在，请刷新角色树后重试',
}
const CREATE_ROLE_ERRORS: Record<string, string> = {
  invalid_name: '角色名称不合法',
  invalid_parent: '上级角色不存在，请刷新角色树后重试',
  invalid_role_kind: '角色类型不合法',
}
const DELETE_ROLE_ERRORS: Record<string, string> = {
  role_in_use: '该角色仍被用户、子角色或审批引用，不能删除',
  not_found: '角色不存在或已被删除',
}

const roles = ref<RoleWithCapabilities[]>([])
const treeData = ref<RoleTreeNode[]>([])
const treeRef = ref<TreeInstance | null>(null)
const selectedId = ref<number | null>(null)
/** Fully resolved capabilities (own + inherited), kept fresh after each selection. */
const effective = ref<CapabilityTemplate>({})
const loading = ref(false)
const saving = ref(false)
const deleting = ref(false)
const errorMessage = ref('')
/** False when the banner's 重试 button cannot re-run the failed action (delete). */
const errorRetryable = ref(true)
/**
 * Mirrors the mapped save/delete failure into the sticky save bar, so the
 * admin still sees why the write failed after the top banner scrolls away.
 */
const saveBarError = ref('')
/** Guards against a slow effective-capabilities response overwriting a newer selection. */
let selectToken = 0
/** Guards against an older role-list response overwriting a newer snapshot. */
let loadToken = 0

const createVisible = ref(false)
const createSubmitting = ref(false)
const createError = ref('')
const createForm = reactive({
  name: '',
  kind: 'category' as 'category' | 'subrole',
  parentId: ROOT_PARENT,
})

const cloneVisible = ref(false)
const cloneSubmitting = ref(false)
const cloneError = ref('')
const cloneForm = reactive({
  name: '',
  kind: 'category' as 'category' | 'subrole',
  parentId: ROOT_PARENT,
})

/** Case-insensitive tree filter, driven by the 搜索角色 input. */
const treeQuery = ref('')
/** False when a non-empty filter would leave every tree label hidden. */
const treeHasMatches = computed(() => {
  const query = treeQuery.value.toLowerCase()
  if (query === '') return true
  const matches = (nodes: RoleTreeNode[]): boolean =>
    nodes.some(
      (node) => node.label.toLowerCase().includes(query) || matches(node.children),
    )
  return matches(treeData.value)
})
/**
 * In-tree placeholder for an empty role list only. Element Plus also treats a
 * fully filtered-out tree as empty, but then the `.tree-empty` hint below the
 * tree is the message that applies.
 */
const treeEmptyText = computed(() => (treeQuery.value === '' ? '暂无角色' : ''))
/** Tracks the 收起全部 / 展开全部 toggle (the tree starts fully expanded). */
const allExpanded = ref(true)

/** The role currently in the editor; null when nothing is selected. */
const selectedRole = computed<RoleWithCapabilities | null>(
  () => roles.value.find((role) => role.id === selectedId.value) ?? null,
)
/** Display name of the selected role's parent, shown next to its kind. */
const parentRoleName = computed(() => {
  const role = selectedRole.value
  if (role === null || role.parentId === null) return '无（根角色）'
  return roles.value.find((item) => item.id === role.parentId)?.name ?? '未知角色'
})
/** Admin roots are bootstrap-only and must never be deletable from the UI. */
const canDeleteRole = computed(
  () => selectedRole.value !== null && selectedRole.value.kind !== 'admin',
)
/** Admin roots cannot be cloned either; the API only accepts category/subrole. */
const canCloneRole = computed(
  () =>
    selectedRole.value !== null &&
    selectedRole.value.kind !== 'admin' &&
    !saving.value &&
    !deleting.value,
)

const form = reactive({
  name: '',
  approverRoleId: APPROVER_FALLBACK,
  tools: { mode: 'inherit', value: [] } as ListField,
  mcpServers: { mode: 'inherit', value: [] } as ListField,
  skills: { mode: 'inherit', value: [] } as ListField,
  networkEgress: { mode: 'inherit', value: '' } as TextField,
  approvalRules: { mode: 'inherit', value: '' } as TextField,
  sandboxMode: { mode: 'inherit', value: DEFAULT_SANDBOX_MODE } as ScalarField<SandboxMode>,
  approvalPolicy: { mode: 'inherit', value: DEFAULT_APPROVAL_POLICY } as ScalarField<ApprovalPolicy>,
  pluginInstall: { mode: 'inherit', value: false } as ScalarField<boolean>,
  webAccess: { mode: 'inherit', value: false } as ScalarField<boolean>,
  subagents: { mode: 'inherit', value: false } as ScalarField<boolean>,
  shell: { mode: 'inherit', value: false } as ScalarField<boolean>,
})

/**
 * Deterministic serialization of everything the editor can change, used to
 * detect unsaved edits. Object key order is fixed by construction, so equal
 * form states always produce the same string. A field in 继承 mode carries no
 * value: whatever its control held while 自定义 is not part of the next PUT,
 * so switching back to 继承 alone leaves the form clean.
 */
const currentSnapshot = computed(() => {
  if (selectedId.value === null) return ''
  return JSON.stringify({
    name: form.name,
    approverRoleId: form.approverRoleId,
    capabilities: CAPABILITY_FIELDS.map((field) => [
      field,
      form[field].mode === 'custom'
        ? { mode: 'custom', value: form[field].value }
        : { mode: 'inherit' },
    ]),
  })
})

/** The snapshot taken when the form was last populated or saved. */
const baselineSnapshot = ref('')

/** True while the editor holds changes that were not written to the gateway. */
const isDirty = computed(
  () => selectedId.value !== null && currentSnapshot.value !== baselineSnapshot.value,
)

/**
 * Keeps the tree's highlight in sync when the selection changes
 * programmatically (new role created, role deleted, role vanished on reload).
 */
function syncTreeCurrent(id: number | null): void {
  void nextTick(() => treeRef.value?.setCurrentKey(id))
}

/** Builds the nested tree Element Plus expects from the flat role list. */
function buildTree(list: RoleWithCapabilities[]): RoleTreeNode[] {
  const nodes = new Map<number, RoleTreeNode>()
  for (const role of list) {
    nodes.set(role.id, { id: role.id, label: role.name, children: [] })
  }
  const roots: RoleTreeNode[] = []
  for (const role of list) {
    const node = nodes.get(role.id)
    if (node === undefined) continue
    const parent = role.parentId === null ? undefined : nodes.get(role.parentId)
    if (parent === undefined) roots.push(node)
    else parent.children.push(node)
  }
  return roots
}

/**
 * Name trail from the root down to this role ("管理员 / 开发 / 后端"), shown as
 * the option subtitle so same-named roles in different branches stay apart.
 * The visited set stops a malformed parent chain from looping forever.
 */
function rolePath(roleId: number): string {
  const byId = new Map(roles.value.map((role) => [role.id, role]))
  const visited = new Set<number>()
  const names: string[] = []
  let current = byId.get(roleId)
  while (current !== undefined) {
    if (visited.has(current.id)) break
    visited.add(current.id)
    names.unshift(current.name)
    current = current.parentId === null ? undefined : byId.get(current.parentId)
  }
  return names.join(' / ')
}

/** Case-insensitive substring match over the node label. */
function filterNode(value: string, data: Record<string, unknown>): boolean {
  if (value === '') return true
  const label = typeof data.label === 'string' ? data.label : ''
  return label.toLowerCase().includes(value.toLowerCase())
}

watch(
  [treeQuery, treeData],
  ([value]) => {
    // A reload replaces treeData with fresh, visible nodes, so an active query
    // must be re-applied or the tree would show every role again. Post flush
    // lets the tree install the new data before the filter runs.
    treeRef.value?.filter(value)
    // Filtering only hides nodes; keep the selected role's highlight in place.
    syncTreeCurrent(selectedId.value)
  },
  { flush: 'post' },
)

/** Minimal shape of an Element Plus tree node store entry. */
interface TreeNodeHandle {
  expand: () => void
  collapse: () => void
}

/**
 * Collapses or expands every tree node through the tree's internal node map.
 * Guarded with optional chaining so a future Element Plus refactor cannot
 * break the page.
 */
function toggleExpandAll(): void {
  const store = (
    treeRef.value as unknown as
      | { store?: { nodesMap?: Record<string, TreeNodeHandle> } }
      | null
  )?.store
  const nodesMap = store?.nodesMap
  if (nodesMap === undefined) return
  const expand = !allExpanded.value
  for (const node of Object.values(nodesMap)) {
    if (expand) node.expand()
    else node.collapse()
  }
  allExpanded.value = expand
}

/** The selected role's ancestors, nearest first; the role itself is excluded. */
const ancestorChain = computed<RoleWithCapabilities[]>(() => {
  const id = selectedId.value
  if (id === null) return []
  const byId = new Map(roles.value.map((role) => [role.id, role]))
  const visited = new Set<number>()
  const chain: RoleWithCapabilities[] = []
  let current = byId.get(id)
  while (current !== undefined && current.parentId !== null) {
    if (visited.has(current.id)) break
    visited.add(current.id)
    const parent = byId.get(current.parentId)
    if (parent === undefined) break
    chain.push(parent)
    current = parent
  }
  return chain
})

/** Roles that may approve the selected role: its ancestors only (self excluded). */
const ancestorRoles = computed<RoleWithCapabilities[]>(() => [...ancestorChain.value].reverse())

/**
 * Nearest ancestor that defines each capability field in its own template.
 * Computed once per selection instead of re-walking the chain for every hint.
 */
const inheritanceSources = computed<Partial<Record<CapabilityField, InheritanceSource>>>(() => {
  const sources: Partial<Record<CapabilityField, InheritanceSource>> = {}
  for (const field of CAPABILITY_FIELDS) {
    const source = ancestorChain.value.find(
      (role) => role.capabilities[field] !== undefined,
    )
    if (source !== undefined) {
      sources[field] = { roleName: source.name, value: source.capabilities[field] }
    }
  }
  return sources
})

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
}

function joinList(values: string[] | undefined): string {
  return (values ?? []).join(', ')
}

function describeList(value: unknown): string {
  if (!Array.isArray(value)) return '未设置'
  return value.length > 0 ? value.join(', ') : '（空）'
}

function describeBoolean(value: unknown): string {
  if (value === undefined) return '未设置'
  return value === true ? '已允许' : '不允许'
}

function describeSandboxMode(value: unknown): string {
  if (typeof value !== 'string') return '未设置'
  return (SANDBOX_MODE_LABELS as Record<string, string>)[value] ?? value
}

function describeApprovalPolicy(value: unknown): string {
  if (typeof value !== 'string') return '未设置'
  return (APPROVAL_POLICY_LABELS as Record<string, string>)[value] ?? value
}

/**
 * The nearest ancestor that defines the field, or null when the field falls
 * through to the defaults. The selected role itself is excluded: its own value
 * is the "custom" state, not an inheritance source.
 */
function findInheritanceSource(field: CapabilityField): InheritanceSource | null {
  return inheritanceSources.value[field] ?? null
}

function isSandboxMode(value: unknown): value is SandboxMode {
  return typeof value === 'string' && (SANDBOX_MODES as readonly string[]).includes(value)
}

function isApprovalPolicy(value: unknown): value is ApprovalPolicy {
  return typeof value === 'string' && (APPROVAL_POLICIES as readonly string[]).includes(value)
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

/**
 * Seeds a field's custom value from what it currently inherits, so switching to
 * 自定义 starts from the effective state instead of silently pinning an empty
 * list, `false` or the read-only default.
 */
function seedCustomValue(field: CapabilityField): void {
  const source = findInheritanceSource(field)
  const value = source === null ? effective.value[field] : source.value
  switch (field) {
    case 'tools':
    case 'mcpServers':
    case 'skills':
      form[field].value = asStringArray(value)
      break
    case 'networkEgress':
    case 'approvalRules':
      form[field].value = asStringArray(value).join(', ')
      break
    case 'sandboxMode':
      form[field].value = isSandboxMode(value) ? value : DEFAULT_SANDBOX_MODE
      break
    case 'approvalPolicy':
      form[field].value = isApprovalPolicy(value) ? value : DEFAULT_APPROVAL_POLICY
      break
    case 'pluginInstall':
    case 'webAccess':
    case 'subagents':
    case 'shell':
      form[field].value = typeof value === 'boolean' ? value : false
      break
  }
}

function setMode(field: CapabilityField, mode: unknown): void {
  if (mode !== 'inherit' && mode !== 'custom') return
  if (mode === 'custom' && form[field].mode === 'inherit') {
    seedCustomValue(field)
  }
  form[field].mode = mode
}

/** "继承自 开发：read, grep" or "未设置（默认）" for the inherited state. */
function inheritText(field: CapabilityField, describe: ValueDescriber): string {
  const source = findInheritanceSource(field)
  if (source === null) return '未设置（默认）'
  return `继承自 ${source.roleName}：${describe(source.value)}`
}

/** Tooltip with the fully resolved value (including multi-level inheritance). */
function effectiveTitle(field: CapabilityField, describe: ValueDescriber): string {
  return `当前生效值：${describe(effective.value[field])}`
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && code !== '' ? code : undefined
}

/** Prefixes the mapped gateway message, appending unknown codes for diagnosis. */
function saveFailureMessage(
  prefix: string,
  error: unknown,
  messages: Record<string, string>,
  fallback: string,
): string {
  const code = errorCode(error)
  if (code === undefined) return `${prefix}：${fallback}`
  return `${prefix}：${messages[code] ?? `${fallback}（${code}）`}`
}

/**
 * Loads the role tree. `reselectId` re-selects a role afterwards; unless
 * `reapplySelection` is false the form is rebuilt from that role (save flow),
 * otherwise only the effective hints are refreshed so unsaved edits survive a
 * tree retry. Returns false when the load itself failed.
 */
async function loadRoles(
  reselectId: number | null = null,
  reapplySelection = true,
): Promise<boolean> {
  const token = ++loadToken
  loading.value = true
  errorMessage.value = ''
  errorRetryable.value = true
  try {
    const result = await api.listRoles()
    if (token !== loadToken) return false
    roles.value = result.roles
    treeData.value = buildTree(result.roles)
    if (reselectId !== null) {
      const role = result.roles.find((candidate) => candidate.id === reselectId)
      if (role === undefined) {
        // The role disappeared (e.g. deleted elsewhere): stop any in-flight
        // effective-capabilities request and clear the stale selection.
        selectToken += 1
        selectedId.value = null
        effective.value = {}
        form.name = ''
        baselineSnapshot.value = ''
        syncTreeCurrent(null)
      } else if (reapplySelection) {
        await applyRole(role)
      } else {
        await refreshEffective(role.id)
      }
    }
    return token === loadToken
  } catch {
    if (token === loadToken) errorMessage.value = '加载角色树失败'
    return false
  } finally {
    if (token === loadToken) loading.value = false
  }
}

onMounted(() => {
  void loadRoles()
})

/**
 * Browsers show their own generic prompt for `beforeunload`; the listener
 * exists only while the editor is dirty so a clean page closes normally.
 */
function onBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault()
  event.returnValue = ''
}

watch(
  isDirty,
  (dirty) => {
    if (dirty) window.addEventListener('beforeunload', onBeforeUnload)
    else window.removeEventListener('beforeunload', onBeforeUnload)
  },
  { immediate: true },
)

// Closing the banner (or any flow that clears it) also clears its save-bar mirror.
watch(errorMessage, (message) => {
  if (message === '') saveBarError.value = ''
})

onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', onBeforeUnload)
})

/**
 * The same confirmation guards route navigation. One prompt at a time: a
 * second navigation while the dialog is open is blocked instead of stacking.
 */
let leavePromptPending = false

onBeforeRouteLeave(async () => {
  // Logout and the global 401 handler clear the session before navigating.
  // Never hold the user on a page whose session is already gone.
  if (currentUser.value === null) return true
  if (!isDirty.value || saving.value || deleting.value) return true
  if (leavePromptPending) return false
  leavePromptPending = true
  try {
    await confirmDiscardChanges()
    return true
  } catch {
    // Cancelled by the user; stay on the page and keep the draft.
    return false
  } finally {
    leavePromptPending = false
  }
})

async function refreshEffective(roleId: number): Promise<void> {
  effective.value = {}
  const token = ++selectToken
  try {
    const result = await api.getEffectiveCapabilities(roleId)
    if (token === selectToken) effective.value = result.capabilities
  } catch {
    if (token === selectToken) {
      errorMessage.value = '加载有效能力失败'
      errorRetryable.value = true
    }
  }
}

async function applyRole(role: RoleWithCapabilities): Promise<void> {
  selectedId.value = role.id
  // A different role's editor must not inherit the previous role's failure hint.
  saveBarError.value = ''
  syncTreeCurrent(role.id)
  form.name = role.name
  form.approverRoleId = role.approverRoleId ?? APPROVER_FALLBACK

  // Only fields present in the role's own template are explicit; the rest
  // inherit and must stay out of the next PUT.
  const own = role.capabilities
  form.tools.mode = own.tools !== undefined ? 'custom' : 'inherit'
  form.tools.value = [...(own.tools ?? [])]
  form.mcpServers.mode = own.mcpServers !== undefined ? 'custom' : 'inherit'
  form.mcpServers.value = [...(own.mcpServers ?? [])]
  form.skills.mode = own.skills !== undefined ? 'custom' : 'inherit'
  form.skills.value = [...(own.skills ?? [])]
  form.networkEgress.mode = own.networkEgress !== undefined ? 'custom' : 'inherit'
  form.networkEgress.value = joinList(own.networkEgress)
  form.approvalRules.mode = own.approvalRules !== undefined ? 'custom' : 'inherit'
  form.approvalRules.value = joinList(own.approvalRules)
  form.sandboxMode.mode = own.sandboxMode !== undefined ? 'custom' : 'inherit'
  form.sandboxMode.value = own.sandboxMode ?? DEFAULT_SANDBOX_MODE
  form.approvalPolicy.mode = own.approvalPolicy !== undefined ? 'custom' : 'inherit'
  form.approvalPolicy.value = own.approvalPolicy ?? DEFAULT_APPROVAL_POLICY
  form.pluginInstall.mode = own.pluginInstall !== undefined ? 'custom' : 'inherit'
  form.pluginInstall.value = own.pluginInstall ?? false
  form.webAccess.mode = own.webAccess !== undefined ? 'custom' : 'inherit'
  form.webAccess.value = own.webAccess ?? false
  form.subagents.mode = own.subagents !== undefined ? 'custom' : 'inherit'
  form.subagents.value = own.subagents ?? false
  form.shell.mode = own.shell !== undefined ? 'custom' : 'inherit'
  form.shell.value = own.shell ?? false

  // The freshly populated form is the clean baseline for dirty tracking.
  baselineSnapshot.value = currentSnapshot.value

  await refreshEffective(role.id)
}

/** Applies the PATCH response locally so the tree never shows a stale name. */
function patchLocalRole(role: Role): void {
  roles.value = roles.value.map((existing) =>
    existing.id === role.id ? { ...existing, ...role } : existing,
  )
  treeData.value = buildTree(roles.value)
}

/**
 * Drops a deleted role locally before the reload, so a failed reload cannot
 * leave the removed role visible and clickable in the tree.
 */
function removeLocalRole(id: number): void {
  roles.value = roles.value.filter((role) => role.id !== id)
  treeData.value = buildTree(roles.value)
}

/** Shared "discard unsaved edits?" confirmation for tree switches and route leave. */
function confirmDiscardChanges(): Promise<unknown> {
  return ElMessageBox.confirm(
    '有未保存的角色修改，切换后这些修改会丢失。是否继续？',
    '未保存的修改',
    { confirmButtonText: '放弃修改', cancelButtonText: '留下', type: 'warning' },
  )
}

/** Explicit revert for an admin who edited several fields and wants the saved state back. */
function confirmDiscardEdits(): Promise<unknown> {
  return ElMessageBox.confirm(
    '放弃后，这些未保存的修改会丢失且无法恢复。是否继续？',
    '放弃修改',
    { confirmButtonText: '放弃修改', cancelButtonText: '继续编辑', type: 'warning' },
  )
}

async function discardChanges(): Promise<void> {
  if (!isDirty.value || saving.value || deleting.value) return
  try {
    await confirmDiscardEdits()
  } catch {
    // Still editing: keep the draft untouched.
    return
  }
  const role = roles.value.find((candidate) => candidate.id === selectedId.value)
  if (role === undefined) return
  errorMessage.value = ''
  // Re-populating the form from the stored role also restores the clean baseline.
  await applyRole(role)
}

async function selectRole(node: RoleTreeNode): Promise<void> {
  // Ignore tree clicks while a write is in flight: the form is about to be
  // written/re-filled or cleared, and a mid-write switch would mix roles.
  if (saving.value || deleting.value) return
  // Clicking the already selected node must not silently discard edits.
  if (node.id === selectedId.value) return
  if (isDirty.value) {
    try {
      await confirmDiscardChanges()
    } catch {
      // The tree highlight already moved to the clicked node; put it back.
      syncTreeCurrent(selectedId.value)
      return
    }
  }
  const role = roles.value.find((candidate) => candidate.id === node.id)
  if (role === undefined) return
  errorMessage.value = ''
  await applyRole(role)
}

/** Builds a template containing only explicitly set fields; inheritance stays implicit. */
function explicitCapabilities(): CapabilityTemplate {
  const capabilities: CapabilityTemplate = {}
  if (form.tools.mode === 'custom') capabilities.tools = [...form.tools.value]
  if (form.mcpServers.mode === 'custom') capabilities.mcpServers = [...form.mcpServers.value]
  if (form.skills.mode === 'custom') capabilities.skills = [...form.skills.value]
  if (form.networkEgress.mode === 'custom') {
    capabilities.networkEgress = splitList(form.networkEgress.value)
  }
  if (form.approvalRules.mode === 'custom') {
    capabilities.approvalRules = splitList(form.approvalRules.value)
  }
  if (form.sandboxMode.mode === 'custom') capabilities.sandboxMode = form.sandboxMode.value
  if (form.approvalPolicy.mode === 'custom') capabilities.approvalPolicy = form.approvalPolicy.value
  if (form.pluginInstall.mode === 'custom') capabilities.pluginInstall = form.pluginInstall.value
  if (form.webAccess.mode === 'custom') capabilities.webAccess = form.webAccess.value
  if (form.subagents.mode === 'custom') capabilities.subagents = form.subagents.value
  if (form.shell.mode === 'custom') capabilities.shell = form.shell.value
  return capabilities
}

async function save(): Promise<void> {
  if (!isDirty.value || saving.value || deleting.value) return
  const id = selectedId.value
  if (id === null) return
  const name = form.name.trim()
  if (name === '') {
    errorMessage.value = '角色名称不能为空'
    return
  }

  // Snapshot both writes before the first await so a late form edit or tree
  // click cannot leak into the payload after the role id is captured.
  const approverRoleId =
    form.approverRoleId === APPROVER_FALLBACK ? null : form.approverRoleId
  const capabilities = explicitCapabilities()
  // Snapshot the submitted state now: edits typed while the writes are in
  // flight must stay dirty instead of being recorded as saved.
  const submittedSnapshot = currentSnapshot.value

  saving.value = true
  saveBarError.value = ''
  try {
    try {
      const result = await api.updateRole(id, { name, approverRoleId })
      patchLocalRole(result.role)
    } catch (error) {
      const message = saveFailureMessage(
        '角色信息保存失败',
        error,
        UPDATE_ROLE_ERRORS,
        '请检查角色名称或审批角色',
      )
      errorMessage.value = message
      saveBarError.value = message
      errorRetryable.value = true
      return
    }

    try {
      await api.putCapabilities(id, capabilities)
    } catch (error) {
      // Keep the form untouched so the admin can correct and retry the write.
      const message = saveFailureMessage(
        '角色信息已保存，但能力模板保存失败',
        error,
        SAVE_CAPABILITIES_ERRORS,
        '请检查能力模板字段',
      )
      errorMessage.value = message
      saveBarError.value = message
      errorRetryable.value = true
      return
    }

    // Both writes landed, so the submitted state is clean even if the reload
    // below fails. The live form may have changed again while in flight.
    baselineSnapshot.value = submittedSnapshot
    ElMessage.success('已保存')
    // Reload the tree and re-select this role so the form and the inherited
    // hints reflect whatever the gateway actually stored.
    const reloaded = await loadRoles(id)
    if (!reloaded) {
      errorMessage.value = '已保存，但刷新角色数据失败，请点击重试重新加载'
    }
  } finally {
    saving.value = false
  }
}

/**
 * The banner's retry reloads the role tree without rebuilding the form, so a
 * failed save can be retried without losing the admin's edits. The effective
 * hints are refreshed because the tree may have changed.
 */
function retryLoad(): void {
  if (saving.value) return
  void loadRoles(selectedId.value, false)
}

function openCreate(): void {
  if (saving.value || deleting.value) return
  createError.value = ''
  createForm.name = ''
  createForm.kind = 'category'
  createForm.parentId = ROOT_PARENT
  createVisible.value = true
}

/**
 * Creates a category/subrole. Admin roles are bootstrap-only, so the kind
 * choices are limited to what the API accepts. Errors stay inside the dialog.
 */
async function submitCreate(): Promise<void> {
  if (createSubmitting.value) return
  createError.value = ''
  const name = createForm.name.trim()
  if (name === '') {
    createError.value = '角色名称不能为空'
    return
  }

  createSubmitting.value = true
  try {
    const result = await api.createRole({
      parentId: createForm.parentId === ROOT_PARENT ? null : createForm.parentId,
      name,
      kind: createForm.kind,
    })
    createVisible.value = false
    ElMessage.success('已创建角色')
    // Reload the tree and select the new role so its editor opens immediately.
    await loadRoles(result.role.id)
  } catch (error) {
    createError.value = saveFailureMessage(
      '新建角色失败',
      error,
      CREATE_ROLE_ERRORS,
      '请检查角色名称、类型或上级角色',
    )
  } finally {
    createSubmitting.value = false
  }
}

/** Opens the clone dialog prefilled from the selected role. */
function openClone(): void {
  const role = selectedRole.value
  if (role === null || role.kind === 'admin' || saving.value || deleting.value) return
  cloneError.value = ''
  cloneForm.name = `${role.name} 副本`
  cloneForm.kind = role.kind
  cloneForm.parentId = role.parentId ?? ROOT_PARENT
  cloneVisible.value = true
}

/**
 * Creates a new role and copies the source role's explicitly set capability
 * template. If only the capability copy fails, the created role is kept and
 * opened so the admin can save the template again instead of duplicating it.
 */
async function submitClone(): Promise<void> {
  if (cloneSubmitting.value) return
  const source = selectedRole.value
  if (source === null) return
  cloneError.value = ''
  const name = cloneForm.name.trim()
  if (name === '') {
    cloneError.value = '角色名称不能为空'
    return
  }
  const sourceCapabilities = source.capabilities

  cloneSubmitting.value = true
  try {
    let createdId: number
    try {
      const result = await api.createRole({
        parentId: cloneForm.parentId === ROOT_PARENT ? null : cloneForm.parentId,
        name,
        kind: cloneForm.kind,
      })
      createdId = result.role.id
    } catch (error) {
      cloneError.value = saveFailureMessage(
        '复制角色失败',
        error,
        CREATE_ROLE_ERRORS,
        '请检查角色名称、类型或上级角色',
      )
      return
    }

    // The role exists from here on: never resubmit the create, and never leave
    // the dialog open where a retry would create a duplicate.
    cloneVisible.value = false

    if (Object.keys(sourceCapabilities).length > 0) {
      try {
        await api.putCapabilities(createdId, sourceCapabilities)
      } catch {
        // Reload first: loadRoles clears the banner before selecting the role.
        await loadRoles(createdId)
        errorMessage.value = '已创建角色，但能力模板复制失败，请在新角色中重新保存'
        errorRetryable.value = true
        return
      }
    }

    ElMessage.success('已复制角色')
    await loadRoles(createdId)
  } finally {
    cloneSubmitting.value = false
  }
}

/** Deletes the selected role after a confirmation that spells out the consequences. */
async function confirmDelete(): Promise<void> {
  const role = selectedRole.value
  if (role === null || role.kind === 'admin' || saving.value || deleting.value) return

  try {
    await ElMessageBox.confirm(
      `删除角色「${role.name}」后不可恢复；该角色仍被用户、子角色或审批引用时无法删除。`,
      '删除角色',
      {
        confirmButtonText: '删除角色',
        cancelButtonText: '取消',
        type: 'warning',
        confirmButtonType: 'danger',
        autofocus: false,
      },
    )
  } catch {
    // Cancelled / closed dialog: keep the current selection and banner intact.
    return
  }

  errorMessage.value = ''
  saveBarError.value = ''
  errorRetryable.value = true
  deleting.value = true
  try {
    await api.deleteRole(role.id)
    ElMessage.success('已删除角色')
    // Invalidate any in-flight effective-capabilities request for this role,
    // then clear the editor: the deleted role no longer exists.
    selectToken += 1
    selectedId.value = null
    effective.value = {}
    form.name = ''
    baselineSnapshot.value = ''
    // Drop the role locally first so a failed reload cannot resurrect it.
    removeLocalRole(role.id)
    syncTreeCurrent(null)
    await loadRoles()
  } catch (error) {
    const message = saveFailureMessage(
      '删除角色失败',
      error,
      DELETE_ROLE_ERRORS,
      '请稍后重试',
    )
    errorMessage.value = message
    saveBarError.value = message
    // The banner's 重试 only reloads the tree, so never offer it for a delete.
    errorRetryable.value = false
  } finally {
    deleting.value = false
  }
}
</script>

<template>
  <main class="roles-page">
    <header class="page-header">
      <h1>角色管理</h1>
      <el-button type="primary" :disabled="saving || deleting" @click="openCreate">
        新建角色
      </el-button>
    </header>

    <el-alert
      v-if="errorMessage !== ''"
      class="page-error"
      :title="errorMessage"
      type="error"
      show-icon
      @close="errorMessage = ''"
    >
      <el-button v-if="errorRetryable" class="retry-button" size="small" @click="retryLoad">
        重试
      </el-button>
    </el-alert>

    <div class="roles-layout">
      <section class="roles-tree">
        <div class="tree-toolbar">
          <el-input
            v-model="treeQuery"
            class="tree-search"
            placeholder="搜索角色"
            clearable
          />
          <el-button class="tree-toggle" text size="small" @click="toggleExpandAll">
            {{ allExpanded ? '收起全部' : '展开全部' }}
          </el-button>
        </div>
        <el-tree
          ref="treeRef"
          v-loading="loading"
          :data="treeData"
          node-key="id"
          highlight-current
          default-expand-all
          :empty-text="treeEmptyText"
          :props="{ label: 'label', children: 'children' }"
          :filter-node-method="filterNode"
          @node-click="selectRole"
        />
        <p v-if="!treeHasMatches" class="tree-empty">
          没有匹配的角色
          <el-button class="tree-empty__clear" link type="primary" size="small" @click="treeQuery = ''">
            清除搜索
          </el-button>
        </p>
      </section>

      <section v-if="selectedId !== null" class="roles-editor">
        <h2>角色设置</h2>
        <p v-if="selectedRole !== null" class="role-context">
          {{ ROLE_KIND_LABELS[selectedRole.kind] }} · 上级：{{ parentRoleName }}
        </p>
        <el-form label-width="110px">
          <el-form-item label="角色名称">
            <el-input v-model="form.name" placeholder="角色名称" />
          </el-form-item>
          <el-form-item label="审批角色">
            <el-select
              v-model="form.approverRoleId"
              placeholder="选择审批角色"
              class="full-width approver-select"
              filterable
              default-first-option
            >
              <el-option label="admin fallback（管理员兜底）" :value="APPROVER_FALLBACK" />
              <el-option
                v-for="role in ancestorRoles"
                :key="role.id"
                :label="role.name"
                :value="role.id"
              >
                <span class="role-option-name">{{ role.name }}</span>
                <span class="role-option-path">{{ rolePath(role.id) }}</span>
              </el-option>
            </el-select>
          </el-form-item>

          <h3>能力模板（「继承」沿上级角色生效，「自定义」为当前角色显式覆盖）</h3>
          <el-form-item label="工具">
            <div class="cap-field field-tools">
              <el-radio-group :model-value="form.tools.mode" size="small" @change="setMode('tools', $event)">
                <el-radio-button value="inherit">继承</el-radio-button>
                <el-radio-button value="custom">自定义</el-radio-button>
              </el-radio-group>
              <el-select
                v-if="form.tools.mode === 'custom'"
                v-model="form.tools.value"
                class="cap-select"
                multiple
                filterable
                allow-create
                default-first-option
                placeholder="选择或输入工具"
              >
                <el-option v-for="tool in TOOL_OPTIONS" :key="tool" :label="tool" :value="tool" />
              </el-select>
              <span
                v-else
                class="inherit-hint"
                :title="effectiveTitle('tools', describeList)"
              >
                {{ inheritText('tools', describeList) }}
              </span>
            </div>
          </el-form-item>
          <el-form-item label="MCP 服务">
            <div class="cap-field field-mcpServers">
              <el-radio-group :model-value="form.mcpServers.mode" size="small" @change="setMode('mcpServers', $event)">
                <el-radio-button value="inherit">继承</el-radio-button>
                <el-radio-button value="custom">自定义</el-radio-button>
              </el-radio-group>
              <el-select
                v-if="form.mcpServers.mode === 'custom'"
                v-model="form.mcpServers.value"
                class="cap-select"
                multiple
                filterable
                allow-create
                default-first-option
                placeholder="选择或输入 MCP 服务"
              >
                <el-option
                  v-for="server in MCP_SERVER_OPTIONS"
                  :key="server"
                  :label="server"
                  :value="server"
                />
              </el-select>
              <span
                v-else
                class="inherit-hint"
                :title="effectiveTitle('mcpServers', describeList)"
              >
                {{ inheritText('mcpServers', describeList) }}
              </span>
              <div class="field-tip">支持 enterprise-gitlab、enterprise-oag、enterprise-ops；其他名称会被忽略。</div>
            </div>
          </el-form-item>
          <el-form-item label="技能">
            <div class="cap-field field-skills">
              <el-radio-group :model-value="form.skills.mode" size="small" @change="setMode('skills', $event)">
                <el-radio-button value="inherit">继承</el-radio-button>
                <el-radio-button value="custom">自定义</el-radio-button>
              </el-radio-group>
              <el-select
                v-if="form.skills.mode === 'custom'"
                v-model="form.skills.value"
                class="cap-select"
                multiple
                filterable
                allow-create
                default-first-option
                placeholder="选择或输入技能"
              >
                <el-option
                  v-for="skill in SKILL_OPTIONS"
                  :key="skill.name"
                  :label="skill.name"
                  :value="skill.name"
                >
                  <div class="skill-option">
                    <span class="skill-option-name">{{ skill.name }}</span>
                    <span class="skill-option-desc">{{ skill.description }}</span>
                  </div>
                </el-option>
              </el-select>
              <span
                v-else
                class="inherit-hint"
                :title="effectiveTitle('skills', describeList)"
              >
                {{ inheritText('skills', describeList) }}
              </span>
            </div>
          </el-form-item>
          <el-form-item label="网络出口">
            <div class="cap-field field-networkEgress">
              <el-radio-group :model-value="form.networkEgress.mode" size="small" @change="setMode('networkEgress', $event)">
                <el-radio-button value="inherit">继承</el-radio-button>
                <el-radio-button value="custom">自定义</el-radio-button>
              </el-radio-group>
              <el-input
                v-if="form.networkEgress.mode === 'custom'"
                v-model="form.networkEgress.value"
                placeholder="网络出口（逗号分隔）"
              />
              <span
                v-else
                class="inherit-hint"
                :title="effectiveTitle('networkEgress', describeList)"
              >
                {{ inheritText('networkEgress', describeList) }}
              </span>
            </div>
          </el-form-item>
          <el-form-item label="审批规则">
            <div class="cap-field field-approvalRules">
              <el-radio-group :model-value="form.approvalRules.mode" size="small" @change="setMode('approvalRules', $event)">
                <el-radio-button value="inherit">继承</el-radio-button>
                <el-radio-button value="custom">自定义</el-radio-button>
              </el-radio-group>
              <el-input
                v-if="form.approvalRules.mode === 'custom'"
                v-model="form.approvalRules.value"
                placeholder="审批规则（逗号分隔）"
              />
              <span
                v-else
                class="inherit-hint"
                :title="effectiveTitle('approvalRules', describeList)"
              >
                {{ inheritText('approvalRules', describeList) }}
              </span>
            </div>
          </el-form-item>
          <el-form-item label="沙箱模式">
            <div class="cap-field field-sandboxMode">
              <el-radio-group :model-value="form.sandboxMode.mode" size="small" @change="setMode('sandboxMode', $event)">
                <el-radio-button value="inherit">继承</el-radio-button>
                <el-radio-button value="custom">自定义</el-radio-button>
              </el-radio-group>
              <el-select
                v-if="form.sandboxMode.mode === 'custom'"
                v-model="form.sandboxMode.value"
                class="cap-select"
              >
                <el-option
                  v-for="mode in SANDBOX_MODES"
                  :key="mode"
                  :label="SANDBOX_MODE_LABELS[mode]"
                  :value="mode"
                />
              </el-select>
              <span
                v-else
                class="inherit-hint"
                :title="effectiveTitle('sandboxMode', describeSandboxMode)"
              >
                {{ inheritText('sandboxMode', describeSandboxMode) }}
              </span>
            </div>
          </el-form-item>
          <el-form-item label="审批策略">
            <div class="cap-field field-approvalPolicy">
              <el-radio-group :model-value="form.approvalPolicy.mode" size="small" @change="setMode('approvalPolicy', $event)">
                <el-radio-button value="inherit">继承</el-radio-button>
                <el-radio-button value="custom">自定义</el-radio-button>
              </el-radio-group>
              <el-select
                v-if="form.approvalPolicy.mode === 'custom'"
                v-model="form.approvalPolicy.value"
                class="cap-select"
              >
                <el-option
                  v-for="policy in APPROVAL_POLICIES"
                  :key="policy"
                  :label="APPROVAL_POLICY_LABELS[policy]"
                  :value="policy"
                />
              </el-select>
              <span
                v-else
                class="inherit-hint"
                :title="effectiveTitle('approvalPolicy', describeApprovalPolicy)"
              >
                {{ inheritText('approvalPolicy', describeApprovalPolicy) }}
              </span>
            </div>
          </el-form-item>
          <el-form-item label="插件安装">
            <div class="cap-field field-pluginInstall">
              <el-radio-group :model-value="form.pluginInstall.mode" size="small" @change="setMode('pluginInstall', $event)">
                <el-radio-button value="inherit">继承</el-radio-button>
                <el-radio-button value="custom">自定义</el-radio-button>
              </el-radio-group>
              <el-checkbox v-if="form.pluginInstall.mode === 'custom'" v-model="form.pluginInstall.value">
                允许
              </el-checkbox>
              <span
                v-else
                class="inherit-hint"
                :title="effectiveTitle('pluginInstall', describeBoolean)"
              >
                {{ inheritText('pluginInstall', describeBoolean) }}
              </span>
            </div>
          </el-form-item>
          <el-form-item label="网络访问">
            <div class="cap-field field-webAccess">
              <el-radio-group :model-value="form.webAccess.mode" size="small" @change="setMode('webAccess', $event)">
                <el-radio-button value="inherit">继承</el-radio-button>
                <el-radio-button value="custom">自定义</el-radio-button>
              </el-radio-group>
              <el-checkbox v-if="form.webAccess.mode === 'custom'" v-model="form.webAccess.value">
                允许
              </el-checkbox>
              <span
                v-else
                class="inherit-hint"
                :title="effectiveTitle('webAccess', describeBoolean)"
              >
                {{ inheritText('webAccess', describeBoolean) }}
              </span>
            </div>
          </el-form-item>
          <el-form-item label="子代理">
            <div class="cap-field field-subagents">
              <el-radio-group :model-value="form.subagents.mode" size="small" @change="setMode('subagents', $event)">
                <el-radio-button value="inherit">继承</el-radio-button>
                <el-radio-button value="custom">自定义</el-radio-button>
              </el-radio-group>
              <el-checkbox v-if="form.subagents.mode === 'custom'" v-model="form.subagents.value">
                允许
              </el-checkbox>
              <span
                v-else
                class="inherit-hint"
                :title="effectiveTitle('subagents', describeBoolean)"
              >
                {{ inheritText('subagents', describeBoolean) }}
              </span>
            </div>
          </el-form-item>
          <el-form-item label="Shell">
            <div class="cap-field field-shell">
              <el-radio-group :model-value="form.shell.mode" size="small" @change="setMode('shell', $event)">
                <el-radio-button value="inherit">继承</el-radio-button>
                <el-radio-button value="custom">自定义</el-radio-button>
              </el-radio-group>
              <el-checkbox v-if="form.shell.mode === 'custom'" v-model="form.shell.value">
                允许
              </el-checkbox>
              <span
                v-else
                class="inherit-hint"
                :title="effectiveTitle('shell', describeBoolean)"
              >
                {{ inheritText('shell', describeBoolean) }}
              </span>
            </div>
          </el-form-item>
        </el-form>

        <div class="roles-save-bar">
          <el-tag v-if="isDirty" class="dirty-tag" type="warning" size="small">
            有未保存的修改
          </el-tag>
          <span class="roles-save-bar__error" aria-hidden="true" :title="saveBarError">
            {{ saveBarError }}
          </span>
          <div class="save-bar-actions">
            <el-button
              v-if="canCloneRole"
              class="clone-role-button"
              :disabled="saving || deleting"
              @click="openClone"
            >
              复制角色
            </el-button>
            <el-button
              v-if="isDirty"
              class="discard-changes-button"
              :disabled="saving || deleting"
              @click="discardChanges"
            >
              放弃修改
            </el-button>
            <el-button
              type="primary"
              :loading="saving"
              :disabled="deleting || !isDirty"
              @click="save"
            >
              保存
            </el-button>
            <el-button
              v-if="canDeleteRole"
              type="danger"
              :loading="deleting"
              :disabled="saving"
              @click="confirmDelete"
            >
              删除角色
            </el-button>
          </div>
        </div>
      </section>

      <section v-else class="roles-editor roles-empty">请选择左侧角色进行编辑</section>
    </div>

    <el-dialog
      v-model="createVisible"
      title="新建角色"
      width="420px"
      :close-on-click-modal="!createSubmitting"
      :close-on-press-escape="!createSubmitting"
      :show-close="!createSubmitting"
    >
      <el-alert
        v-if="createError !== ''"
        class="dialog-error"
        :title="createError"
        type="error"
        show-icon
        :closable="false"
      />
      <el-form label-width="90px" @submit.prevent="submitCreate">
        <el-form-item label="角色名称">
          <el-input v-model="createForm.name" placeholder="角色名称" />
        </el-form-item>
        <el-form-item label="类型">
          <el-radio-group v-model="createForm.kind">
            <el-radio-button value="category">分类</el-radio-button>
            <el-radio-button value="subrole">子角色</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="上级角色">
          <el-select
            v-model="createForm.parentId"
            class="full-width create-parent"
            filterable
            default-first-option
          >
            <el-option label="无（作为根角色）" :value="ROOT_PARENT" />
            <el-option v-for="role in roles" :key="role.id" :label="role.name" :value="role.id">
              <span class="role-option-name">{{ role.name }}</span>
              <span class="role-option-path">{{ rolePath(role.id) }}</span>
            </el-option>
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button :disabled="createSubmitting" @click="createVisible = false">取消</el-button>
        <el-button type="primary" :loading="createSubmitting" @click="submitCreate">
          创建
        </el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="cloneVisible"
      title="复制角色"
      width="420px"
      :close-on-click-modal="!cloneSubmitting"
      :close-on-press-escape="!cloneSubmitting"
      :show-close="!cloneSubmitting"
    >
      <el-alert
        v-if="cloneError !== ''"
        class="dialog-error"
        :title="cloneError"
        type="error"
        show-icon
        :closable="false"
      />
      <el-form label-width="90px" @submit.prevent="submitClone">
        <el-form-item label="角色名称">
          <el-input v-model="cloneForm.name" placeholder="角色名称" />
        </el-form-item>
        <el-form-item label="类型">
          <el-radio-group v-model="cloneForm.kind">
            <el-radio-button value="category">分类</el-radio-button>
            <el-radio-button value="subrole">子角色</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="上级角色">
          <el-select
            v-model="cloneForm.parentId"
            class="full-width clone-parent"
            filterable
            default-first-option
          >
            <el-option label="无（作为根角色）" :value="ROOT_PARENT" />
            <el-option v-for="role in roles" :key="role.id" :label="role.name" :value="role.id">
              <span class="role-option-name">{{ role.name }}</span>
              <span class="role-option-path">{{ rolePath(role.id) }}</span>
            </el-option>
          </el-select>
        </el-form-item>
      </el-form>
      <p class="dialog-note">将复制该角色显式设置的能力模板；继承关系不复制。</p>
      <template #footer>
        <el-button :disabled="cloneSubmitting" @click="cloneVisible = false">取消</el-button>
        <el-button type="primary" :loading="cloneSubmitting" @click="submitClone">
          复制
        </el-button>
      </template>
    </el-dialog>
  </main>
</template>

<style scoped>
.roles-page {
  padding: 24px;
}

.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
}

.page-header h1 {
  margin: 0;
  font-size: 20px;
}

.page-error {
  margin-bottom: 16px;
}

.retry-button {
  margin-top: 8px;
}

.roles-layout {
  display: flex;
  gap: 24px;
  align-items: flex-start;
}

.roles-tree {
  width: 280px;
  min-height: 240px;
  padding: 12px;
  border: 1px solid var(--ha-border);
  border-radius: var(--ha-radius);
}

.tree-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.tree-search {
  flex: 1;
}

.tree-toggle {
  flex: none;
}

.tree-empty {
  margin: 12px 8px;
  font-size: 13px;
  color: var(--ha-text-secondary);
}

.tree-empty__clear {
  margin-left: 4px;
}

.roles-editor {
  flex: 1;
  padding: 16px;
  border: 1px solid var(--ha-border);
  border-radius: var(--ha-radius);
}

.roles-save-bar {
  position: sticky;
  bottom: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 16px;
  padding: 12px 0 4px;
  border-top: 1px solid var(--ha-border);
  background: var(--ha-panel);
}

.roles-save-bar__error {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  font-size: 12px;
  color: var(--el-color-danger);
  text-align: right;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.save-bar-actions {
  display: flex;
  flex: none;
  gap: 8px;
  margin-left: auto;
}

.dirty-tag {
  flex: none;
}

.roles-editor h2,
.roles-editor h3 {
  margin: 0 0 12px;
  font-size: 16px;
}

.roles-editor h3 {
  font-size: 14px;
  color: var(--ha-text-secondary);
}

.role-context {
  margin: -6px 0 14px;
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.roles-empty {
  color: var(--ha-text-secondary);
}

.cap-field {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  width: 100%;
}

.cap-select {
  flex: 1;
  min-width: 240px;
}

.inherit-hint {
  color: var(--ha-text-secondary);
  font-size: 13px;
}

.field-tip {
  flex-basis: 100%;
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.full-width {
  width: 100%;
}

.dialog-error {
  margin-bottom: 16px;
}

.dialog-note {
  margin: 0;
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.role-option-name {
  font-weight: 500;
}

.role-option-path {
  margin-left: 8px;
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.skill-option {
  display: flex;
  flex-direction: column;
  line-height: 1.35;
  padding: 2px 0;
}

.skill-option-name {
  font-weight: 500;
}

.skill-option-desc {
  color: var(--ha-text-secondary);
  font-size: 12px;
}

@media (max-width: 900px) {
  .roles-layout {
    flex-direction: column;
  }

  .roles-tree,
  .roles-editor {
    width: 100%;
  }
}
</style>
