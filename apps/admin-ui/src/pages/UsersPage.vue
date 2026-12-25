<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import {
  ElAlert,
  ElButton,
  ElConfigProvider,
  ElDialog,
  ElDropdown,
  ElDropdownItem,
  ElDropdownMenu,
  ElForm,
  ElFormItem,
  ElInput,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElPagination,
  ElSelect,
  ElTable,
  ElTableColumn,
  ElTag,
} from 'element-plus'
import type { TableInstance } from 'element-plus'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import { useRouter } from 'vue-router'
import type { RoleKind, RoleWithCapabilities, TenantState, UserStatus } from '@hundred-artisans/shared'
import { api, type UserListItem } from '../api'
import { copyText } from '../clipboard'
import { useNarrowLayout } from '../use-narrow-layout'

// 手机屏上不固定操作列：固定的 300px 操作列会盖住整行其他列。
const { narrow } = useNarrowLayout()

/** Password policy mirrors the gateway (`apps/gateway/src/auth/password.ts`). */
const PASSWORD_HINT = '至少 10 位，需同时包含字母和数字'
/** Reset consequence notice: old credentials and sessions do not survive a reset. */
const RESET_PASSWORD_NOTICE =
  '重置后旧密码立即失效，已登录会话会被强制退出；下次登录需使用新密码并修改。'
/** Create hand-off notice: the initial password is only a first-login credential. */
const INITIAL_PASSWORD_NOTICE = '该账号首次登录后需要修改初始密码。'
/** Generator alphabets: look-alike characters (0/O, 1/l/I) are left out. */
const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
const PASSWORD_DIGITS = '23456789'
const PASSWORD_LETTERS = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ'
/** Silent refresh cadence for the tenant (container) states. */
const AUTO_REFRESH_MS = 15_000
const DEFAULT_PAGE_SIZE = 20
const PAGE_SIZES = [10, 20, 50]
/** Sentinel role filter value: role ids are always positive. */
const ALL_ROLES = 0
const TENANT_LOAD_ERROR = '加载运行状态失败'
type StatusFilter = 'all' | UserStatus
/** Columns the admin can sort by; sorting is client side, before pagination. */
type SortProp = 'username' | 'displayName' | 'roleName' | 'lastLoginAt'
/**
 * What the container-status column may show. `unknown` is not a gateway state:
 * it means the tenants list has never loaded, so a missing row must not be
 * presented as 未创建.
 */
type TenantDisplayState = TenantState | 'unknown'

const router = useRouter()
const users = ref<UserListItem[]>([])
const roles = ref<RoleWithCapabilities[]>([])
const loading = ref(false)
const refreshing = ref(false)
const errorMessage = ref('')
/** True when the last users request failed; drives a failure-aware empty state. */
const usersLoadFailed = ref(false)
/** Monotonic token so only the newest tenant-state response is applied. */
let tenantRequestToken = 0

/** Tenant lifecycle state keyed by user id; missing entries mean `absent` once loaded. */
const tenantStates = ref<Record<number, TenantState>>({})
/**
 * True once at least one tenants request succeeded. Until then a user with no
 * entry is `unknown`, not `absent`; after that, stale states are kept so a
 * failed poll cannot replace what the admin is reading with 状态未知.
 */
const tenantsKnown = ref(false)
/** Local time of the last successful tenant-state load; drives the toolbar hint. */
const tenantsUpdatedAt = ref<Date | null>(null)
/** True when a silent poll failed after a success, so the hint warns about stale data. */
const tenantRefreshFailed = ref(false)
/** In-flight tenant action per user id: one row runs one tenant action at a time. */
const tenantBusy = ref<Record<number, 'restart' | 'stop'>>({})
/** In-flight enable/disable per user id; rows are independent. */
const togglingUsers = ref<Record<number, boolean>>({})
/** In-flight deletion per user id; rows are independent. */
const deletingUsers = ref<Record<number, boolean>>({})

/** Current table selection and its bulk-operation state. */
const selectedUsers = ref<UserListItem[]>([])
const bulkBusy = ref(false)
const tableRef = ref<TableInstance | null>(null)
const bulkRoleVisible = ref(false)
const bulkRoleError = ref('')
const bulkRoleDraft = ref<number | null>(null)

const keyword = ref('')
const roleFilter = ref<number>(ALL_ROLES)
const statusFilter = ref<StatusFilter>('all')
const currentPage = ref(1)
const pageSize = ref<number>(DEFAULT_PAGE_SIZE)
/** Active client-side sort from the table header; null keeps the API order. */
const sortState = ref<{ prop: SortProp; order: 'ascending' | 'descending' } | null>(null)

const TENANT_STATE_LABELS: Record<TenantDisplayState, string> = {
  running: '运行中',
  stopped: '已停止',
  starting: '启动中',
  absent: '未创建',
  created: '已创建',
  error: '异常',
  unknown: '状态未知',
}

const TENANT_TAG_TYPES: Record<TenantDisplayState, 'success' | 'info' | 'warning' | 'danger'> = {
  running: 'success',
  stopped: 'info',
  starting: 'warning',
  absent: 'info',
  created: 'info',
  error: 'danger',
  unknown: 'warning',
}

/** Human-readable role kind appended to every role option label. */
const ROLE_KIND_LABELS: Record<RoleKind, string> = {
  admin: '管理员',
  category: '分类',
  subrole: '子角色',
}

function roleOptionLabel(role: RoleWithCapabilities): string {
  return `${role.name}（${ROLE_KIND_LABELS[role.kind]}）`
}

const createVisible = ref(false)
const createSubmitting = ref(false)
const createError = ref('')
const createForm = reactive({
  username: '',
  displayName: '',
  password: '',
  roleId: null as number | null,
})
/** One-time hand-off after a successful create; cleared when the dialog closes. */
const createResult = ref<{ username: string; password: string } | null>(null)

const roleVisible = ref(false)
const roleSubmitting = ref(false)
const roleError = ref('')
const roleTarget = ref<UserListItem | null>(null)
const roleDraft = ref<number | null>(null)

const resetVisible = ref(false)
const resetSubmitting = ref(false)
const resetError = ref('')
const resetTarget = ref<UserListItem | null>(null)
const resetValue = ref('')
/** One-time hand-off after a successful reset; cleared when the dialog closes. */
const resetResult = ref<{ username: string; password: string } | null>(null)

