<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import {
  ElAlert,
  ElButton,
  ElCheckbox,
  ElCheckboxGroup,
  ElDialog,
  ElInput,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElSelect,
  ElTable,
  ElTableColumn,
  ElTag,
} from 'element-plus'
import {
  WEBHOOK_EVENT_KINDS,
  WEBHOOK_EVENT_LABELS,
  type ProjectSummary,
  type WebhookDeliverySummary,
  type WebhookEventKind,
  type WebhookSubscription,
  type WebhookSubscriptionCreated,
} from '@hundred-artisans/shared'
import { api, ApiError } from '../api'
import { copyText } from '../clipboard'

/**
 * Webhook 订阅（仅管理员）。
 *
 * 订阅把平台事件以 HMAC 签名回调推给外部系统。签名密钥只在创建/轮换时
 * 展示一次；列表、投递记录和审计都不含密钥。
 */
const webhooks = ref<WebhookSubscription[]>([])
const projects = ref<ProjectSummary[]>([])
const loading = ref(true)
const errorMessage = ref('')

const dialogOpen = ref(false)
const editing = ref<WebhookSubscription | null>(null)
const saving = ref(false)
const formError = ref('')
const form = reactive<{
  name: string
  url: string
  events: WebhookEventKind[]
  /** 0 = 全部项目；ElSelect 用 0 表达「全部」，提交时再映射为 null。 */
  projectId: number
}>({
  name: '',
  url: '',
  events: ['project.created'],
  projectId: 0,
})

const created = ref<WebhookSubscriptionCreated | null>(null)

const deliveriesOpen = ref(false)
const deliveriesLoading = ref(false)
const deliveriesFor = ref<WebhookSubscription | null>(null)
const deliveries = ref<WebhookDeliverySummary[]>([])

const subscribableEvents = WEBHOOK_EVENT_KINDS.filter((kind) => kind !== 'webhook.test')

const enabledCount = computed(() => webhooks.value.filter((item) => item.enabled).length)

function formatTime(iso: string | null): string {
  if (iso === null) return '—'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString()
}

function eventLabels(events: WebhookEventKind[]): string {
  return events
    .filter((kind) => kind !== 'webhook.test')
    .map((kind) => WEBHOOK_EVENT_LABELS[kind])
    .join('、')
}

function scopeText(item: WebhookSubscription): string {
  return item.projectId === null ? '全部项目' : (item.projectName ?? `项目 #${item.projectId}`)
}

function statusOf(item: WebhookSubscription): { label: string; type: 'success' | 'info' } {
  return item.enabled ? { label: '启用中', type: 'success' } : { label: '已停用', type: 'info' }
}

function deliveryStatusText(status: WebhookDeliverySummary['status']): string {
  if (status === 'success') return '成功'
  if (status === 'dead') return '已终止'
  if (status === 'delivering') return '投递中'
  return '待重试'
}

function deliveryStatusType(
  status: WebhookDeliverySummary['status'],
): 'success' | 'warning' | 'danger' | 'info' {
  if (status === 'success') return 'success'
  if (status === 'dead') return 'danger'
  if (status === 'delivering') return 'warning'
  return 'info'
}

function createErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'invalid_name') return '名称需为 1–50 个字符'
    if (error.code === 'invalid_events') return '至少选择一个事件，且测试事件不能作为订阅条件'
    if (error.code === 'invalid_url') return 'URL 不合法'
    if (error.code === 'http_not_allowed') return '对外回调必须使用 https'
    if (error.code === 'url_userinfo') return 'URL 不能包含用户名或口令'
    if (error.code === 'unsupported_scheme') return '只支持 http(s) URL'
    if (error.code === 'invalid_project') return '所选项目不存在'
    if (error.code === 'secrets_key_missing') return '服务端未配置密钥主密钥，暂不能创建订阅'
  }
  return '保存失败，请稍后重试'
}

async function load(): Promise<void> {
  loading.value = true
  errorMessage.value = ''
  try {
    const [hookResult, projectResult] = await Promise.all([api.listWebhooks(), api.listProjects()])
    webhooks.value = hookResult.webhooks
    projects.value = projectResult.projects
  } catch {
    errorMessage.value = '加载 Webhook 订阅失败，请稍后重试'
  } finally {
    loading.value = false
  }
}

function openCreate(): void {
  editing.value = null
  form.name = ''
  form.url = ''
  form.events = ['project.created']
  form.projectId = 0
  formError.value = ''
  dialogOpen.value = true
}

