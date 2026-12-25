<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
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
import {
  USAGE_MAX_WINDOW_DAYS,
  USAGE_ROUTE_CLASS_LABELS,
  type OrgUnitNode,
  type ProjectSummary,
  type UsageGroupBy,
  type UsageReport,
  type UsageReportRow,
  type UsageSummary,
} from '@hundred-artisans/shared'
import { api, ApiError, type UsageQuery } from '../api'
import { currentUser } from '../session'
import { downloadCsvFile } from './csv'
import { buildUsageChart, usageChartLabel } from './usage-chart'
import { buildUsageCsv } from './usage-csv'

const DEFAULT_PAGE_SIZE = 50
const PAGE_SIZE_OPTIONS: number[] = [20, 50, 100, 500]
/** The gateway refuses more than 500 rows per request. */
const EXPORT_PAGE_SIZE = 500
/** Safety ceiling: a filtered export this large would strain the browser. */
const MAX_EXPORT_ROWS = 50_000

/** Raised when the filtered result is larger than MAX_EXPORT_ROWS. */
class ExportTooLargeError extends Error {}

const GROUP_BY_OPTIONS: Array<{ value: UsageGroupBy; label: string }> = [
  { value: 'day', label: '按日' },
  { value: 'user', label: '按用户' },
  { value: 'route', label: '按路由' },
]

/**
 * 常驻口径提示。用量账本 v1 只统计网关可观测的事实，项目/组织归属只能
 * 按当前关系回算，页面必须一直把这两点说清楚。
 */
const SCOPE_NOTE =
  '口径说明：请求与运行时长来自网关观测，不含 token、模型与工具调用，WebSocket 不计；' +
  '项目/组织筛选按当前成员关系与当前主岗回算，历史窗口内的成员变化不会还原。'

const summaryData = ref<UsageSummary | null>(null)
const reportData = ref<UsageReport | null>(null)
const loading = ref(false)
const exporting = ref(false)
const errorMessage = ref('')
/** True after a failed load; cleared by the next successful load. */
const loadFailed = ref(false)

const groupBy = ref<UsageGroupBy>('day')
const page = ref(1)
const pageSize = ref<number>(DEFAULT_PAGE_SIZE)
/** Empty string means “all”; otherwise a numeric id as a select value. */
const projectFilter = ref('')
const orgFilter = ref('')

const projects = ref<ProjectSummary[]>([])
const orgOptions = ref<Array<{ id: number; label: string }>>([])

/** `value-format="YYYY-MM-DD"`, so the picker gives local day strings. */
const dateRange = ref<[string, string] | null>(null)

/** Monotonic token so a slow, stale response cannot overwrite a newer one. */
let loadSequence = 0
/** Set while a watcher-triggered reload is already queued for this tick. */
let loadScheduled = false