/** Stable error code → Chinese message; unknown codes fall back to a generic one. */
const DELETE_ERROR_MESSAGES: Record<string, string> = {
  confirm_mismatch: '确认用户名与目标用户不一致',
  not_found: '用户不存在或已被删除',
  user_not_disabled: '用户仍处于启用状态，请先停用',
  cannot_delete_admin: '不能删除管理员账号',
  cannot_delete_self: '不能删除自己',
}

/** Gateway codes for `POST /api/admin/users` (`routes.admin-users.ts`). */
const CREATE_ERROR_MESSAGES: Record<string, string> = {
  username_taken: '用户名已存在，请换一个',
  password_policy: `密码不符合策略：${PASSWORD_HINT}`,
  invalid_username:
    '用户名需为 1-32 位 ASCII 字母、数字、下划线、点或连字符，且以字母、数字或下划线开头，不能含空白、斜杠或 ".."',
  invalid_role: '所选角色不存在或不可用',
  invalid_request: '请完整填写用户名、显示名、初始密码与角色',
}

/** Gateway codes for `PATCH /api/admin/users/:id` when changing the role. */
const ROLE_ERROR_MESSAGES: Record<string, string> = {
  last_admin: '不能移除最后一个启用的管理员账号',
  invalid_role: '所选角色不存在或不可用',
  invalid_request: '请求参数不合法，请刷新后重试',
  not_found: '用户不存在或已被删除',
}

/** Gateway codes for `POST /api/admin/users/:id/reset-password`. */
const RESET_ERROR_MESSAGES: Record<string, string> = {
  password_policy: `密码不符合策略：${PASSWORD_HINT}`,
  invalid_request: '请输入新密码',
  not_found: '用户不存在或已被删除',
}

/** Gateway codes for a disable/enable request (`PATCH /api/admin/users/:id`). */
const DISABLE_ERROR_MESSAGES: Record<string, string> = {
  last_admin: '不能停用最后一个启用的管理员账号',
  tenant_stop_failed: '账号已停用，但租户容器停止失败，请稍后重试',
  not_found: '用户不存在或已被删除',
}

const ENABLE_ERROR_MESSAGES: Record<string, string> = {
  invalid_status: '账号状态参数不合法，请刷新后重试',
  not_found: '用户不存在或已被删除',
}

/** Only the stable `code` is read: server messages may carry runtime internals. */
function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

function mappedErrorMessage(
  error: unknown,
  messages: Record<string, string>,
  fallback: string,
): string {
  const code = errorCodeOf(error)
  return code === undefined ? fallback : (messages[code] ?? fallback)
}

function deleteErrorMessage(error: unknown): string {
  return mappedErrorMessage(error, DELETE_ERROR_MESSAGES, '删除失败')
}

/** Role currently loaded for the user; undefined while the roles list is missing. */
function roleOf(user: UserListItem): RoleWithCapabilities | undefined {
  return roles.value.find((role) => role.id === user.roleId)
}

/**
 * Only disabled, non-admin accounts may be deleted. The role must resolve to a
 * loaded non-admin role: while roles are still loading or their request failed,
 * no delete is offered at all (the gateway re-checks on its side).
 */
function canDelete(user: UserListItem): boolean {
  const role = roleOf(user)
  return user.status === 'disabled' && role !== undefined && role.kind !== 'admin'
}

function tenantActionOf(userId: number): 'restart' | 'stop' | undefined {
  return tenantBusy.value[userId]
}

function isToggling(userId: number): boolean {
  return togglingUsers.value[userId] === true
}

function isDeleting(userId: number): boolean {
  return deletingUsers.value[userId] === true
}

/**
 * Asks the admin to type the exact username, then deletes the account. The
 * gateway re-checks status/role/confirm on its side; this dialog is only a
 * guard against misclicks.
 */
async function confirmDelete(user: UserListItem): Promise<void> {
  if (isDeleting(user.id)) return
  let confirmed: string
  try {
    const result = await ElMessageBox.prompt(
      `删除用户 ${user.username} 会同时删除其登录会话与凭据记录；租户容器将被删除，home 卷保留。请输入用户名确认。`,
      '删除用户',
      {
        confirmButtonText: '删除',
        cancelButtonText: '取消',
        confirmButtonType: 'danger',
        inputPlaceholder: user.username,
        inputValidator: (value: string) =>
          value === user.username ? true : '请输入完整且完全一致的用户名',
      },
    )
    confirmed = result.value
  } catch {
    // Cancelled / closed dialog: nothing to do.
    return
  }

  deletingUsers.value = { ...deletingUsers.value, [user.id]: true }
  try {
    await api.deleteUser(user.id, confirmed)
    ElMessage.success('已删除用户')
    await Promise.all([loadUsers(), loadTenants()])
  } catch (error) {
    ElMessage.error(deleteErrorMessage(error))
  } finally {
    const next = { ...deletingUsers.value }
    delete next[user.id]
    deletingUsers.value = next
  }
}

async function loadUsers(): Promise<void> {
  loading.value = true
  try {
    const result = await api.listUsers()
    users.value = result.users
    usersLoadFailed.value = false
  } catch {
    usersLoadFailed.value = true
    errorMessage.value = '加载用户列表失败'
  } finally {
    loading.value = false
  }
}

async function loadRoles(): Promise<void> {
  try {
    const result = await api.listRoles()
    roles.value = result.roles
  } catch {
    errorMessage.value = '加载角色列表失败'
  }
}

/**
 * Loads container states. Auto refresh passes `silent` so a transient polling
 * failure does not replace whatever the admin is currently reading on screen.
 * Responses are sequenced so a slow, older request cannot overwrite newer state.
 */
async function loadTenants(options: { silent?: boolean } = {}): Promise<void> {
  const token = ++tenantRequestToken
  try {
    const result = await api.listTenants()
    if (token !== tenantRequestToken) return
    const byUser: Record<number, TenantState> = {}
    for (const tenant of result.tenants) {
      byUser[tenant.userId] = tenant.state
    }
    tenantStates.value = byUser
    tenantsUpdatedAt.value = new Date()
    tenantRefreshFailed.value = false
    // From now on a missing row reliably means `absent`; a later failure keeps
    // the last known states instead of downgrading them to unknown.
    tenantsKnown.value = true
    // A recovered poll should not leave its own stale banner behind.
    if (errorMessage.value === TENANT_LOAD_ERROR) errorMessage.value = ''
  } catch {
    if (token !== tenantRequestToken) return
    if (options.silent === true) {
      // Only a poll that failed after known data exists is announced in the
      // toolbar hint; a failed first load is the banner's job.
      if (tenantsUpdatedAt.value !== null) tenantRefreshFailed.value = true
    } else if (errorMessage.value === '') {
      errorMessage.value = TENANT_LOAD_ERROR
    }
  }
}