function openEdit(item: WebhookSubscription): void {
  editing.value = item
  form.name = item.name
  form.url = item.url
  form.events = [...item.events]
  form.projectId = item.projectId ?? 0
  formError.value = ''
  dialogOpen.value = true
}

async function submitForm(): Promise<void> {
  formError.value = ''
  const name = form.name.trim()
  const url = form.url.trim()
  if (name.length === 0 || name.length > 50) {
    formError.value = '名称需为 1–50 个字符'
    return
  }
  if (url.length === 0) {
    formError.value = '请填写回调 URL'
    return
  }
  if (form.events.length === 0) {
    formError.value = '至少选择一个事件'
    return
  }
  saving.value = true
  try {
    if (editing.value === null) {
      const result = await api.createWebhook({
        name,
        url,
        events: [...form.events],
        projectId: form.projectId === 0 ? null : form.projectId,
      })
      dialogOpen.value = false
      created.value = result
    } else {
      await api.updateWebhook(editing.value.id, {
        name,
        url,
        events: [...form.events],
      })
      dialogOpen.value = false
      ElMessage.success('订阅已更新')
    }
    await load()
  } catch (error) {
    formError.value = createErrorText(error)
  } finally {
    saving.value = false
  }
}

async function toggle(item: WebhookSubscription): Promise<void> {
  if (!item.enabled) {
    try {
      await api.updateWebhook(item.id, { enabled: true })
      ElMessage.success('订阅已启用')
      await load()
    } catch {
      ElMessage.error('启用失败，请稍后重试')
    }
    return
  }
  try {
    await ElMessageBox.confirm(
      `停用后，「${item.name}」不再接收任何事件。确定停用？`,
      '停用 Webhook',
      { type: 'warning', confirmButtonText: '停用', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await api.disableWebhook(item.id, 'manual')
    ElMessage.success('订阅已停用')
    await load()
  } catch {
    ElMessage.error('停用失败，请稍后重试')
  }
}

async function testDelivery(item: WebhookSubscription): Promise<void> {
  try {
    const { result } = await api.testWebhook(item.id)
    if (result.ok) {
      ElMessage.success(`测试投递成功（HTTP ${result.status ?? 200}）`)
    } else {
      ElMessage.warning(
        `测试投递失败：${result.error ?? 'unknown_error'}${
          result.status === undefined ? '' : `（HTTP ${result.status}）`
        }`,
      )
    }
    await load()
  } catch {
    ElMessage.error('测试投递失败，请稍后重试')
  }
}

async function rotate(item: WebhookSubscription): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `轮换后，旧密钥立即失效，接收方必须改用新密钥校验签名。确定轮换「${item.name}」的密钥？`,
      '轮换签名密钥',
      { type: 'warning', confirmButtonText: '轮换', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    created.value = await api.rotateWebhookSecret(item.id)
    await load()
  } catch (error) {
    ElMessage.error(createErrorText(error))
  }
}

async function openDeliveries(item: WebhookSubscription): Promise<void> {
  deliveriesFor.value = item
  deliveries.value = []
  deliveriesOpen.value = true
  deliveriesLoading.value = true
  try {
    const result = await api.listWebhookDeliveries(item.id)
    deliveries.value = result.deliveries
  } catch {
    ElMessage.error('加载投递记录失败，请稍后重试')
  } finally {
    deliveriesLoading.value = false
  }
}

async function copySecret(): Promise<void> {
  if (created.value === null) return
  const ok = await copyText(created.value.secret)
  if (ok) ElMessage.success('签名密钥已复制')
  else ElMessage.error('复制失败，请手动选择文本复制')
}

function closeCreated(): void {
  created.value = null
}

onMounted(load)
</script>

<template>
  <main class="webhooks-page" v-loading="loading">
    <header class="page-header">
      <h1>Webhook</h1>
      <div class="page-actions">
        <ElButton :loading="loading" @click="load()">刷新</ElButton>
        <ElButton type="primary" @click="openCreate">新建订阅</ElButton>
      </div>
    </header>

    <p class="page-intro">
      平台事件会以 HMAC-SHA256 签名回调推送给外部系统。请求头
      <code>x-hundred-artisans-signature: t=&lt;unix&gt;,v1=&lt;hex&gt;</code>，对
      <code>&lt;t&gt;.&lt;body&gt;</code> 计算；失败按 30s / 2m / 10m / 30m / 2h / 6h / 24h
      退避重试，第 8 次失败进入终止。签名密钥只在创建与轮换时展示一次。
    </p>

    <ElAlert
      v-if="errorMessage !== ''"
      class="page-error"
      :title="errorMessage"
      type="error"
      show-icon
      @close="errorMessage = ''"
    />

    <p v-if="!loading && webhooks.length > 0" class="page-summary">
      共 {{ webhooks.length }} 个订阅，{{ enabledCount }} 个启用中。
    </p>

    <ElTable :data="webhooks" border empty-text="还没有 Webhook 订阅">
      <ElTableColumn prop="name" label="名称" min-width="150" />
      <ElTableColumn label="回调地址" min-width="240">
        <template #default="{ row }">
          <span class="url" :title="(row as WebhookSubscription).url">
            {{ (row as WebhookSubscription).url }}
          </span>
        </template>
      </ElTableColumn>
      <ElTableColumn label="事件" min-width="220">
        <template #default="{ row }">
          <span :title="eventLabels((row as WebhookSubscription).events)">
            {{ (row as WebhookSubscription).events.length }} 个：
            {{ (row as WebhookSubscription).events[0] === undefined
              ? '—'
              : WEBHOOK_EVENT_LABELS[(row as WebhookSubscription).events[0]!] }}
          </span>
        </template>
      </ElTableColumn>
      <ElTableColumn label="范围" min-width="120">
        <template #default="{ row }">{{ scopeText(row as WebhookSubscription) }}</template>
      </ElTableColumn>
      <ElTableColumn label="状态" width="90">
        <template #default="{ row }">
          <ElTag :type="statusOf(row as WebhookSubscription).type" size="small">
            {{ statusOf(row as WebhookSubscription).label }}
          </ElTag>
        </template>
      </ElTableColumn>
      <ElTableColumn label="最近成功" min-width="160">
        <template #default="{ row }">
          {{ formatTime((row as WebhookSubscription).lastSuccessAt) }}
        </template>
      </ElTableColumn>
      <ElTableColumn label="操作" width="270">
        <template #default="{ row }">
          <ElButton link type="primary" @click="openEdit(row as WebhookSubscription)">编辑</ElButton>
          <ElButton link type="primary" @click="testDelivery(row as WebhookSubscription)">测试</ElButton>
          <ElButton link type="primary" @click="openDeliveries(row as WebhookSubscription)">投递</ElButton>
          <ElButton link type="primary" @click="rotate(row as WebhookSubscription)">轮换</ElButton>
          <ElButton
            link
            :type="(row as WebhookSubscription).enabled ? 'danger' : 'success'"
            @click="toggle(row as WebhookSubscription)"
          >{{ (row as WebhookSubscription).enabled ? '停用' : '启用' }}</ElButton>
        </template>
      </ElTableColumn>
    </ElTable>

    <ElDialog
      v-model="dialogOpen"
      :title="editing === null ? '新建 Webhook 订阅' : '编辑 Webhook 订阅'"
      width="560px"
    >
      <div class="form-field">
        <label class="form-label" for="webhook-name">名称</label>
        <ElInput id="webhook-name" v-model="form.name" maxlength="50" show-word-limit />
      </div>
      <div class="form-field">
        <label class="form-label" for="webhook-url">回调 URL</label>
        <ElInput
          id="webhook-url"
          v-model="form.url"
          placeholder="https://example.com/hooks/hundred-artisans"
        />
        <p class="field-hint">必须使用 https，且不能包含用户名/口令。</p>
      </div>
      <div class="form-field">
        <label class="form-label" for="webhook-project">订阅范围</label>
        <ElSelect
          id="webhook-project"
          v-model="form.projectId"
          class="project-select"
          :disabled="editing !== null"
          placeholder="全部项目"
        >
          <ElOption :value="0" label="全部项目（接收所有项目事件）" />
          <ElOption
            v-for="project in projects"
            :key="project.id"
            :value="project.id"
            :label="project.name"
          />
        </ElSelect>
        <p v-if="editing !== null" class="field-hint">订阅范围创建后不可修改。</p>
      </div>
      <div class="form-field">
        <span class="form-label">事件</span>
        <ElCheckboxGroup v-model="form.events">
          <ElCheckbox
            v-for="kind in subscribableEvents"
            :key="kind"
            :value="kind"
            class="event-option"
          >
            <code>{{ kind }}</code>
            <span class="event-option__label">{{ WEBHOOK_EVENT_LABELS[kind] }}</span>
          </ElCheckbox>
        </ElCheckboxGroup>
      </div>
      <ElAlert v-if="formError !== ''" :title="formError" type="error" show-icon :closable="false" />
      <template #footer>
        <ElButton :disabled="saving" @click="dialogOpen = false">取消</ElButton>
        <ElButton type="primary" :loading="saving" @click="submitForm">
          {{ editing === null ? '创建' : '保存' }}
        </ElButton>
      </template>
    </ElDialog>

    <ElDialog
      :model-value="created !== null"
      title="签名密钥"
      width="560px"
      :close-on-click-modal="false"
      @close="closeCreated"
    >
      <template v-if="created !== null">
        <ElAlert
          title="这是唯一一次展示完整密钥；关闭后无法再次查看，只能重新轮换。"
          type="warning"
          show-icon
          :closable="false"
        />
        <div class="secret-box">
          <ElInput :model-value="created.secret" readonly class="secret-input" />
          <ElButton type="primary" @click="copySecret">复制密钥</ElButton>
        </div>
        <p class="muted">接收方用该密钥校验 <code>x-hundred-artisans-signature</code>。</p>
      </template>
      <template #footer>
        <ElButton type="primary" @click="closeCreated">我已保存，关闭</ElButton>
      </template>
    </ElDialog>

    <ElDialog
      v-model="deliveriesOpen"
      :title="`投递记录：${deliveriesFor?.name ?? ''}`"
      width="760px"
    >
      <ElTable v-loading="deliveriesLoading" :data="deliveries" border empty-text="还没有投递记录">
        <ElTableColumn label="时间" min-width="160">
          <template #default="{ row }">{{ formatTime((row as WebhookDeliverySummary).createdAt) }}</template>
        </ElTableColumn>
        <ElTableColumn label="事件" min-width="180">
          <template #default="{ row }">
            <code>{{ (row as WebhookDeliverySummary).eventKind }}</code>
          </template>
        </ElTableColumn>
        <ElTableColumn label="状态" width="90">
          <template #default="{ row }">
            <ElTag :type="deliveryStatusType((row as WebhookDeliverySummary).status)" size="small">
              {{ deliveryStatusText((row as WebhookDeliverySummary).status) }}
            </ElTag>
          </template>
        </ElTableColumn>
        <ElTableColumn label="尝试" width="70">
          <template #default="{ row }">{{ (row as WebhookDeliverySummary).attempts }}</template>
        </ElTableColumn>
        <ElTableColumn label="响应" width="90">
          <template #default="{ row }">
            {{ (row as WebhookDeliverySummary).responseStatus ?? '—' }}
          </template>
        </ElTableColumn>
        <ElTableColumn label="错误" min-width="160">
          <template #default="{ row }">
            <code>{{ (row as WebhookDeliverySummary).lastError ?? '—' }}</code>
          </template>
        </ElTableColumn>
        <ElTableColumn label="下次尝试" min-width="160">
          <template #default="{ row }">
            {{ formatTime((row as WebhookDeliverySummary).nextAttemptAt) }}
          </template>
        </ElTableColumn>
      </ElTable>

      <template #footer>
        <ElButton
          :loading="deliveriesLoading"
          @click="deliveriesFor === null ? undefined : openDeliveries(deliveriesFor)"
        >刷新</ElButton>
        <ElButton @click="deliveriesOpen = false">关闭</ElButton>
      </template>
    </ElDialog>
  </main>
</template>

<style scoped>
.webhooks-page {
  padding: 24px;
}

.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 12px;
}

.page-header h1 {
  margin: 0;
  font-size: 20px;
}

.page-actions {
  display: flex;
  gap: 8px;
}

.page-intro {
  margin: 0 0 16px;
  color: var(--el-text-color-secondary);
  line-height: 1.7;
}

.page-intro code,
.url,
.mono {
  font-family: var(--el-font-family-mono, monospace);
}

.url {
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
}

.page-error {
  margin-bottom: 16px;
}

.page-summary {
  margin: 0 0 12px;
  color: var(--el-text-color-secondary);
}

.form-field {
  margin-bottom: 16px;
}

.form-label {
  display: block;
  margin-bottom: 8px;
  font-weight: 600;
}

.field-hint {
  margin: 8px 0 0;
  color: var(--el-text-color-secondary);
  font-size: 13px;
}

.project-select {
  width: 100%;
}

.event-option {
  display: flex;
  align-items: center;
  height: auto;
  margin-right: 0;
  margin-bottom: 4px;
}

.event-option__label {
  margin-left: 8px;
  color: var(--el-text-color-secondary);
}

.secret-box {
  display: flex;
  gap: 8px;
  margin: 16px 0 8px;
}

.secret-input {
  flex: 1;
}

.muted {
  color: var(--el-text-color-secondary);
}
</style>
