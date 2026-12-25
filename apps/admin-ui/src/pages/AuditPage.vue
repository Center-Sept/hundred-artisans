<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  ElAlert,
  ElButton,
  ElDatePicker,
  ElMessage,
  ElOption,
  ElPagination,
  ElSelect,
  ElTable,
  ElTableColumn,
} from 'element-plus'
import { api, type AuditEvent, type AuditListQuery, type UserListItem } from '../api'
import { copyText } from '../clipboard'
import { currentUser } from '../session'
import {
  AUDIT_KIND_LABELS,
  auditKindLabel,
  buildAuditCsv,
  formatAuditTime,
} from './audit-csv'
import { downloadCsvFile } from './csv'

const DEFAULT_PAGE_SIZE = 20
const PAGE_SIZE_OPTIONS: number[] = [10, 20, 50]
/** The gateway refuses to return more than 500 rows per request. */
const EXPORT_PAGE_SIZE = 500
/** Safety ceiling: a filtered export this large would strain the browser. */
const MAX_EXPORT_ROWS = 50_000

/** Raised when the filtered result is larger than MAX_EXPORT_ROWS. */
class ExportTooLargeError extends Error {}

/** Filter options in a stable order: all 16 known kinds. */
const KIND_OPTIONS = Object.entries(AUDIT_KIND_LABELS).map(([value, label]) => ({ value, label }))

const route = useRoute()
const router = useRouter()

/** Positive integer without sign, decimal point or leading zeros. */
const ACTOR_QUERY_PATTERN = /^[1-9]\d*$/

/** Normalizes `?actor=` into the filter value: `system`, an id, or “all”. */
function normalizeActorQuery(value: unknown): string {
  if (value === 'system') return 'system'
  if (typeof value === 'string' && ACTOR_QUERY_PATTERN.test(value)) {
    const id = Number(value)
    if (Number.isSafeInteger(id)) return String(id)
  }
  return ''
}

const events = ref<AuditEvent[]>([])
const total = ref(0)
const page = ref(1)
const pageSize = ref<number>(DEFAULT_PAGE_SIZE)
const loading = ref(false)
const exporting = ref(false)
const verifying = ref(false)
const errorMessage = ref('')
/** True after a failed load; cleared by the next successful load. */
const loadFailed = ref(false)

/** Empty string means “all”; otherwise a value from {@link KIND_OPTIONS}. */
const kindFilter = ref('')
/** Empty string means “all”, `system` means actor_id IS NULL, otherwise a user id. */
const actorFilter = ref(normalizeActorQuery(route.query.actor))
/** `value-format="YYYY-MM-DD"`, so the picker gives ISO day strings or null. */
const dateRange = ref<[string, string] | null>(null)

const users = ref<UserListItem[]>([])
/** Preformatted “显示名（用户名）” per actor id, built once per users load. */
const actorLabels = ref<Record<number, string>>({})

/** Monotonic token so a slow, stale response cannot overwrite a newer one. */
let loadSequence = 0

/** Set while a watcher-triggered reload is already queued for this tick. */
let loadScheduled = false

/** True when at least one filter narrows the list. */
const hasActiveFilters = computed(
  () => kindFilter.value !== '' || actorFilter.value !== '' || dateRange.value !== null,
)

/**
 * Empty-state hint: a failed load takes priority over the “no records” hints,
 * because the empty table is not a real (filtered) result in that case.
 */
const emptyText = computed(() => {
  if (loadFailed.value) {
    // Point at a control that is actually on screen: the banner's 重试 while
    // the banner is open, otherwise the header's always-present 刷新.
    return errorMessage.value !== ''
      ? '审计日志加载失败，请点击上方「重试」重新加载'
      : '审计日志加载失败，请点击右上角「刷新」重新加载'
  }
  return hasActiveFilters.value ? '没有符合条件的记录，试试清空筛选' : '暂无审计记录'
})