/** Header refresh / banner retry: reload users, roles and tenant states together. */
async function refreshAll(): Promise<void> {
  if (refreshing.value) return
  refreshing.value = true
  errorMessage.value = ''
  try {
    await Promise.all([loadUsers(), loadRoles(), loadTenants()])
  } finally {
    refreshing.value = false
  }
}

let autoRefreshTimer: ReturnType<typeof setInterval> | null = null

function stopAutoRefresh(): void {
  if (autoRefreshTimer !== null) {
    clearInterval(autoRefreshTimer)
    autoRefreshTimer = null
  }
}

function startAutoRefresh(): void {
  stopAutoRefresh()
  autoRefreshTimer = setInterval(() => {
    // A background tab has nobody looking; skip the request entirely.
    if (document.hidden) return
    void loadTenants({ silent: true })
  }, AUTO_REFRESH_MS)
}

onMounted(() => {
  void refreshAll()
  startAutoRefresh()
})

onUnmounted(stopAutoRefresh)

/** True while at least one toolbar filter narrows the list. */
const hasActiveFilters = computed(() => {
  return keyword.value !== '' || roleFilter.value !== ALL_ROLES || statusFilter.value !== 'all'
})

/**
 * Toolbar hint text: the last successful refresh time, or a warning with that
 * time while silent polling is failing (the visible states are stale then).
 */
const tenantRefreshHint = computed(() => {
  if (tenantsUpdatedAt.value === null) return ''
  const clock = formatClock(tenantsUpdatedAt.value)
  return tenantRefreshFailed.value
    ? `容器状态更新失败，显示的是 ${clock} 的数据，正在自动重试`
    : `容器状态更新于 ${clock} · 每 ${AUTO_REFRESH_MS / 1000} 秒自动刷新`
})

/** Toolbar reset; the filter watch below puts the list back on page one. */
function clearFilters(): void {
  keyword.value = ''
  roleFilter.value = ALL_ROLES
  statusFilter.value = 'all'
}

const filteredUsers = computed<UserListItem[]>(() => {
  const needle = keyword.value.trim().toLowerCase()
  return users.value.filter((user) => {
    if (roleFilter.value !== ALL_ROLES && user.roleId !== roleFilter.value) return false
    if (statusFilter.value !== 'all' && user.status !== statusFilter.value) return false
    if (needle === '') return true
    return [user.username, user.displayName, user.roleName].some((value) =>
      value.toLowerCase().includes(needle),
    )
  })
})

function isSortProp(value: string): value is SortProp {
  return (
    value === 'username' ||
    value === 'displayName' ||
    value === 'roleName' ||
    value === 'lastLoginAt'
  )
}

/**
 * Header clicks sort the filtered list client side (before pagination). The
 * table may also emit a cleared order, which restores the API order.
 */
function handleSortChange({
  prop,
  order,
}: {
  prop: string | null
  order: 'ascending' | 'descending' | null
}): void {
  if (prop === null || order === null || !isSortProp(prop)) {
    sortState.value = null
  } else {
    sortState.value = { prop, order }
  }
  currentPage.value = 1
}

/** Sort key for 最近登录: never signed in or unparsable values rank lowest. */
function lastLoginTimestamp(value: string | null): number {
  if (value === null || value === '') return Number.NEGATIVE_INFINITY
  const timestamp = new Date(value).getTime()
  return Number.isNaN(timestamp) ? Number.NEGATIVE_INFINITY : timestamp
}

/** Filtered list with the active header sort applied, before pagination. */
const sortedUsers = computed<UserListItem[]>(() => {
  const state = sortState.value
  if (state === null) return filteredUsers.value
  const prop = state.prop
  const direction = state.order === 'descending' ? -1 : 1
  return [...filteredUsers.value].sort((left, right) => {
    let comparison: number
    if (prop === 'lastLoginAt') {
      const leftTime = lastLoginTimestamp(left.lastLoginAt)
      const rightTime = lastLoginTimestamp(right.lastLoginAt)
      // Two never-signed-in users share the sentinel; subtracting them would
      // yield NaN, so equality is handled explicitly.
      comparison = leftTime === rightTime ? 0 : leftTime - rightTime
    } else {
      comparison = String(left[prop] ?? '').localeCompare(String(right[prop] ?? ''), 'zh-CN')
    }
    return comparison * direction
  })
})

const pagedUsers = computed<UserListItem[]>(() => {
  const start = (currentPage.value - 1) * pageSize.value
  return sortedUsers.value.slice(start, start + pageSize.value)
})

const emptyText = computed(() => {
  if (usersLoadFailed.value) return '用户列表加载失败，请点击上方「重试」重新加载'
  if (users.value.length === 0) return '暂无用户，点击右上角「新建用户」添加第一个账号'
  return '没有匹配的用户，试试调整搜索或筛选条件'
})

// Any filter change starts the result list from page one.
watch([keyword, roleFilter, statusFilter], () => {
  currentPage.value = 1
})
watch(pageSize, () => {
  currentPage.value = 1
})
// Shrinking results (e.g. after a deletion) must not leave the pager stranded.
watch(
  () => filteredUsers.value.length,
  (total) => {
    const maxPage = Math.max(1, Math.ceil(total / pageSize.value))
    if (currentPage.value > maxPage) currentPage.value = maxPage
  },
)

/**
 * Display state for a user row. A known entry always wins (stale is better than
 * unknown); without one, only a successful tenants load allows `absent`.
 */
function tenantStateOf(userId: number): TenantDisplayState {
  const known = tenantStates.value[userId]
  if (known !== undefined) return known
  return tenantsKnown.value ? 'absent' : 'unknown'
}

function tenantLabel(userId: number): string {
  return TENANT_STATE_LABELS[tenantStateOf(userId)]
}

