<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ElAlert, ElButton, ElTable, ElTableColumn, ElTag } from 'element-plus'
import { api, type SystemStatus } from '../api'

/**
 * 系统状态（只读）：限流是否生效与拒绝计数、并发闸门占用、集成探测熔断。
 * 数据来自 /api/admin/system-status，不触发任何外呼或探测。
 */
const status = ref<SystemStatus | null>(null)
const loading = ref(true)
const errorMessage = ref('')

type LimitScope = 'ip' | 'user' | 'export' | 'heavy'

const SCOPE_LABELS: Record<LimitScope, string> = {
  ip: '匿名请求（按 IP）',
  user: '登录用户',
  export: '导出接口',
  heavy: '审计链校验',
}

const GATE_LABELS: Record<string, string> = {
  export: '上下文导出',
  heavy: '审计链校验',
  supply: '供给检查',
  container: '容器操作',
  login: '登录口令校验',
}

const LIMIT_KEYS: Array<{ key: 'ipPerMinute' | 'userPerMinute' | 'exportPerMinute' | 'heavyPerMinute'; scope: LimitScope }> = [
  { key: 'ipPerMinute', scope: 'ip' },
  { key: 'userPerMinute', scope: 'user' },
  { key: 'exportPerMinute', scope: 'export' },
  { key: 'heavyPerMinute', scope: 'heavy' },
]

function gateLabel(name: string): string {
  return GATE_LABELS[name] ?? name
}

function formatSeconds(ms: number): string {
  if (ms <= 0) return '—'
  return `${Math.ceil(ms / 1000)} 秒`
}

function formatTime(iso: string | null): string {
  if (iso === null) return '—'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString()
}

async function refresh(): Promise<void> {
  loading.value = true
  errorMessage.value = ''
  try {
    status.value = await api.systemStatus()
  } catch {
    errorMessage.value = '加载系统状态失败，请稍后重试'
  } finally {
    loading.value = false
  }
}

onMounted(refresh)
</script>

<template>
  <main class="system-page" v-loading="loading">
    <header class="page-header">
      <h1>系统状态</h1>
      <div class="page-actions">
        <ElButton :loading="loading" @click="refresh">刷新</ElButton>
      </div>
    </header>

    <ElAlert
      v-if="errorMessage !== ''"
      class="page-error"
      :title="errorMessage"
      type="error"
      show-icon
      @close="errorMessage = ''"
    />

    <template v-if="status !== null">
      <section class="status-section" aria-labelledby="limit-heading">
        <h2 id="limit-heading">请求限流</h2>
        <p v-if="!status.rateLimit.enabled" class="muted">
          当前部署已关闭限流与并发闸门（HA_RATE_LIMIT=off）。
        </p>
        <div v-else class="stat-grid">
          <div v-for="rule in LIMIT_KEYS" :key="rule.key" class="stat">
            <span class="stat__label">{{ SCOPE_LABELS[rule.scope] }}</span>
            <span class="stat__value">{{ status.rateLimit.limits[rule.key] }} 次/分钟</span>
            <span class="stat__note">
              跟踪 {{ status.rateLimit.tracked[rule.scope] }} 个键 · 已拒绝
              {{ status.rateLimit.rejected[rule.scope] }} 次
            </span>
          </div>
        </div>
      </section>

      <section class="status-section" aria-labelledby="gate-heading">
        <h2 id="gate-heading">并发闸门</h2>
        <p class="muted">重活同时执行数达到容量后，请求会收到 503 与 Retry-After，而不是排队。</p>
        <ElTable :data="status.gates" border>
          <ElTableColumn label="闸门" min-width="140">
            <template #default="{ row }">{{ gateLabel(row.name) }}</template>
          </ElTableColumn>
          <ElTableColumn prop="active" label="进行中" width="100" />
          <ElTableColumn prop="capacity" label="容量" width="100" />
          <ElTableColumn prop="rejected" label="累计拒绝" width="120" />
        </ElTable>
      </section>

      <section class="status-section" aria-labelledby="circuit-heading">
        <h2 id="circuit-heading">集成探测熔断</h2>
        <p class="muted">
          连续探测失败达到阈值后进入冷却，冷却期内不再发起外呼，到期自动重试。
        </p>
        <ElTable :data="status.probeCircuits" border empty-text="暂无探测记录">
          <ElTableColumn prop="key" label="集成" min-width="120" />
          <ElTableColumn label="状态" width="110">
            <template #default="{ row }">
              <ElTag :type="row.open ? 'danger' : 'success'">
                {{ row.open ? '冷却中' : '正常' }}
              </ElTag>
            </template>
          </ElTableColumn>
          <ElTableColumn prop="consecutiveFailures" label="连续失败" width="110" />
          <ElTableColumn label="剩余冷却" width="110">
            <template #default="{ row }">{{ formatSeconds(row.retryAfterMs) }}</template>
          </ElTableColumn>
          <ElTableColumn label="最近失败时间" min-width="170">
            <template #default="{ row }">{{ formatTime(row.lastFailureAt) }}</template>
          </ElTableColumn>
        </ElTable>
      </section>

      <p class="muted">生成时间：{{ formatTime(status.generatedAt) }}</p>
    </template>
  </main>
</template>

<style scoped>
.system-page {
  padding: 24px;
}

.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}

.page-header h1 {
  margin: 0;
  font-size: 22px;
}

.status-section {
  margin: 24px 0;
}

.status-section h2 {
  margin: 0 0 8px;
  font-size: 16px;
}

.stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 12px;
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

.muted {
  color: var(--el-text-color-secondary);
  font-size: 13px;
}

.page-error {
  margin-bottom: 16px;
}

@media (max-width: 640px) {
  .system-page {
    padding: 16px;
  }
}
</style>