/** `YYYY-MM-DD` for the date on the viewer's local calendar. */
function formatLocalDay(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** The last `days` local calendar days, ending today (inclusive). */
function defaultRange(days: number): [string, string] {
  const end = new Date()
  end.setHours(0, 0, 0, 0)
  const start = new Date(end)
  start.setDate(start.getDate() - (days - 1))
  return [formatLocalDay(start), formatLocalDay(end)]
}

dateRange.value = defaultRange(7)

/** Number of local calendar days in the current range (inclusive). */
const windowDays = computed(() => {
  const range = dateRange.value
  if (range === null || range.length !== 2) return 0
  const from = new Date(`${range[0]}T00:00:00`)
  const to = new Date(`${range[1]}T00:00:00`)
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return 0
  return Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1
})

/** The gateway hard-caps a window at 92 days; block locally before asking. */
const windowTooLarge = computed(
  () => windowDays.value > 0 && windowDays.value > USAGE_MAX_WINDOW_DAYS,
)

const hasActiveFilters = computed(
  () => groupBy.value !== 'day' || projectFilter.value !== '' || orgFilter.value !== '',
)

const emptyText = computed(() => {
  if (loadFailed.value) {
    return errorMessage.value !== ''
      ? '用量报表加载失败，请点击上方「重试」重新加载'
      : '用量报表加载失败，请点击右上角「刷新」重新加载'
  }
  return hasActiveFilters.value ? '没有符合条件的数据，试试调整筛选' : '所选窗口暂无数据'
})

/**
 * Builds the filter-only query. The picker returns local calendar days, so
 * both bounds are converted to exact instants at the day's local edges and the
 * viewer's UTC offset travels along for the gateway's local-day grouping.
 */
function filterQuery(): UsageQuery {
  const query: UsageQuery = { tzOffsetMinutes: -new Date().getTimezoneOffset() }
  const range = dateRange.value
  if (range !== null && range.length === 2) {
    const from = new Date(`${range[0]}T00:00:00.000`)
    const to = new Date(`${range[1]}T23:59:59.999`)
    if (!Number.isNaN(from.getTime())) query.from = from.toISOString()
    if (!Number.isNaN(to.getTime())) query.to = to.toISOString()
  }
  if (projectFilter.value !== '') {
    const projectId = Number(projectFilter.value)
    if (Number.isSafeInteger(projectId)) query.projectId = projectId
  }
  if (orgFilter.value !== '') {
    const orgUnitId = Number(orgFilter.value)
    if (Number.isSafeInteger(orgUnitId)) query.orgUnitId = orgUnitId
  }
  return query
}

/**
 * Loads the KPI summary and the grouped report. The two requests run serially:
 * the report gate has capacity 1, so firing both at once would make one of
 * them bounce with 503.
 */
async function load(): Promise<void> {
  if (windowTooLarge.value) {
    summaryData.value = null
    reportData.value = null
    loadFailed.value = false
    errorMessage.value = ''
    return
  }
  const sequence = ++loadSequence
  loading.value = true
  try {
    const base = filterQuery()
    const nextSummary = await api.usageSummary(base)
    if (sequence !== loadSequence) return
    summaryData.value = nextSummary
    const nextReport = await api.usageReport({
      ...base,
      groupBy: groupBy.value,
      limit: pageSize.value,
      offset: (page.value - 1) * pageSize.value,
    })
    if (sequence !== loadSequence) return
    reportData.value = nextReport
    loadFailed.value = false
    errorMessage.value = ''
  } catch (error) {
    if (sequence !== loadSequence) return
    // A failed reload must not keep showing numbers from the previous query.
    summaryData.value = null
    reportData.value = null
    loadFailed.value = true
    errorMessage.value =
      error instanceof ApiError && error.status === 503
        ? '报表查询繁忙（并发闸门已满），请稍后重试'
        : '加载用量报表失败'
  } finally {
    if (sequence === loadSequence) loading.value = false
  }
}

/**
 * Coalesces watcher-triggered reloads: several reactive updates in one tick
 * produce one request instead of racing duplicates.
 */
function scheduleLoad(): void {
  if (loadScheduled) return
  loadScheduled = true
  void nextTick(() => {
    loadScheduled = false
    void load()
  })
}

async function refresh(): Promise<void> {
  await load()
}

function applyDatePreset(days: number): void {
  dateRange.value = defaultRange(days)
}

/** Resets the narrowing filters; the batched watcher reloads once. */
function clearFilters(): void {
  if (!hasActiveFilters.value) return
  groupBy.value = 'day'
  projectFilter.value = ''
  orgFilter.value = ''
}

/** Flattens the org tree into indented select options. */
function flattenOrgTree(nodes: readonly OrgUnitNode[], depth = 0): Array<{ id: number; label: string }> {
  const options: Array<{ id: number; label: string }> = []
  for (const node of nodes) {
    options.push({ id: node.id, label: `${'　'.repeat(depth)}${node.name}` })
    options.push(...flattenOrgTree(node.children, depth + 1))
  }
  return options
}

/**
 * Filter option lists are a convenience only: a failure leaves “全部项目/全部组织”
 * selected and must not hide the report itself.
 */
async function loadFilterOptions(): Promise<void> {
  const [projectResult, orgResult] = await Promise.allSettled([
    api.listProjects(),
    api.getOrgTree(),
  ])
  if (projectResult.status === 'fulfilled') projects.value = projectResult.value.projects
  if (orgResult.status === 'fulfilled') orgOptions.value = flattenOrgTree(orgResult.value.tree)
}

onMounted(() => {
  void loadFilterOptions()
  void load()
})

// A response that lands after the page is gone must not touch its state or
// fire the follow-up report request.
onBeforeUnmount(() => {
  loadSequence += 1
})

watch([groupBy, dateRange, projectFilter, orgFilter], () => {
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

// —— 展示格式化 ——

function formatNumber(value: number): string {
  return value.toLocaleString()
}

function formatMs(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '—'
  return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—'
  const total = Math.round(seconds)
  const days = Math.floor(total / 86_400)
  const hours = Math.floor((total % 86_400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (days > 0) return `${days} 天 ${hours} 小时`
  if (hours > 0) return `${hours} 小时 ${minutes} 分`
  if (minutes > 0) return `${minutes} 分`
  return `${total} 秒`
}

/** Template helpers take `unknown` because Element Plus rows are DefaultRow. */
function averageMs(row: unknown): number {
  const value = row as { requests?: unknown; durationMsSum?: unknown }
  const requests = Number(value.requests ?? 0)
  const sum = Number(value.durationMsSum ?? 0)
  return requests > 0 ? Math.round(sum / requests) : 0
}

function userLabel(row: unknown): string {
  const value = row as {
    userId?: number | null
    displayName?: string | null
    username?: string | null
  }
  if (value.userId === 0) return '匿名'
  return value.displayName ?? value.username ?? `#${value.userId ?? '—'}`
}

function routeLabel(routeClass: string): string {
  return USAGE_ROUTE_CLASS_LABELS[routeClass as keyof typeof USAGE_ROUTE_CLASS_LABELS] ?? routeClass
}

/** KPI cards from the summary; percentages are against the window total. */
const kpis = computed(() => {
  const summary = summaryData.value
  if (summary === null) return []
  const total = summary.requests.total
  const share = (value: number): string =>
    total > 0 ? `占 ${((value / total) * 100).toFixed(1)}%` : '占比 —'
  return [
    {
      label: '请求总数',
      value: formatNumber(total),
      note: `匿名 ${formatNumber(summary.requests.anonymousRequests)} 次`,
    },
    {
      label: '4xx 响应',
      value: formatNumber(summary.requests.status['4xx']),
      note: share(summary.requests.status['4xx']),
    },
    {
      label: '5xx 响应',
      value: formatNumber(summary.requests.status['5xx']),
      note: share(summary.requests.status['5xx']),
    },
    {
      label: '平均耗时',
      value: formatMs(total > 0 ? summary.requests.durationMsSum / total : 0),
      note: `最大 ${formatMs(summary.requests.durationMsMax)}`,
    },
    {
      label: '独立用户',
      value: formatNumber(summary.requests.users),
      note: `Open API Key ${formatNumber(summary.requests.apiKeys)} 个`,
    },
    {
      label: '运行时长',
      value: formatDuration(summary.runtime.runtimeSeconds),
      note: `${summary.runtime.sessions} 个区间 · 当前运行 ${summary.runtime.openSessions} 个`,
    },
    {
      label: '活跃用户',
      value: formatNumber(summary.runtime.activeUsers),
      note: '窗口内有租户运行的用户',
    },
    {
      label: '请求状态',
      value: `${formatNumber(summary.requests.status['2xx'])} 成功`,
      note: `5xx ${formatNumber(summary.requests.status['5xx'])} · 其它 ${formatNumber(summary.requests.status.other)}`,
    },
  ]
})

/** Chart geometry only when the report is grouped by day. */
const chart = computed(() => {
  const report = reportData.value
  if (report === null || report.groupBy !== 'day') return null
  return buildUsageChart(
    report.rows.map((row) => ({
      day: String((row as { day?: unknown }).day ?? ''),
      requests: Number((row as { requests?: unknown }).requests ?? 0),
    })),
  )
})

const chartLabel = computed(() => (chart.value === null ? '' : usageChartLabel(chart.value)))

/** The approximation banner text for the active project/org filter, if any. */
const approximationNote = computed(() => summaryData.value?.approximation?.note ?? '')

// —— CSV 导出 ——

/** `用量报表_YYYYMMDD_HHmm.csv` based on the viewer's local clock. */
function exportFilename(now = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}`
  return `用量报表_${date}_${time}.csv`
}

/**
 * Fetches every row of the current grouping in 500-row pages. The filter query
 * is a snapshot captured when the export starts, so a mid-export filter change
 * cannot mix two result sets.
 */
async function fetchAllForExport(
  base: UsageQuery,
  group: UsageGroupBy,
): Promise<UsageReportRow[]> {
  const collected: UsageReportRow[] = []
  let offset = 0
  for (;;) {
    const result = await api.usageReport({
      ...base,
      groupBy: group,
      limit: EXPORT_PAGE_SIZE,
      offset,
    })
    if (result.total > MAX_EXPORT_ROWS) throw new ExportTooLargeError()
    collected.push(...result.rows)
    offset += result.rows.length
    if (
      result.rows.length === 0 ||
      result.rows.length < EXPORT_PAGE_SIZE ||
      offset >= result.total
    ) {
      return collected
    }
  }
}

async function exportCsv(): Promise<void> {
  if (exporting.value || windowTooLarge.value) return
  const base = filterQuery()
  const group = groupBy.value
  exporting.value = true
  try {
    const all = await fetchAllForExport(base, group)
    if (all.length === 0) {
      ElMessage.warning('没有可导出的数据')
      return
    }
    downloadCsvFile(
      buildUsageCsv(group, all, {
        exportedBy: currentUser.value?.displayName ?? '未知',
        exportedAt: new Date().toISOString(),
        filters: { ...base, groupBy: group },
      }),
      exportFilename(),
    )
  } catch (error) {
    if (error instanceof ExportTooLargeError) {
      ElMessage.warning(
        `导出记录超过 ${MAX_EXPORT_ROWS.toLocaleString()} 条，请先缩小筛选范围`,
      )
    } else if (error instanceof ApiError && error.status === 503) {
      ElMessage.error('报表查询繁忙（并发闸门已满），请稍后重试')
    } else {
      ElMessage.error('导出用量报表失败')
    }
  } finally {
    exporting.value = false
  }
}
</script>

<template>
  <main class="usage-page">
    <header class="page-header">
      <h1>用量报表</h1>
      <div class="page-actions">
        <el-button :loading="loading" @click="refresh">刷新</el-button>
        <el-button
          type="primary"
          :loading="exporting"
          :disabled="windowTooLarge"
          @click="exportCsv"
        >
          导出 CSV
        </el-button>
      </div>
    </header>

    <el-alert
      class="scope-note"
      type="info"
      :closable="false"
      show-icon
      :title="SCOPE_NOTE"
    />

    <div class="usage-filters">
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
        <el-button text size="small" :disabled="exporting" @click="applyDatePreset(7)">
          近7天
        </el-button>
        <el-button text size="small" :disabled="exporting" @click="applyDatePreset(30)">
          近30天
        </el-button>
        <el-button text size="small" :disabled="exporting" @click="applyDatePreset(90)">
          近90天
        </el-button>
      </div>

      <el-select
        v-model="groupBy"
        class="filter-select"
        aria-label="分组方式"
        :disabled="exporting"
      >
        <el-option
          v-for="option in GROUP_BY_OPTIONS"
          :key="option.value"
          :label="option.label"
          :value="option.value"
        />
      </el-select>

      <el-select
        v-model="projectFilter"
        class="filter-select"
        placeholder="全部项目"
        filterable
        aria-label="项目筛选"
        :disabled="exporting"
      >
        <el-option label="全部项目" value="" />
        <el-option
          v-for="project in projects"
          :key="project.id"
          :label="project.name"
          :value="String(project.id)"
        />
      </el-select>

      <el-select
        v-model="orgFilter"
        class="filter-select"
        placeholder="全部组织"
        filterable
        aria-label="组织筛选"
        :disabled="exporting"
      >
        <el-option label="全部组织" value="" />
        <el-option
          v-for="option in orgOptions"
          :key="option.id"
          :label="option.label"
          :value="String(option.id)"
        />
      </el-select>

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
      v-if="windowTooLarge"
      class="page-error"
      type="warning"
      show-icon
      :closable="false"
      :title="`时间跨度超过 ${USAGE_MAX_WINDOW_DAYS} 天，请缩小日期范围`"
    />

    <el-alert
      v-else-if="errorMessage !== ''"
      class="page-error"
      :title="errorMessage"
      type="error"
      show-icon
      @close="errorMessage = ''"
    >
      <el-button size="small" type="primary" plain @click="refresh">重试</el-button>
    </el-alert>

    <el-alert
      v-if="approximationNote !== ''"
      class="approximation-note"
      type="warning"
      :closable="false"
      show-icon
      :title="approximationNote"
    />

    <section v-if="summaryData !== null" class="kpi-grid" aria-label="用量概览">
      <div v-for="kpi in kpis" :key="kpi.label" class="stat">
        <span class="stat__label">{{ kpi.label }}</span>
        <span class="stat__value">{{ kpi.value }}</span>
        <span class="stat__note">{{ kpi.note }}</span>
      </div>
    </section>

    <section v-if="chart !== null" class="chart-section" aria-labelledby="usage-chart-heading">
      <h2 id="usage-chart-heading">按日请求数</h2>
      <svg
        v-if="chart.bars.length > 0"
        class="usage-chart"
        :viewBox="`0 0 ${chart.width} ${chart.height}`"
        role="img"
        :aria-label="chartLabel"
      >
        <line
          class="usage-axis"
          :x1="chart.plot.x"
          :y1="chart.plot.y + chart.plot.height"
          :x2="chart.plot.x + chart.plot.width"
          :y2="chart.plot.y + chart.plot.height"
        />
        <text class="usage-max" :x="4" :y="chart.plot.y + 10">{{ chart.maxRequests }}</text>
        <rect
          v-for="bar in chart.bars"
          :key="bar.day"
          class="usage-bar"
          :x="bar.x"
          :y="bar.y"
          :width="bar.width"
          :height="bar.height"
        >
          <title>{{ bar.day }}：{{ bar.requests }} 次请求</title>
        </rect>
      </svg>
      <p v-else class="muted">所选窗口暂无请求数据</p>
    </section>

    <el-table v-if="groupBy === 'day'" v-loading="loading" :data="reportData?.rows ?? []" :empty-text="emptyText" border>
      <el-table-column prop="day" label="日期" min-width="120" />
      <el-table-column prop="requests" label="请求" min-width="90" />
      <el-table-column label="2xx" min-width="80">
        <template #default="scope">{{ scope.row.status['2xx'] }}</template>
      </el-table-column>
      <el-table-column label="4xx" min-width="80">
        <template #default="scope">{{ scope.row.status['4xx'] }}</template>
      </el-table-column>
      <el-table-column label="5xx" min-width="80">
        <template #default="scope">{{ scope.row.status['5xx'] }}</template>
      </el-table-column>
      <el-table-column prop="users" label="去重用户" min-width="100" />
      <el-table-column prop="apiKeys" label="API Key" min-width="90" />
      <el-table-column label="平均耗时" min-width="100">
        <template #default="scope">{{ formatMs(averageMs(scope.row)) }}</template>
      </el-table-column>
      <el-table-column label="最大耗时" min-width="100">
        <template #default="scope">{{ formatMs(scope.row.durationMsMax) }}</template>
      </el-table-column>
      <el-table-column label="运行时长" min-width="110">
        <template #default="scope">{{ formatDuration(scope.row.runtimeSeconds) }}</template>
      </el-table-column>
      <el-table-column prop="sessions" label="区间数" min-width="90" />
    </el-table>

    <el-table v-else-if="groupBy === 'user'" v-loading="loading" :data="reportData?.rows ?? []" :empty-text="emptyText" border>
      <el-table-column label="用户" min-width="180">
        <template #default="scope">
          <div class="user-cell">
            <span>{{ userLabel(scope.row) }}</span>
            <code v-if="scope.row.userId !== 0" class="user-code">{{ scope.row.username }}</code>
          </div>
        </template>
      </el-table-column>
      <el-table-column prop="requests" label="请求" min-width="90" />
      <el-table-column label="2xx" min-width="80">
        <template #default="scope">{{ scope.row.status['2xx'] }}</template>
      </el-table-column>
      <el-table-column label="4xx" min-width="80">
        <template #default="scope">{{ scope.row.status['4xx'] }}</template>
      </el-table-column>
      <el-table-column label="5xx" min-width="80">
        <template #default="scope">{{ scope.row.status['5xx'] }}</template>
      </el-table-column>
      <el-table-column prop="apiKeys" label="API Key" min-width="90" />
      <el-table-column label="平均耗时" min-width="100">
        <template #default="scope">{{ formatMs(averageMs(scope.row)) }}</template>
      </el-table-column>
      <el-table-column label="最大耗时" min-width="100">
        <template #default="scope">{{ formatMs(scope.row.durationMsMax) }}</template>
      </el-table-column>
      <el-table-column label="运行时长" min-width="110">
        <template #default="scope">{{ formatDuration(scope.row.runtimeSeconds) }}</template>
      </el-table-column>
      <el-table-column prop="sessions" label="区间数" min-width="90" />
    </el-table>

    <el-table v-else v-loading="loading" :data="reportData?.rows ?? []" :empty-text="emptyText" border>
      <el-table-column label="路由分类" min-width="160">
        <template #default="scope">
          <div class="route-cell">
            <span>{{ routeLabel(scope.row.routeClass) }}</span>
            <code class="route-code">{{ scope.row.routeClass }}</code>
          </div>
        </template>
      </el-table-column>
      <el-table-column prop="requests" label="请求" min-width="90" />
      <el-table-column label="2xx" min-width="80">
        <template #default="scope">{{ scope.row.status['2xx'] }}</template>
      </el-table-column>
      <el-table-column label="4xx" min-width="80">
        <template #default="scope">{{ scope.row.status['4xx'] }}</template>
      </el-table-column>
      <el-table-column label="5xx" min-width="80">
        <template #default="scope">{{ scope.row.status['5xx'] }}</template>
      </el-table-column>
      <el-table-column prop="users" label="去重用户" min-width="100" />
      <el-table-column prop="apiKeys" label="API Key" min-width="90" />
      <el-table-column label="平均耗时" min-width="100">
        <template #default="scope">{{ formatMs(averageMs(scope.row)) }}</template>
      </el-table-column>
      <el-table-column label="最大耗时" min-width="100">
        <template #default="scope">{{ formatMs(scope.row.durationMsMax) }}</template>
      </el-table-column>
    </el-table>

    <el-pagination
      v-if="!loadFailed && !windowTooLarge && reportData !== null"
      v-model:current-page="page"
      v-model:page-size="pageSize"
      class="usage-pagination"
      layout="total, sizes, prev, pager, next, jumper"
      :page-sizes="PAGE_SIZE_OPTIONS"
      :total="reportData.total"
    />
  </main>
</template>

<style scoped>
.usage-page {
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

.scope-note {
  margin-bottom: 16px;
}

.usage-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 16px;
}

.filter-select {
  width: 180px;
}

.filter-dates {
  width: 300px;
}

.date-presets {
  display: flex;
  align-items: center;
  gap: 2px;
}

.page-error,
.approximation-note {
  margin-bottom: 16px;
}

.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px;
  margin-bottom: 24px;
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px 16px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
}

.stat__label {
  color: var(--el-text-color-secondary);
  font-size: 13px;
}

.stat__value {
  font-size: 18px;
  font-weight: 600;
}

.stat__note {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.chart-section {
  margin-bottom: 24px;
}

.chart-section h2 {
  margin: 0 0 8px;
  font-size: 16px;
}

.usage-chart {
  width: 100%;
  max-width: 900px;
  height: auto;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  background: #fff;
}

.usage-axis {
  stroke: var(--el-border-color);
  stroke-width: 1;
}

.usage-max {
  fill: var(--el-text-color-secondary);
  font-size: 10px;
}

.usage-bar {
  fill: var(--ha-primary, #409eff);
  opacity: 0.85;
}

.user-cell,
.route-cell {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
}

.user-code,
.route-code {
  font-size: 12px;
  color: #909399;
}

.muted {
  color: var(--el-text-color-secondary);
  font-size: 13px;
}

.usage-pagination {
  margin-top: 16px;
  justify-content: flex-end;
}

@media (max-width: 640px) {
  .usage-page {
    padding: 16px;
  }

  .filter-select,
  .filter-dates {
    width: 100%;
  }
}
</style>