function tenantTagType(userId: number): 'success' | 'info' | 'warning' | 'danger' {
  return TENANT_TAG_TYPES[tenantStateOf(userId)]
}

/** States whose container is (or should be) up: the action to offer is 重启. */
function isLiveTenantState(state: TenantDisplayState): boolean {
  return state === 'running' || state === 'starting' || state === 'error'
}

/** running / starting / error → 重启; stopped / absent / created / unknown → 启动. */
function tenantPrimaryActionLabel(userId: number): '重启' | '启动' {
  return isLiveTenantState(tenantStateOf(userId)) ? '重启' : '启动'
}

/**
 * Restart/start is unavailable for disabled accounts and while the state is
 * unknown (the tenants list never loaded, so there is nothing safe to act on).
 */
function canRestartTenant(user: UserListItem): boolean {
  return user.status !== 'disabled' && tenantStateOf(user.id) !== 'unknown'
}

/** Stop only makes sense for a container that exists and is up. */
function canStopTenant(user: UserListItem): boolean {
  return isLiveTenantState(tenantStateOf(user.id))
}

/** True while the row's "更多" menu action is still running. */
function rowMenuBusy(user: UserListItem): boolean {
  return tenantActionOf(user.id) !== undefined || isDeleting(user.id)
}

/** One command handler for the row's "更多" menu keeps the template declarative. */
function handleRowCommand(user: UserListItem, command: string): void {
  if (command === 'restart') {
    void runTenantAction(user, 'restart')
  } else if (command === 'stop') {
    void runTenantAction(user, 'stop')
  } else if (command === 'delete') {
    void confirmDelete(user)
  }
}

/**
 * Appends the server's stable error code so admins can tell 403/503 from a
 * runtime failure. The message itself is never shown.
 */
function tenantFailureMessage(prefix: string, error: unknown): string {
  const code = errorCodeOf(error)
  return code !== undefined ? `${prefix}（${code}）` : prefix
}

/**
 * Restarts or stops a user's tenant container, then refreshes the states.
 * Only the same row is locked; other rows stay operable. Stopping is
 * destructive to the user's session and asks for confirmation first.
 */
async function runTenantAction(
  user: UserListItem,
  action: 'restart' | 'stop',
): Promise<void> {
  if (tenantActionOf(user.id) !== undefined) return
  if (action === 'restart' ? !canRestartTenant(user) : !canStopTenant(user)) return
  // The restart endpoint also creates a missing container, so the label depends
  // on the state before the call: 重启 for a live container, 启动 otherwise.
  const wasLive = isLiveTenantState(tenantStateOf(user.id))
  if (action === 'stop') {
    try {
      await ElMessageBox.confirm(
        `停止后将中断 ${user.username} 当前的会话；容器会在该用户下次访问时自动重建。确定停止吗？`,
        '停止租户容器',
        {
          confirmButtonText: '停止',
          cancelButtonText: '取消',
          type: 'warning',
          confirmButtonType: 'danger',
          autofocus: false,
        },
      )
    } catch {
      return
    }
    // Another click may have started an action while the confirm was open.
    if (tenantActionOf(user.id) !== undefined) return
  }

  tenantBusy.value = { ...tenantBusy.value, [user.id]: action }
  try {
    if (action === 'restart') {
      await api.restartTenant(user.id)
      ElMessage.success(wasLive ? '已重启容器' : '已启动容器')
    } else {
      await api.stopTenant(user.id)
      ElMessage.success('已停止容器')
    }
  } catch (error) {
    // Row actions report next to the action; the page banner is reserved for
    // list-loading failures.
    ElMessage.error(tenantFailureMessage(action === 'restart' ? '重启失败' : '停止失败', error))
  } finally {
    const next = { ...tenantBusy.value }
    delete next[user.id]
    tenantBusy.value = next
    // Refresh even when the operation failed: a failed restart persists
    // state='error', so a stale tag would otherwise contradict the banner.
    await loadTenants()
  }
}

/**
 * Defaults new users to a non-admin role so a stray submit cannot grant admin.
 * When no non-admin role exists the selection stays empty and creation is blocked.
 */
function defaultRoleId(): number | null {
  const candidate = roles.value.find((role) => role.kind !== 'admin')
  return candidate?.id ?? null
}

/** Picks one character from `alphabet` using a cryptographic random index. */
function randomCharacter(alphabet: string): string {
  const [value] = crypto.getRandomValues(new Uint32Array(1))
  return alphabet[value % alphabet.length]
}

/**
 * Builds one policy-compliant random password: 14 characters from an alphabet
 * without look-alikes, patched in the rare case a character class is missed.
 */
function randomPassword(length = 14): string {
  const values = crypto.getRandomValues(new Uint32Array(length))
  const chars = Array.from(
    values,
    (value) => PASSWORD_ALPHABET[value % PASSWORD_ALPHABET.length],
  )
  if (!/\d/.test(chars.join(''))) chars[0] = randomCharacter(PASSWORD_DIGITS)
  if (!/[A-Za-z]/.test(chars.join(''))) chars[1] = randomCharacter(PASSWORD_LETTERS)
  return chars.join('')
}

/** Fills the create form with a random password that satisfies the gateway policy. */
function generatePassword(): string {
  // A fresh valid value supersedes any "password policy" error from a submit.
  createError.value = ''
  createForm.password = randomPassword()
  return createForm.password
}

/** The reset dialog offers the same generator as user creation. */
function generateResetPassword(): void {
  resetError.value = ''
  resetValue.value = randomPassword()
}

/**
 * Copies a password so the admin can hand it over without retyping it. The
 * shared helper covers the plain-HTTP fallback; the warning never echoes the
 * password itself.
 */
async function copyPassword(value: string): Promise<void> {
  if (value === '') return
  if (await copyText(value)) {
    ElMessage.success('密码已复制')
  } else {
    ElMessage.warning('复制失败，请展开密码后手动复制')
  }
}

function openCreate(): void {
  createError.value = ''
  createResult.value = null
  createForm.username = ''
  createForm.displayName = ''
  createForm.password = ''
  createForm.roleId = defaultRoleId()
  createVisible.value = true
}

/** The dialog is fully closed: the one-time password must not linger in state. */
function clearCreateResult(): void {
  createResult.value = null
  createForm.password = ''
}

