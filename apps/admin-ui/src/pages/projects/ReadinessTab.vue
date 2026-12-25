<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  ElAlert,
  ElButton,
  ElEmpty,
  ElSkeleton,
  ElTable,
  ElTableColumn,
  ElTag,
} from 'element-plus'
import type {
  IntegrationCoverage,
  ProjectDetail,
  ProjectReadinessOverview,
  ProjectSupplyCheck,
  RoleReadiness,
  SupplyState,
} from '@hundred-artisans/shared'
import { api } from '../../api'
import { formatDateTime, supplyStateLabel, supplyStateTag, type TagType } from './project-ui'

const props = defineProps<{ project: ProjectDetail }>()

const overview = ref<ProjectReadinessOverview | null>(null)
const overviewLoading = ref(false)
const overviewError = ref<string | null>(null)
const checking = ref(false)
const checkError = ref<string | null>(null)
const supplyCheck = ref<ProjectSupplyCheck | null>(null)

/** Only the newest request may write the view; a project switch invalidates both. */
let overviewToken = 0
let checkToken = 0

const canCheck = computed(
  () => props.project.canManageIntegrations || props.project.canManageMembers,
)

/** Stable display order for the four supply states. */
const SUPPLY_STATES: SupplyState[] = ['supplied', 'stale', 'not_running', 'unknown']

/**
 * 概览的供给计数来自最近一次显式检查的 30s 缓存。有启用成员但四项全为 0
 * 说明还没检查过；此时展示「未检查」而不是四个 0，避免被读成"全部未运行"。
 * 没有启用成员时 0 是准确值（没有可检查对象）。
 */
const supplyKnown = computed(() => {
  const current = overview.value
  if (current === null || current.activeMemberCount === 0) return true
  return SUPPLY_STATES.some((state) => current.totals.supply[state] > 0)
})

const SANDBOX_MODE_LABELS: Record<string, string> = {
  'read-only': '只读',
  'workspace-write': '工作区可写',
  'danger-full-access': '完全访问',
}

const APPROVAL_POLICY_LABELS: Record<string, string> = {
  ask: '每次询问',
  never: '从不询问（自动批准）',
}

const INTEGRATION_LABELS: Record<string, string> = {
  gitlab: 'GitLab',
  oag: 'OAG',
  jenkins: 'Jenkins',
  mail: '邮件',
  'tencent-meeting': '腾讯会议',
  'tencent-docs': '腾讯文档',
  'enterprise-ops': '企业运维',
}

const COVERAGE_LABELS: Record<IntegrationCoverage['state'], string> = {
  requested: '已请求',
  requested_unsupported: '请求但运行时未支持',
  not_requested: '未请求',
  not_applicable: '不适用',
}

const COVERAGE_TAGS: Record<IntegrationCoverage['state'], TagType> = {
  requested: 'success',
  requested_unsupported: 'warning',
  not_requested: 'info',
  not_applicable: 'info',
}

/** ElTable column slots expose rows as DefaultRow; narrow back to the shared contract. */
function asRole(row: Record<PropertyKey, any>): RoleReadiness {
  return row as RoleReadiness
}

function joinNames(values: string[]): string {
  return values.length === 0 ? '—' : values.join('、')
}

/** Capability fields render only when the aggregated role actually sets them. */
function roleExtras(role: RoleReadiness): string[] {
  const extras: string[] = []
  if (role.sandboxMode !== null) {
    extras.push(`沙箱：${SANDBOX_MODE_LABELS[role.sandboxMode] ?? role.sandboxMode}`)
  }
  if (role.approvalPolicy !== null) {
    extras.push(`审批：${APPROVAL_POLICY_LABELS[role.approvalPolicy] ?? role.approvalPolicy}`)
  }
  if (role.shell !== null) extras.push(`Shell：${role.shell ? '允许' : '禁止'}`)
  if (role.webAccess !== null) extras.push(`联网：${role.webAccess ? '允许' : '禁止'}`)
  if (role.subagents !== null) extras.push(`子代理：${role.subagents ? '允许' : '禁止'}`)
  return extras
}

function roleSupplyText(role: RoleReadiness): string {
  const checked = SUPPLY_STATES.some((state) => role.supplyCounts[state] > 0)
  if (role.memberCount > 0 && !checked) return '未检查'
  return SUPPLY_STATES.map(
    (state) => `${supplyStateLabel(state)} ${role.supplyCounts[state]}`,
  ).join(' · ')
}

function integrationLabel(key: string): string {
  return INTEGRATION_LABELS[key] ?? key
}

async function loadOverview(): Promise<void> {
  const token = ++overviewToken
  overviewLoading.value = true
  overviewError.value = null
  try {
    const result = await api.getProjectCapabilityReadiness(props.project.id)
    if (token !== overviewToken) return
    overview.value = result.readiness
  } catch {
    if (token !== overviewToken) return
    overview.value = null
    overviewError.value = '能力就绪概览加载失败，请重试'
  } finally {
    if (token === overviewToken) overviewLoading.value = false
  }
}