/**
 * Builds the filter-only part of the listAudit query. The picker returns local
 * calendar days, so both bounds are converted to exact instants at the day's
 * local edges: 00:00:00.000 through 23:59:59.999. Sending the raw `YYYY-MM-DD`
 * would make the gateway read them as UTC days, which shows the wrong window
 * for every viewer outside UTC.
 */
function filterQuery(): AuditListQuery {
  const query: AuditListQuery = {}
  if (kindFilter.value !== '') query.kind = kindFilter.value
  if (actorFilter.value === 'system') {
    query.actor = 'system'
  } else if (actorFilter.value !== '') {
    const actorId = Number(actorFilter.value)
    if (Number.isSafeInteger(actorId)) query.actor = actorId
  }
  const range = dateRange.value
  if (range !== null && range.length === 2) {
    const from = new Date(`${range[0]}T00:00:00.000`)
    const to = new Date(`${range[1]}T23:59:59.999`)
    if (!Number.isNaN(from.getTime())) query.from = from.toISOString()
    if (!Number.isNaN(to.getTime())) query.to = to.toISOString()
  }
  return query
}

/** Builds the listAudit query for the current page and filters. */
function currentQuery(): AuditListQuery {
  return {
    ...filterQuery(),
    limit: pageSize.value,
    offset: (page.value - 1) * pageSize.value,
  }
}

async function load(): Promise<void> {
  const sequence = ++loadSequence
  loading.value = true
  try {
    const result = await api.listAudit(currentQuery())
    if (sequence !== loadSequence) return
    events.value = result.events
    total.value = result.total
    loadFailed.value = false
    errorMessage.value = ''
  } catch {
    if (sequence !== loadSequence) return
    // A failed reload must not keep showing rows from the previous filter set.
    events.value = []
    total.value = 0
    loadFailed.value = true
    errorMessage.value = '加载审计日志失败'
  } finally {
    if (sequence === loadSequence) loading.value = false
  }
}

/**
 * Loads the actor-name map in parallel with the audit list. This is a
 * readability aid only: a failure leaves the actor column showing numeric ids
 * and must not hide the audit trail itself.
 */
async function loadActorNames(): Promise<void> {
  try {
    const result = await api.listUsers()
    const labels: Record<number, string> = {}
    for (const user of result.users) {
      labels[user.id] = `${user.displayName}（${user.username}）`
    }
    users.value = result.users
    actorLabels.value = labels
  } catch {
    // Keep the previous map; unknown actors fall back to their numeric id.
  }
}

/**
 * Coalesces watcher-triggered reloads: several reactive updates in one tick —
 * clearing all filters, or a page-size change that also clamps the current
 * page — produce one request instead of racing duplicates.
 */
function scheduleLoad(): void {
  if (loadScheduled) return
  loadScheduled = true
  void nextTick(() => {
    loadScheduled = false
    void load()
  })
}

/** Reloads the visible page and the actor-name map (refresh and retry). */
async function refresh(): Promise<void> {
  await Promise.all([load(), loadActorNames()])
}