async function submitCreate(): Promise<void> {
  if (createSubmitting.value) return
  createError.value = ''
  if (
    createForm.username.trim() === '' ||
    createForm.displayName.trim() === '' ||
    createForm.password === '' ||
    createForm.roleId === null
  ) {
    createError.value = '请完整填写用户名、显示名、初始密码与角色'
    return
  }

  createSubmitting.value = true
  try {
    const username = createForm.username.trim()
    const password = createForm.password
    await api.createUser({
      username,
      displayName: createForm.displayName.trim(),
      password,
      roleId: createForm.roleId,
    })
    // Keep the dialog open for a one-time hand-off: the password is write-only
    // and the admin may not have copied it before submitting.
    createResult.value = { username, password }
    ElMessage.success('已创建用户')
    await loadUsers()
  } catch (error) {
    createError.value = mappedErrorMessage(error, CREATE_ERROR_MESSAGES, '创建失败，请稍后重试')
  } finally {
    // After success the value lives in createResult until the dialog closes;
    // a failed request must drop it since the server never accepted it.
    createForm.password = ''
    createSubmitting.value = false
  }
}

/** Table slots hand back Element Plus's loose row type; narrow it to our model. */
function asUser(row: unknown): UserListItem {
  return row as UserListItem
}

function openRoleDialog(user: UserListItem): void {
  roleError.value = ''
  roleTarget.value = user
  roleDraft.value = user.roleId
  roleVisible.value = true
}

async function submitRole(): Promise<void> {
  const target = roleTarget.value
  if (roleSubmitting.value || target === null || roleDraft.value === null) return
  roleError.value = ''
  roleSubmitting.value = true
  try {
    await api.updateUser(target.id, { roleId: roleDraft.value })
    roleVisible.value = false
    ElMessage.success('已修改角色')
    await loadUsers()
  } catch (error) {
    roleError.value = mappedErrorMessage(error, ROLE_ERROR_MESSAGES, '修改角色失败，请稍后重试')
  } finally {
    roleSubmitting.value = false
  }
}

/** Disabling revokes sessions and stops the container, so it asks first. */
async function toggleStatus(user: UserListItem): Promise<void> {
  if (isToggling(user.id)) return
  const disabling = user.status === 'active'
  if (disabling) {
    try {
      await ElMessageBox.confirm(
        `停用后 ${user.username} 会被强制退出登录，且其租户容器会停止（数据保留）。确定停用吗？`,
        '停用账号',
        {
          confirmButtonText: '停用',
          cancelButtonText: '取消',
          type: 'warning',
          confirmButtonType: 'danger',
          autofocus: false,
        },
      )
    } catch {
      return
    }
    if (isToggling(user.id)) return
  }

  togglingUsers.value = { ...togglingUsers.value, [user.id]: true }
  try {
    await api.updateUser(user.id, { status: disabling ? 'disabled' : 'active' })
    ElMessage.success(disabling ? '已停用账号' : '已启用账号')
  } catch (error) {
    ElMessage.error(
      disabling
        ? mappedErrorMessage(error, DISABLE_ERROR_MESSAGES, '停用失败')
        : mappedErrorMessage(error, ENABLE_ERROR_MESSAGES, '启用失败'),
    )
  } finally {
    const next = { ...togglingUsers.value }
    delete next[user.id]
    togglingUsers.value = next
    // The gateway commits the status before stopping the container, so a
    // failed stop (tenant_stop_failed) still leaves the account disabled:
    // reload both lists instead of trusting the optimistic row state.
    await Promise.all([loadUsers(), loadTenants()])
  }
}

/** Row action: open the audit page filtered to this user's events. */
function openAuditTrail(user: UserListItem): void {
  void router.push({ path: '/audit', query: { actor: String(user.id) } })
}

/** New table rows after selection-change; Element Plus hands back loose rows. */
function handleSelectionChange(rows: UserListItem[]): void {
  selectedUsers.value = rows
}

function clearSelection(): void {
  tableRef.value?.clearSelection()
  selectedUsers.value = []
}

function openBulkRoleDialog(): void {
  if (bulkBusy.value) return
  bulkRoleError.value = ''
  bulkRoleDraft.value = defaultRoleId()
  bulkRoleVisible.value = true
}

/**
 * Enables or disables every selected account that is not already in the target
 * status, sequentially so a failure stays attributable to one user. Disabling
 * revokes sessions and stops containers, so it asks first.
 */
async function bulkUpdateStatus(target: UserStatus): Promise<void> {
  if (bulkBusy.value) return
  const label = target === 'disabled' ? '停用' : '启用'
  const eligible = selectedUsers.value.filter((user) => user.status !== target)
  if (eligible.length === 0) {
    ElMessage.success(`所选用户均已处于${label}状态`)
    return
  }
  if (target === 'disabled') {
    try {
      await ElMessageBox.confirm(
        `批量停用后，所选账号会被强制退出登录，且其租户容器会停止（数据保留）。确定停用吗？`,
        '批量停用账号',
        {
          confirmButtonText: '停用',
          cancelButtonText: '取消',
          type: 'warning',
          confirmButtonType: 'danger',
          autofocus: false,
        },
      )
    } catch {
      return
    }
    if (bulkBusy.value) return
  }

  bulkBusy.value = true
  let succeeded = 0
  let failed = 0
  let firstError = ''
  try {
    for (const user of eligible) {
      try {
        await api.updateUser(user.id, { status: target })
        succeeded += 1
      } catch (error) {
        if (failed === 0) {
          firstError = mappedErrorMessage(
            error,
            target === 'disabled' ? DISABLE_ERROR_MESSAGES : ENABLE_ERROR_MESSAGES,
            target === 'disabled' ? '停用失败' : '启用失败',
          )
        }
        failed += 1
      }
    }
  } finally {
    bulkBusy.value = false
    await Promise.all([loadUsers(), loadTenants()])
    clearSelection()
  }
  if (failed > 0) {
    ElMessage.error(`完成 ${succeeded} 个，失败 ${failed} 个：${firstError}`)
  } else {
    ElMessage.success(`已${label} ${succeeded} 个账号`)
  }
}