async function runSupplyCheck(): Promise<void> {
  if (!canCheck.value || checking.value) return
  const token = ++checkToken
  checking.value = true
  checkError.value = null
  try {
    const result = await api.checkProjectCapabilitySupply(props.project.id)
    if (token !== checkToken) return
    supplyCheck.value = result.check
    // 网关按 30 秒缓存把检查结果计入概览的 supplyCounts；检查后立即重拉，
    // 避免汇总卡继续显示检查前的一排 0，与下方成员明细自相矛盾。
    await loadOverview()
  } catch {
    if (token !== checkToken) return
    checkError.value = '供给状态检查失败，请稍后重试'
  } finally {
    if (token === checkToken) checking.value = false
  }
}

// Reload when the tab is entered or the page switches to another project.
watch(
  () => props.project.id,
  () => {
    overviewToken += 1
    checkToken += 1
    checking.value = false
    overview.value = null
    checkError.value = null
    supplyCheck.value = null
    void loadOverview()
  },
  { immediate: true },
)
</script>

<template>
  <section class="readiness-tab">
    <ElAlert
      class="readiness-note"
      type="info"
      title="供给状态来自容器标签，只读，不会触发容器重建；它不是 MCP 健康检查。"
      :closable="false"
      show-icon
    />

    <div v-if="overviewLoading" class="readiness-state">
      <ElSkeleton :rows="5" animated />
    </div>

    <ElAlert
      v-else-if="overviewError !== null"
      class="readiness-state"
      :title="overviewError"
      type="warning"
      :closable="false"
      show-icon
    >
      <template #default>
        <ElButton size="small" type="primary" @click="loadOverview">重试</ElButton>
      </template>
    </ElAlert>

    <template v-else-if="overview !== null">
      <ElAlert
        v-if="!overview.tenantsAvailable"
        class="readiness-tenant-hint"
        type="info"
        title="当前部署未接入租户运行时，供给状态为未知。"
        :closable="false"
        show-icon
      />

      <dl class="readiness-summary">
        <div>
          <dt>成员</dt>
          <dd>{{ overview.memberCount }}</dd>
        </div>
        <div>
          <dt>启用成员</dt>
          <dd>{{ overview.activeMemberCount }}</dd>
        </div>
        <div v-for="state in SUPPLY_STATES" :key="state">
          <dt>{{ supplyStateLabel(state) }}</dt>
          <dd>{{ supplyKnown ? overview.totals.supply[state] : '—' }}</dd>
        </div>
        <div>
          <dt>MCP</dt>
          <dd>{{ overview.totals.mcpServers.length }}</dd>
        </div>
        <div>
          <dt>技能</dt>
          <dd>{{ overview.totals.skills.length }}</dd>
        </div>
        <div>
          <dt>工具</dt>
          <dd>{{ overview.totals.tools.length }}</dd>
        </div>
      </dl>

      <p v-if="!supplyKnown" class="readiness-summary-hint">
        供给状态尚未检查。
        {{ canCheck ? '点击下方「检查供给状态」查看成员明细。' : '请项目负责人执行供给检查。' }}
      </p>

      <ElAlert
        v-if="overview.totals.unsupportedMcpServers.length > 0"
        class="readiness-unsupported"
        type="warning"
        :title="`以下 MCP 服务已请求但运行时未支持：${overview.totals.unsupportedMcpServers.join('、')}`"
        :closable="false"
        show-icon
      />

      <h2 class="readiness-section-title">角色能力聚合</h2>
      <ElTable
        v-if="overview.roles.length > 0"
        class="readiness-roles"
        :data="overview.roles"
        size="small"
      >
        <ElTableColumn prop="roleName" label="角色" min-width="110" />
        <ElTableColumn prop="memberCount" label="成员数" width="80" />
        <ElTableColumn label="MCP" min-width="140">
          <template #default="{ row }">{{ joinNames(row.mcpServers) }}</template>
        </ElTableColumn>
        <ElTableColumn label="技能" min-width="120">
          <template #default="{ row }">{{ joinNames(row.skills) }}</template>
        </ElTableColumn>
        <ElTableColumn label="工具" min-width="120">
          <template #default="{ row }">{{ joinNames(row.tools) }}</template>
        </ElTableColumn>
        <ElTableColumn label="其它能力" min-width="180">
          <template #default="{ row }">
            <template v-if="roleExtras(asRole(row)).length > 0">
              <ElTag
                v-for="extra in roleExtras(asRole(row))"
                :key="extra"
                class="readiness-extra"
                type="info"
                size="small"
              >{{ extra }}</ElTag>
            </template>
            <span v-else>—</span>
          </template>
        </ElTableColumn>
        <ElTableColumn label="供给计数" min-width="220">
          <template #default="{ row }">{{ roleSupplyText(asRole(row)) }}</template>
        </ElTableColumn>
      </ElTable>
      <ElEmpty v-else description="暂无角色数据" :image-size="60" />

      <h2 class="readiness-section-title">企业系统覆盖</h2>
      <div v-if="overview.integrationCoverage.length > 0" class="readiness-coverage">
        <div
          v-for="coverage in overview.integrationCoverage"
          :key="coverage.key"
          class="readiness-coverage__item"
        >
          <span class="readiness-coverage__name">{{ integrationLabel(coverage.key) }}</span>
          <ElTag :type="COVERAGE_TAGS[coverage.state]" size="small">
            {{ COVERAGE_LABELS[coverage.state] }}
          </ElTag>
          <span class="readiness-coverage__count">
            {{ coverage.requestedByMembers }} 名成员请求
          </span>
        </div>
      </div>
      <p v-else class="readiness-muted">暂无企业系统覆盖数据</p>

      <section class="readiness-check">
        <div class="readiness-check__header">
          <div>
            <h2 class="readiness-section-title">成员供给状态</h2>
            <p class="readiness-check__hint">
              {{
                canCheck
                  ? '检查只读容器标签，不触发容器重建；30 秒内重复检查复用上次结果。'
                  : '由项目负责人执行供给检查'
              }}
            </p>
          </div>
          <ElButton
            v-if="canCheck"
            type="primary"
            :loading="checking"
            @click="runSupplyCheck"
          >检查供给状态</ElButton>
        </div>

        <ElAlert
          v-if="checkError !== null"
          class="readiness-check__error"
          :title="checkError"
          type="warning"
          :closable="false"
          show-icon
        />

        <div v-if="supplyCheck !== null" class="readiness-check__result">
          <p class="readiness-check__time">
            检查时间：{{ formatDateTime(supplyCheck.checkedAt) }}
          </p>
          <ElAlert
            v-if="supplyCheck.truncated"
            class="readiness-check__truncated"
            type="warning"
            title="仅检查前 100 名成员"
            :closable="false"
            show-icon
          />
          <ElTable class="readiness-members" :data="supplyCheck.members" size="small">
            <ElTableColumn prop="displayName" label="姓名" min-width="100" />
            <ElTableColumn prop="username" label="账号" min-width="110" />
            <ElTableColumn prop="roleName" label="角色" min-width="100" />
            <ElTableColumn label="状态" width="70">
              <template #default="{ row }">
                {{ row.status === 'active' ? '启用' : '停用' }}
              </template>
            </ElTableColumn>
            <ElTableColumn label="供给态" width="90">
              <template #default="{ row }">
                <ElTag :type="supplyStateTag(row.supply)" size="small">
                  {{ supplyStateLabel(row.supply) }}
                </ElTag>
              </template>
            </ElTableColumn>
            <ElTableColumn label="固定原因" min-width="140">
              <template #default="{ row }">{{ row.reason ?? '—' }}</template>
            </ElTableColumn>
          </ElTable>
        </div>
      </section>
    </template>
  </section>