/** `YYYY-MM-DD` for the date on the viewer's local calendar. */
function formatLocalDay(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * Sets the picker to the last `days` local calendar days, ending today. Local
 * date arithmetic keeps the preset aligned with the local-day bounds sent by
 * {@link filterQuery}, regardless of time zone.
 */
function applyDatePreset(days: number): void {
  const end = new Date()
  end.setHours(0, 0, 0, 0)
  const start = new Date(end)
  start.setDate(start.getDate() - (days - 1))
  dateRange.value = [formatLocalDay(start), formatLocalDay(end)]
}

/**
 * Resets every filter to “all”; the batched watcher below reloads once. The
 * actor watcher below also drops `?actor=` from the URL in the same update.
 */
function clearFilters(): void {
  if (!hasActiveFilters.value) return
  kindFilter.value = ''
  actorFilter.value = ''
  dateRange.value = null
}

onMounted(() => {
  void load()
  void loadActorNames()
})

// Any filter or page-size change re-queries from page 1. All reloads go
// through scheduleLoad(), so updates that touch several refs at once still
// produce a single request.
watch([kindFilter, actorFilter, dateRange], () => {
  if (page.value !== 1) page.value = 1
  scheduleLoad()
})

watch(page, () => {
  scheduleLoad()
})

watch(pageSize, () => {
  if (page.value !== 1) page.value = 1
  scheduleLoad()
})

// `/audit?actor=<id>` (e.g. linked from the users page) prefills the actor
// filter. The route may change while this page stays mounted, so react to the
// query instead of reading it only once; absent or malformed values leave the
// current filter untouched.
watch(
  () => route.query.actor,
  (value) => {
    const next = normalizeActorQuery(value)
    if (next === '' || next === actorFilter.value) return
    actorFilter.value = next
  },
)

// The reverse direction: selecting or clearing an actor rewrites `?actor=` so
// a copied URL reproduces the same view. The route→filter watcher above stays
// the single reader of the query, and both sides no-op when they already
// agree, which keeps them from ping-ponging.
watch(actorFilter, (next) => {
  if (normalizeActorQuery(route.query.actor) === next) return
  // A rejected navigation (e.g. the session guard's request failed) must not
  // surface as an unhandled rejection; the filter itself is already applied.
  void router
    .replace({ query: { ...route.query, actor: next === '' ? undefined : next } })
    .catch(() => {})
})

function formatActor(actorId: number | null): string {
  if (actorId === null) return '系统'
  return actorLabels.value[actorId] ?? String(actorId)
}

function kindLabel(kind: string): string {
  return auditKindLabel(kind)
}

/** Single-line JSON summary for the detail cell. */
function formatDetail(detail: Record<string, unknown>): string {
  return JSON.stringify(detail)
}

/**
 * Fetches every event matching `query`, in server-sized pages. The query is a
 * snapshot captured when the export started: the reactive filters may change
 * while the export is in flight, and every page must belong to one result set.
 */
async function fetchAllForExport(query: AuditListQuery): Promise<AuditEvent[]> {
  const collected: AuditEvent[] = []
  let offset = 0
  for (;;) {
    const result = await api.listAudit({
      ...query,
      limit: EXPORT_PAGE_SIZE,
      offset,
    })
    // Refuse a runaway export before it can freeze the admin's browser; the
    // operator can narrow the filters and try again.
    if (result.total > MAX_EXPORT_ROWS) throw new ExportTooLargeError()
    collected.push(...result.events)
    offset += result.events.length
    // Stop on an empty/short page or once the reported total is covered, so a
    // stale or drifting total can never loop forever.
    if (
      result.events.length === 0 ||
      result.events.length < EXPORT_PAGE_SIZE ||
      offset >= result.total
    ) {
      return collected
    }
  }
}

/** `审计日志_YYYYMMDD_HHmm.csv` based on the viewer's local clock. */
function exportFilename(now = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}`
  return `审计日志_${date}_${time}.csv`
}

/**
 * Exports every event matching the current filters. The visible page is left
 * untouched: the export walks its own 500-row pages and only the download
 * uses the result.
 */
async function exportCsv(): Promise<void> {
  if (exporting.value) return
  const snapshot = filterQuery()
  exporting.value = true
  try {
    const all = await fetchAllForExport(snapshot)
    if (all.length === 0) {
      ElMessage.warning('没有可导出的记录')
      return
    }
    downloadCsvFile(
      buildAuditCsv(all, formatActor, {
        exportedBy: currentUser.value?.displayName ?? '未知',
        exportedAt: new Date().toISOString(),
        purpose: '审计核查',
        filters: snapshot,
      }),
      exportFilename(),
    )
  } catch (error) {
    if (error instanceof ExportTooLargeError) {
      ElMessage.warning(
        `导出记录超过 ${MAX_EXPORT_ROWS.toLocaleString()} 条，请先缩小筛选范围`,
      )
    } else {
      ElMessage.error('导出审计日志失败')
    }
  } finally {
    exporting.value = false
  }
}

/** Full pretty-printed JSON shown when the row is expanded. */
function formatDetailExpanded(detail: Record<string, unknown>): string {
  return JSON.stringify(detail, null, 2)
}

/** Pretty JSON for the optional before/after snapshots. */
function formatSnapshot(snapshot: Record<string, unknown> | null): string {
  return snapshot === null ? '—' : JSON.stringify(snapshot, null, 2)
}

/**
 * Recomputes the audit hash chain on the gateway. `ok: false` is a report, not
 * a request failure, so both verdicts surface as a message rather than a page
 * error banner.
 */
async function verifyChain(): Promise<void> {
  if (verifying.value) return
  verifying.value = true
  try {
    const result = await api.verifyAudit()
    if (result.ok) {
      ElMessage.success(`链校验通过：${result.checked} 条（链头 ${result.head.id}）`)
    } else {
      const at = result.error?.id ?? '链头'
      ElMessage.error(`链校验失败：${at}（${result.error?.reason ?? 'unknown'}）`)
    }
  } catch {
    ElMessage.error('链校验请求失败')
  } finally {
    verifying.value = false
  }
}

/** Copies the expanded event detail so it can be pasted into a ticket or chat. */
async function copyDetail(detail: Record<string, unknown>): Promise<void> {
  if (await copyText(formatDetailExpanded(detail))) {
    ElMessage.success('详情已复制')
  } else {
    ElMessage.warning('复制失败，请手动选择文本复制')
  }
}
</script>

<template>
  <main class="audit-page">
    <header class="page-header">
      <h1>审计日志</h1>
      <div class="page-actions">
        <el-button :loading="verifying" @click="verifyChain">校验链</el-button>
        <el-button :loading="loading" @click="refresh">刷新</el-button>
        <el-button type="primary" :loading="exporting" @click="exportCsv">导出 CSV</el-button>
      </div>
    </header>

    <div class="audit-filters">
      <el-select
        v-model="kindFilter"
        class="filter-select"
        placeholder="事件类型"
        filterable
        aria-label="事件类型筛选"
        :disabled="exporting"
      >
        <el-option label="全部事件类型" value="" />
        <el-option
          v-for="option in KIND_OPTIONS"
          :key="option.value"
          :label="`${option.label}（${option.value}）`"
          :value="option.value"
        />
      </el-select>

      <el-select
        v-model="actorFilter"
        class="filter-select"
        placeholder="操作者"
        filterable
        aria-label="操作者筛选"
        :disabled="exporting"
      >
        <el-option label="全部操作者" value="" />
        <el-option label="系统" value="system" />
        <el-option
          v-for="user in users"
          :key="user.id"
          :label="`${user.displayName}（${user.username}）`"
          :value="String(user.id)"
        />
      </el-select>

      <el-date-picker
        v-model="dateRange"
        class="filter-dates"
        type="daterange"
        value-format="YYYY-MM-DD"
        range-separator="至"
        start-placeholder="开始日期"
        end-placeholder="结束日期"
        aria-label="日期范围筛选"
        :disabled="exporting"
      />

      <div class="date-presets" role="group" aria-label="日期快捷">
        <el-button text size="small" class="preset-today" :disabled="exporting" @click="applyDatePreset(1)">
          今天
        </el-button>
        <el-button text size="small" :disabled="exporting" @click="applyDatePreset(7)">近7天</el-button>
        <el-button text size="small" :disabled="exporting" @click="applyDatePreset(30)">近30天</el-button>
      </div>

      <el-button
        v-if="hasActiveFilters"
        class="clear-filters"
        text
        type="primary"
        :disabled="exporting"
        @click="clearFilters"
      >
        清空筛选
      </el-button>
    </div>

    <el-alert
      v-if="errorMessage !== ''"
      class="page-error"
      :title="errorMessage"
      type="error"
      show-icon
      @close="errorMessage = ''"
    >
      <el-button size="small" type="primary" plain @click="refresh">重试</el-button>
    </el-alert>

    <el-table v-loading="loading" :data="events" :empty-text="emptyText" border>
      <el-table-column type="expand">
        <template #default="scope">
          <div class="detail-full-wrap">
            <el-button
              class="detail-copy"
              link
              type="primary"
              size="small"
              :aria-label="`复制详情：${kindLabel(scope.row.kind)} / ${scope.row.target || '无对象'}`"
              @click="copyDetail(scope.row.detail)"
            >
              复制详情
            </el-button>
            <div class="detail-meta">
              <span>IP：{{ scope.row.ip || '—' }}</span>
              <span>请求 ID：{{ scope.row.requestId || '—' }}</span>
              <span class="meta-agent">UA：{{ scope.row.userAgent || '—' }}</span>
            </div>
            <pre class="detail-full">{{ formatDetailExpanded(scope.row.detail) }}</pre>
            <template v-if="scope.row.before !== null || scope.row.after !== null">
              <div class="snapshot-grid">
                <div>
                  <div class="snapshot-title">变更前</div>
                  <pre class="detail-full">{{ formatSnapshot(scope.row.before) }}</pre>
                </div>
                <div>
                  <div class="snapshot-title">变更后</div>
                  <pre class="detail-full">{{ formatSnapshot(scope.row.after) }}</pre>
                </div>
              </div>
            </template>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="事件" min-width="210">
        <template #default="scope">
          <div class="kind-cell">
            <span class="kind-label">{{ kindLabel(scope.row.kind) }}</span>
            <code class="kind-code">{{ scope.row.kind }}</code>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="操作者" min-width="180">
        <template #default="scope">{{ formatActor(scope.row.actorId) }}</template>
      </el-table-column>
      <el-table-column prop="target" label="对象" min-width="140" />
      <el-table-column label="详情" min-width="260">
        <template #default="scope">
          <span class="detail-summary" :title="formatDetail(scope.row.detail)">
            {{ formatDetail(scope.row.detail) }}
          </span>
        </template>
      </el-table-column>
      <el-table-column label="时间" width="180">
        <template #default="scope">{{ formatAuditTime(scope.row.createdAt) }}</template>
      </el-table-column>
    </el-table>

    <el-pagination
      v-if="!loadFailed"
      v-model:current-page="page"
      v-model:page-size="pageSize"
      class="audit-pagination"
      layout="total, sizes, prev, pager, next, jumper"
      :page-sizes="PAGE_SIZE_OPTIONS"
      :total="total"
    />
  </main>
</template>

<style scoped>
.audit-page {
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

.page-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}

.audit-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 16px;
}

.filter-select {
  width: 240px;
}

.filter-dates {
  width: 300px;
}

.date-presets {
  display: flex;
  align-items: center;
  gap: 2px;
}

.page-error {
  margin-bottom: 16px;
}

.kind-cell {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
}

.kind-label {
  font-weight: 500;
}

.kind-code {
  font-size: 12px;
  color: #909399;
}

.detail-summary {
  display: block;
  max-width: 100%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-family: Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
}

.detail-full-wrap {
  position: relative;
  padding: 8px 16px;
  background: #f5f7fa;
}

.detail-copy {
  position: absolute;
  top: 6px;
  right: 12px;
}

.detail-full {
  margin: 0;
  padding-right: 80px;
  max-height: 320px;
  overflow: auto;
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-all;
}

.detail-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  margin-bottom: 8px;
  font-size: 12px;
  color: #606266;
}

.meta-agent {
  max-width: 100%;
  overflow-wrap: anywhere;
}

.snapshot-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
  margin-top: 8px;
}

.snapshot-title {
  margin-bottom: 4px;
  font-size: 12px;
  font-weight: 500;
  color: #606266;
}

.audit-pagination {
  margin-top: 16px;
  justify-content: flex-end;
}
</style>