/** Applies one role to every selected user, sequentially, and reports counts. */
async function submitBulkRole(): Promise<void> {
  if (bulkBusy.value) return
  const roleId = bulkRoleDraft.value
  if (roleId === null) {
    bulkRoleError.value = '请选择角色'
    return
  }
  const targets = [...selectedUsers.value]
  if (targets.length === 0) return

  bulkRoleError.value = ''
  bulkBusy.value = true
  let succeeded = 0
  let failed = 0
  let firstErrorCode: string | undefined
  let firstError = ''
  try {
    for (const user of targets) {
      try {
        await api.updateUser(user.id, { roleId })
        succeeded += 1
      } catch (error) {
        if (failed === 0) {
          firstErrorCode = errorCodeOf(error)
          firstError = mappedErrorMessage(error, ROLE_ERROR_MESSAGES, '修改角色失败')
        }
        failed += 1
      }
    }
  } finally {
    bulkBusy.value = false
    await loadUsers()
  }
  // An invalid role is a dialog-level problem: keep the dialog open and show
  // the mapped error next to the select instead of closing with a toast.
  if (failed > 0 && firstErrorCode === 'invalid_role') {
    bulkRoleError.value = firstError
    return
  }
  bulkRoleVisible.value = false
  clearSelection()
  if (failed > 0) {
    ElMessage.error(`完成 ${succeeded} 个，失败 ${failed} 个：${firstError}`)
  } else {
    ElMessage.success(`已修改 ${succeeded} 个角色`)
  }
}

function openResetDialog(user: UserListItem): void {
  resetError.value = ''
  resetResult.value = null
  resetTarget.value = user
  resetValue.value = ''
  resetVisible.value = true
}

/** The dialog is fully closed: drop the one-time password from memory. */
function clearResetResult(): void {
  resetResult.value = null
  resetValue.value = ''
}