</template>

<style scoped>
.readiness-tab {
  padding: 12px 4px 4px;
}

.readiness-state {
  margin-top: 12px;
  padding: 8px 0;
}

.readiness-note {
  margin-bottom: 12px;
}

.readiness-tenant-hint,
.readiness-unsupported,
.readiness-check__error {
  margin-bottom: 12px;
}

.readiness-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 28px;
  margin: 4px 0 16px;
  padding: 14px 18px;
  border: 1px solid var(--ha-border);
  border-radius: 10px;
  background: var(--ha-panel);
}

.readiness-summary div {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.readiness-summary dt {
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.readiness-summary dd {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.readiness-summary-hint {
  margin: -8px 0 16px;
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.readiness-section-title {
  margin: 18px 0 10px;
  font-size: 15px;
  font-weight: 600;
}

.readiness-extra {
  margin-right: 6px;
  margin-bottom: 2px;
}

.readiness-coverage {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 18px;
}

.readiness-coverage__item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border: 1px solid var(--ha-border);
  border-radius: 8px;
}

.readiness-coverage__name {
  font-weight: 550;
}

.readiness-coverage__count {
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.readiness-muted {
  color: var(--ha-text-secondary);
  font-size: 13px;
}

.readiness-check {
  margin-top: 8px;
}

.readiness-check__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.readiness-check__hint {
  margin: 0 0 6px;
  color: var(--ha-text-secondary);
  font-size: 13px;
}

.readiness-check__time {
  margin: 4px 0 8px;
  color: var(--ha-text-secondary);
  font-size: 13px;
}

.readiness-check__truncated {
  margin-bottom: 10px;
}

@media (max-width: 760px) {
  .readiness-summary {
    gap: 18px;
  }

  .readiness-check__header {
    flex-direction: column;
  }
}
</style>