async function submitReset(): Promise<void> {
  const target = resetTarget.value
  if (resetSubmitting.value || target === null || resetValue.value === '') return
  // Snapshot the value before the request: the panel must show the password
  // that was actually set, even if the input changes while it is in flight.
  const newPassword = resetValue.value
  resetError.value = ''
  resetSubmitting.value = true
  try {
    await api.resetPassword(target.id, newPassword)
    // Keep the dialog open so the new password can be copied and handed over;
    // the write-only input is dropped now that the result panel owns the value.
    resetResult.value = { username: target.username, password: newPassword }
    resetValue.value = ''
    ElMessage.success('已重置密码')
  } catch (error) {
    resetError.value = mappedErrorMessage(error, RESET_ERROR_MESSAGES, '重置密码失败，请稍后重试')
  } finally {
    resetSubmitting.value = false
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** Local `HH:mm:ss` for the container refresh hint. */
function formatClock(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/** `YYYY-MM-DD HH:mm` in the admin's local time; empty → 从未登录, invalid → raw value. */
function formatLastLogin(value: string | null): string {
  if (value === null || value === '') return '从未登录'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  )
}
</script>

<template>
  <main class="users-page">
    <header class="page-header">
      <h1>用户管理</h1>
      <div class="page-header__actions">
        <el-button :loading="refreshing" @click="refreshAll">刷新</el-button>
        <el-button type="primary" @click="openCreate">新建用户</el-button>
      </div>
    </header>

    <el-alert
      v-if="errorMessage !== ''"
      class="page-error"
      :title="errorMessage"
      type="error"
      show-icon
      :closable="true"
      @close="errorMessage = ''"
    >
      <el-button size="small" @click="refreshAll">重试</el-button>
    </el-alert>

    <div class="users-toolbar">
      <el-input
        v-model="keyword"
        class="toolbar-search"
        placeholder="搜索用户名 / 显示名 / 角色名"
        clearable
      />
      <el-select v-model="roleFilter" class="toolbar-select" aria-label="角色筛选" filterable>
        <el-option label="全部角色" :value="ALL_ROLES" />
        <el-option
          v-for="role in roles"
          :key="role.id"
          :label="roleOptionLabel(role)"
          :value="role.id"
        />
      </el-select>
      <el-select v-model="statusFilter" class="toolbar-select" aria-label="账号状态筛选">
        <el-option label="全部状态" value="all" />
        <el-option label="启用" value="active" />
        <el-option label="停用" value="disabled" />
      </el-select>
      <el-button
        v-if="hasActiveFilters"
        class="clear-filters"
        text
        type="primary"
        @click="clearFilters"
      >
        清空筛选
      </el-button>
      <span
        v-if="tenantsUpdatedAt !== null"
        class="toolbar-refresh-hint"
        :class="{ 'toolbar-refresh-hint--failed': tenantRefreshFailed }"
      >
        {{ tenantRefreshHint }}
      </span>
    </div>

    <div
      v-if="selectedUsers.length > 0"
      v-loading="bulkBusy"
      class="bulk-bar"
      :class="{ 'bulk-bar--busy': bulkBusy }"
    >
      <span class="bulk-bar__count">已选 {{ selectedUsers.length }} 个用户</span>
      <el-button size="small" :disabled="bulkBusy" @click="bulkUpdateStatus('active')">
        批量启用
      </el-button>
      <el-button
        size="small"
        type="warning"
        :disabled="bulkBusy"
        @click="bulkUpdateStatus('disabled')"
      >
        批量停用
      </el-button>
      <el-button size="small" :disabled="bulkBusy" @click="openBulkRoleDialog">
        批量改角色
      </el-button>
      <el-button size="small" link :disabled="bulkBusy" @click="clearSelection">清空</el-button>
    </div>

    <el-table
      ref="tableRef"
      v-loading="loading"
      :data="pagedUsers"
      :empty-text="emptyText"
      row-key="id"
      border
      @selection-change="handleSelectionChange"
      @sort-change="handleSortChange"
    >
      <el-table-column type="selection" width="48" reserve-selection />
      <el-table-column prop="username" label="用户名" min-width="120" sortable="custom" />
      <el-table-column prop="displayName" label="显示名" min-width="120" sortable="custom" />
      <el-table-column prop="roleName" label="角色" min-width="110" sortable="custom" />
      <el-table-column label="账号状态" width="100">
        <template #default="scope">
          <el-tag :type="scope.row.status === 'active' ? 'success' : 'info'">
            {{ scope.row.status === 'active' ? '启用' : '停用' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="容器状态" width="110">
        <template #default="scope">
          <el-tag :type="tenantTagType(asUser(scope.row).id)">
            {{ tenantLabel(asUser(scope.row).id) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="lastLoginAt" label="最近登录" min-width="170" sortable="custom">
        <template #default="scope">
          {{ formatLastLogin(asUser(scope.row).lastLoginAt) }}
        </template>
      </el-table-column>
      <el-table-column label="操作" width="300" :fixed="narrow ? false : 'right'">
        <template #default="scope">
          <el-button
            link
            type="primary"
            @click="openAuditTrail(asUser(scope.row))"
          >
            操作记录
          </el-button>
          <el-button
            link
            type="primary"
            @click="openRoleDialog(asUser(scope.row))"
          >
            改角色
          </el-button>
          <el-button
            link
            type="warning"
            :loading="isToggling(asUser(scope.row).id)"
            :disabled="isToggling(asUser(scope.row).id)"
            @click="toggleStatus(asUser(scope.row))"
          >
            {{ scope.row.status === 'active' ? '停用' : '启用' }}
          </el-button>
          <el-button
            link
            type="danger"
            @click="openResetDialog(asUser(scope.row))"
          >
            重置密码
          </el-button>
          <el-dropdown
            trigger="click"
            class="row-actions-more"
            @command="(command: string) => handleRowCommand(asUser(scope.row), command)"
          >
            <el-button link type="primary" :loading="rowMenuBusy(asUser(scope.row))">
              更多
            </el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item
                  command="restart"
                  :disabled="
                    !canRestartTenant(asUser(scope.row)) ||
                    tenantActionOf(asUser(scope.row).id) !== undefined
                  "
                >
                  {{ tenantPrimaryActionLabel(asUser(scope.row).id) }}
                </el-dropdown-item>
                <el-dropdown-item
                  command="stop"
                  :disabled="
                    !canStopTenant(asUser(scope.row)) ||
                    tenantActionOf(asUser(scope.row).id) !== undefined
                  "
                >
                  停止
                </el-dropdown-item>
                <el-dropdown-item
                  v-if="canDelete(asUser(scope.row))"
                  command="delete"
                  divided
                  :disabled="isDeleting(asUser(scope.row).id)"
                >
                  删除
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </template>
      </el-table-column>
    </el-table>

    <el-config-provider v-if="filteredUsers.length > 0" :locale="zhCn">
      <el-pagination
        v-model:current-page="currentPage"
        v-model:page-size="pageSize"
        class="users-pagination"
        layout="total, sizes, prev, pager, next, jumper"
        :total="filteredUsers.length"
        :page-sizes="PAGE_SIZES"
      />
    </el-config-provider>

    <el-dialog
      v-model="createVisible"
      title="新建用户"
      width="420px"
      :close-on-click-modal="!createSubmitting"
      :close-on-press-escape="!createSubmitting"
      :show-close="!createSubmitting"
      @closed="clearCreateResult"
    >
      <template v-if="createResult === null">
        <el-alert
          v-if="createError !== ''"
          class="dialog-error"
          :title="createError"
          type="error"
          show-icon
          :closable="false"
        />
        <el-form label-width="90px" @submit.prevent="submitCreate">
          <el-form-item label="用户名">
            <el-input v-model="createForm.username" placeholder="用户名" autocomplete="off" />
          </el-form-item>
          <el-form-item label="显示名">
            <el-input v-model="createForm.displayName" placeholder="显示名" autocomplete="off" />
          </el-form-item>
          <el-form-item label="初始密码">
            <div class="password-field">
              <el-input
                v-model="createForm.password"
                type="password"
                show-password
                placeholder="初始密码"
                autocomplete="new-password"
              />
              <el-button
                class="password-generate"
                link
                type="primary"
                size="small"
                @click="generatePassword()"
              >
                生成随机密码
              </el-button>
              <el-button
                v-if="createForm.password !== ''"
                class="password-copy"
                link
                type="info"
                size="small"
                @click="copyPassword(createForm.password)"
              >
                复制
              </el-button>
              <p class="form-hint">{{ PASSWORD_HINT }}</p>
            </div>
          </el-form-item>
          <el-form-item label="角色">
            <el-select
              v-model="createForm.roleId"
              placeholder="选择角色"
              class="full-width"
              filterable
            >
              <el-option
                v-for="role in roles"
                :key="role.id"
                :label="roleOptionLabel(role)"
                :value="role.id"
              />
            </el-select>
          </el-form-item>
        </el-form>
      </template>
      <div v-else class="credential-result">
        <el-alert
          class="credential-result__alert"
          title="用户已创建"
          type="success"
          show-icon
          :closable="false"
        />
        <dl class="credential-result__list">
          <div class="credential-result__row">
            <dt>用户名</dt>
            <dd><code>{{ createResult.username }}</code></dd>
          </div>
          <div class="credential-result__row">
            <dt>初始密码</dt>
            <dd><code class="credential-result__secret">{{ createResult.password }}</code></dd>
          </div>
        </dl>
        <p class="credential-result__hint">
          请立即复制并转交给使用者；关闭对话框后将无法再次查看该密码。{{ INITIAL_PASSWORD_NOTICE }}
        </p>
        <el-button
          class="credential-result__copy"
          type="primary"
          plain
          @click="copyPassword(createResult.password)"
        >
          复制密码
        </el-button>
      </div>
      <template #footer>
        <template v-if="createResult === null">
          <el-button :disabled="createSubmitting" @click="createVisible = false">取消</el-button>
          <el-button
            type="primary"
            :loading="createSubmitting"
            :disabled="createForm.roleId === null"
            @click="submitCreate"
          >
            创建
          </el-button>
        </template>
        <el-button v-else type="primary" @click="createVisible = false">完成</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="roleVisible"
      title="修改角色"
      width="420px"
      :close-on-click-modal="!roleSubmitting"
      :close-on-press-escape="!roleSubmitting"
      :show-close="!roleSubmitting"
    >
      <el-alert
        v-if="roleError !== ''"
        class="dialog-error"
        :title="roleError"
        type="error"
        show-icon
        :closable="false"
      />
      <el-form label-width="90px">
        <el-form-item label="用户">
          <span>{{ roleTarget?.username }}</span>
        </el-form-item>
        <el-form-item label="角色">
          <el-select v-model="roleDraft" placeholder="选择角色" class="full-width" filterable>
            <el-option
              v-for="role in roles"
              :key="role.id"
              :label="roleOptionLabel(role)"
              :value="role.id"
            />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button :disabled="roleSubmitting" @click="roleVisible = false">取消</el-button>
        <el-button type="primary" :loading="roleSubmitting" @click="submitRole">保存</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="bulkRoleVisible"
      title="批量修改角色"
      width="420px"
      :close-on-click-modal="!bulkBusy"
      :close-on-press-escape="!bulkBusy"
      :show-close="!bulkBusy"
    >
      <el-alert
        v-if="bulkRoleError !== ''"
        class="dialog-error"
        :title="bulkRoleError"
        type="error"
        show-icon
        :closable="false"
      />
      <el-form label-width="90px">
        <el-form-item label="用户">
          <span>已选 {{ selectedUsers.length }} 个用户</span>
        </el-form-item>
        <el-form-item label="角色">
          <el-select
            v-model="bulkRoleDraft"
            placeholder="选择角色"
            class="full-width"
            filterable
          >
            <el-option
              v-for="role in roles"
              :key="role.id"
              :label="roleOptionLabel(role)"
              :value="role.id"
            />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button :disabled="bulkBusy" @click="bulkRoleVisible = false">取消</el-button>
        <el-button type="primary" :loading="bulkBusy" @click="submitBulkRole">应用</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="resetVisible"
      title="重置密码"
      width="420px"
      :close-on-click-modal="!resetSubmitting"
      :close-on-press-escape="!resetSubmitting"
      :show-close="!resetSubmitting"
      @closed="clearResetResult"
    >
      <template v-if="resetResult === null">
        <el-alert
          v-if="resetError !== ''"
          class="dialog-error"
          :title="resetError"
          type="error"
          show-icon
          :closable="false"
        />
        <el-form label-width="90px" @submit.prevent="submitReset">
          <el-form-item label="用户">
            <span>{{ resetTarget?.username }}</span>
          </el-form-item>
          <el-form-item label="新密码">
            <div class="password-field">
              <el-input
                v-model="resetValue"
                type="password"
                show-password
                placeholder="新密码"
                autocomplete="new-password"
                :disabled="resetSubmitting"
              />
              <el-button
                class="password-generate"
                link
                type="primary"
                size="small"
                :disabled="resetSubmitting"
                @click="generateResetPassword()"
              >
                生成随机密码
              </el-button>
              <el-button
                v-if="resetValue !== ''"
                class="password-copy"
                link
                type="info"
                size="small"
                :disabled="resetSubmitting"
                @click="copyPassword(resetValue)"
              >
                复制
              </el-button>
              <p class="form-hint">{{ PASSWORD_HINT }}</p>
              <p class="form-hint">{{ RESET_PASSWORD_NOTICE }}</p>
            </div>
          </el-form-item>
        </el-form>
      </template>
      <div v-else class="credential-result">
        <el-alert
          class="credential-result__alert"
          title="密码已重置"
          type="success"
          show-icon
          :closable="false"
        />
        <dl class="credential-result__list">
          <div class="credential-result__row">
            <dt>用户</dt>
            <dd><code>{{ resetResult.username }}</code></dd>
          </div>
          <div class="credential-result__row">
            <dt>新密码</dt>
            <dd><code class="credential-result__secret">{{ resetResult.password }}</code></dd>
          </div>
        </dl>
        <p class="credential-result__hint">请立即复制并转交给使用者；关闭对话框后将无法再次查看该密码。</p>
        <el-button
          class="credential-result__copy"
          type="primary"
          plain
          @click="copyPassword(resetResult.password)"
        >
          复制密码
        </el-button>
      </div>
      <template #footer>
        <template v-if="resetResult === null">
          <el-button :disabled="resetSubmitting" @click="resetVisible = false">取消</el-button>
          <el-button type="primary" :loading="resetSubmitting" @click="submitReset">重置</el-button>
        </template>
        <el-button v-else type="primary" @click="resetVisible = false">完成</el-button>
      </template>
    </el-dialog>
  </main>
</template>

<style scoped>
.users-page {
  padding: 24px;
}

.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 16px;
}

.page-header h1 {
  margin: 0;
  font-size: 20px;
}

.page-header__actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.page-error {
  margin-bottom: 16px;
}

.users-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 16px;
}

.toolbar-search {
  width: 260px;
}

.toolbar-select {
  width: 150px;
}

.toolbar-refresh-hint {
  margin-left: auto;
  align-self: center;
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.toolbar-refresh-hint.toolbar-refresh-hint--failed {
  color: var(--el-color-warning);
}

.bulk-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  margin-bottom: 12px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 4px;
  background: var(--el-fill-color-lighter);
}

.bulk-bar__count {
  margin-right: 4px;
  font-size: 13px;
  color: var(--ha-text-secondary);
}

.bulk-bar--busy {
  opacity: 0.8;
}

.users-pagination {
  margin-top: 16px;
  justify-content: flex-end;
}

.row-actions-more {
  margin-left: 12px;
  vertical-align: middle;
}

.dialog-error {
  margin-bottom: 16px;
}

.password-field {
  width: 100%;
}

.form-hint {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.4;
  color: var(--ha-text-secondary);
}

.full-width {
  width: 100%;
}

/* 一次性密码交接：成功后在对话框内展示凭据，显式「完成」才关闭。 */
.credential-result__alert {
  margin-bottom: 16px;
}

.credential-result__list {
  margin: 0 0 12px;
  padding: 12px 16px;
  background: var(--ha-panel, #f5f7fa);
  border: 1px solid var(--ha-border, #e4e7ed);
  border-radius: var(--ha-radius, 6px);
}

.credential-result__row {
  display: flex;
  gap: 16px;
  align-items: baseline;
}

.credential-result__row + .credential-result__row {
  margin-top: 8px;
}

.credential-result__row dt {
  flex: none;
  width: 64px;
  color: var(--ha-text-secondary);
  font-size: 13px;
}

.credential-result__row dd {
  margin: 0;
  min-width: 0;
}

.credential-result__secret {
  font-family: Menlo, Monaco, Consolas, monospace;
  font-size: 13px;
  word-break: break-all;
}

.credential-result__hint {
  margin: 0 0 12px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--ha-text-secondary);
}

/* 窄屏：页头动作换行，避免标题与按钮相互挤压。 */
@media (max-width: 720px) {
  .page-header {
    flex-wrap: wrap;
  }

  .page-header__actions {
    width: 100%;
    justify-content: flex-end;
  }
}
</style>
