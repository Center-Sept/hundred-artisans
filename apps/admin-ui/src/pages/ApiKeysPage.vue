<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import {
  ElAlert,
  ElButton,
  ElCheckbox,
  ElCheckboxGroup,
  ElDatePicker,
  ElDialog,
  ElInput,
  ElMessage,
  ElMessageBox,
  ElTable,
  ElTableColumn,
  ElTag,
} from 'element-plus'
import {
  API_KEY_SCOPES,
  API_KEY_SCOPE_LABELS,
  type ApiKeyCreated,
  type ApiKeyScope,
  type ApiKeySummary,
} from '@hundred-artisans/shared'
import { api, ApiError } from '../api'
import { copyText } from '../clipboard'

/**
 * API 密钥（仅管理员）。
 *
 * 密钥供外部系统以 Bearer 方式调用 `/api/open/v1`。明文只在创建响应里出现
 * 一次：本页用一次性弹窗展示，关闭后无法再次查看；列表永远只有前缀。
 */
const keys = ref<ApiKeySummary[]>([])
const loading = ref(true)
const errorMessage = ref('')

const createOpen = ref(false)
const creating = ref(false)
const formError = ref('')
const form = reactive<{ name: string; scopes: ApiKeyScope[]; expiresAt: string }>({
  name: '',
  scopes: ['project:read'],
  expiresAt: '',
})

const created = ref<ApiKeyCreated | null>(null)

const scopeOptions = API_KEY_SCOPES.map((scope) => ({
  value: scope,
  label: API_KEY_SCOPE_LABELS[scope],
}))

const activeCount = computed(
  () => keys.value.filter((key) => key.revokedAt === null).length,
)

function formatTime(iso: string | null): string {
  if (iso === null) return '—'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString()
}

type KeyStatus = { label: string; type: 'success' | 'info' | 'warning' }

function keyStatus(key: ApiKeySummary): KeyStatus {
  if (key.revokedAt !== null) return { label: '已撤销', type: 'info' }
  if (key.expiresAt !== null && Date.parse(key.expiresAt) <= Date.now()) {
    return { label: '已过期', type: 'warning' }
  }
  return { label: '启用中', type: 'success' }
}

function createErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'invalid_name') return '名称需为 1–50 个字符'
    if (error.code === 'invalid_scopes') return '至少选择一个有效的权限范围'
    if (error.code === 'invalid_expires_at') return '过期时间必须晚于当前时间'
  }
  return '创建失败，请稍后重试'
}

function revokeErrorText(error: unknown): string {
  if (error instanceof ApiError && error.code === 'not_found') return '密钥不存在或已被删除'
  return '撤销失败，请稍后重试'
}

async function load(): Promise<void> {
  loading.value = true
  errorMessage.value = ''
  try {
    const result = await api.listApiKeys()
    keys.value = result.keys
  } catch {
    errorMessage.value = '加载 API 密钥失败，请稍后重试'
  } finally {
    loading.value = false
  }
}

function openCreate(): void {
  form.name = ''
  form.scopes = ['project:read']
  form.expiresAt = ''
  formError.value = ''
  createOpen.value = true
}

async function submitCreate(): Promise<void> {
  formError.value = ''
  const name = form.name.trim()
  if (name.length === 0 || name.length > 50) {
    formError.value = '名称需为 1–50 个字符'
    return
  }
  if (form.scopes.length === 0) {
    formError.value = '至少选择一个有效的权限范围'
    return
  }
  creating.value = true
  try {
    const result = await api.createApiKey({
      name,
      scopes: [...form.scopes],
      expiresAt: form.expiresAt === '' ? null : form.expiresAt,
    })
    createOpen.value = false
    created.value = result
    await load()
  } catch (error) {
    formError.value = createErrorText(error)
  } finally {
    creating.value = false
  }
}

async function revoke(key: ApiKeySummary): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `撤销后，使用「${key.name}」的调用会立即失败，且无法恢复。确定撤销？`,
      '撤销 API 密钥',
      { type: 'warning', confirmButtonText: '撤销', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await api.revokeApiKey(key.id)
    ElMessage.success('密钥已撤销')
    await load()
  } catch (error) {
    ElMessage.error(revokeErrorText(error))
  }
}

async function copySecret(): Promise<void> {
  if (created.value === null) return
  const ok = await copyText(created.value.secret)
  if (ok) ElMessage.success('密钥已复制')
  else ElMessage.error('复制失败，请手动选择文本复制')
}

async function copyDocUrl(): Promise<void> {
  const ok = await copyText('/api/open/v1/openapi.json')
  if (ok) ElMessage.success('契约地址已复制')
  else ElMessage.error('复制失败，请手动选择文本复制')
}

function closeCreated(): void {
  created.value = null
}

onMounted(load)
</script>

<template>
  <main class="api-keys-page" v-loading="loading">
    <header class="page-header">
      <h1>API 密钥</h1>
      <div class="page-actions">
        <ElButton :loading="loading" @click="load()">刷新</ElButton>
        <ElButton type="primary" @click="openCreate">新建密钥</ElButton>
      </div>
    </header>

    <p class="page-intro">
      供外部系统以 <code>Authorization: Bearer</code> 调用 <code>/api/open/v1</code>。密钥代理创建者的项目权限，
      并受所选 scope 收窄；明文只在创建时展示一次。
      <ElButton link type="primary" @click="copyDocUrl">复制契约地址</ElButton>
    </p>

    <ElAlert
      v-if="errorMessage !== ''"
      class="page-error"
      :title="errorMessage"
      type="error"
      show-icon
      @close="errorMessage = ''"
    />

    <p v-if="!loading && keys.length > 0" class="page-summary">
      共 {{ keys.length }} 把密钥，{{ activeCount }} 把启用中。
    </p>

    <ElTable :data="keys" border empty-text="还没有 API 密钥">
      <ElTableColumn prop="name" label="名称" min-width="140" />
      <ElTableColumn label="前缀" width="150">
        <template #default="{ row }">
          <code class="mono">{{ row.prefix }}</code>
        </template>
      </ElTableColumn>
      <ElTableColumn label="权限范围" min-width="230">
        <template #default="{ row }">
          <ElTag
            v-for="scope in row.scopes"
            :key="scope"
            class="scope-tag"
            size="small"
            :title="API_KEY_SCOPE_LABELS[scope as ApiKeyScope]"
          >
            {{ scope }}
          </ElTag>
        </template>
      </ElTableColumn>
      <ElTableColumn label="状态" width="90">
        <template #default="{ row }">
          <ElTag :type="keyStatus(row as ApiKeySummary).type" size="small">
            {{ keyStatus(row as ApiKeySummary).label }}
          </ElTag>
        </template>
      </ElTableColumn>
      <ElTableColumn label="最后使用" min-width="160">
        <template #default="{ row }">{{ formatTime((row as ApiKeySummary).lastUsedAt) }}</template>
      </ElTableColumn>
      <ElTableColumn label="过期时间" min-width="160">
        <template #default="{ row }">{{ formatTime((row as ApiKeySummary).expiresAt) }}</template>
      </ElTableColumn>
      <ElTableColumn label="创建人" min-width="110">
        <template #default="{ row }">
          {{ (row as ApiKeySummary).createdByUsername ?? '—' }}
        </template>
      </ElTableColumn>
      <ElTableColumn label="操作" width="90">
        <template #default="{ row }">
          <ElButton
            v-if="(row as ApiKeySummary).revokedAt === null"
            link
            type="danger"
            @click="revoke(row as ApiKeySummary)"
          >撤销</ElButton>
          <span v-else class="muted">—</span>
        </template>
      </ElTableColumn>
    </ElTable>

    <ElDialog v-model="createOpen" title="新建 API 密钥" width="520px">
      <div class="form-field">
        <label class="form-label" for="api-key-name">名称</label>
        <ElInput
          id="api-key-name"
          v-model="form.name"
          maxlength="50"
          show-word-limit
          placeholder="例如：发布流水线"
        />
      </div>
      <div class="form-field">
        <span class="form-label">权限范围</span>
        <ElCheckboxGroup v-model="form.scopes">
          <ElCheckbox
            v-for="option in scopeOptions"
            :key="option.value"
            :value="option.value"
            class="scope-option"
          >
            <code>{{ option.value }}</code>
            <span class="scope-option__label">{{ option.label }}</span>
          </ElCheckbox>
        </ElCheckboxGroup>
      </div>
      <div class="form-field">
        <label class="form-label" for="api-key-expiry">过期时间（可选）</label>
        <ElDatePicker
          id="api-key-expiry"
          v-model="form.expiresAt"
          type="datetime"
          value-format="YYYY-MM-DDTHH:mm:ssZ"
          placeholder="留空表示不过期"
          :disabled-date="(date: Date) => date.getTime() < Date.now() - 24 * 60 * 60 * 1000"
        />
      </div>
      <ElAlert v-if="formError !== ''" :title="formError" type="error" show-icon :closable="false" />
      <template #footer>
        <ElButton :disabled="creating" @click="createOpen = false">取消</ElButton>
        <ElButton type="primary" :loading="creating" @click="submitCreate">创建</ElButton>
      </template>
    </ElDialog>

    <ElDialog
      :model-value="created !== null"
      title="密钥已创建"
      width="560px"
      :close-on-click-modal="false"
      @close="closeCreated"
    >
      <template v-if="created !== null">
        <ElAlert
          title="这是唯一一次展示完整密钥；关闭后无法再次查看，只能重新创建。"
          type="warning"
          show-icon
          :closable="false"
        />
        <div class="secret-box">
          <ElInput :model-value="created.secret" readonly class="secret-input" />
          <ElButton type="primary" @click="copySecret">复制密钥</ElButton>
        </div>
        <p class="muted">
          名称：{{ created.key.name }} · 前缀：<code>{{ created.key.prefix }}</code>
        </p>
      </template>
      <template #footer>
        <ElButton type="primary" @click="closeCreated">我已保存，关闭</ElButton>
      </template>
    </ElDialog>
  </main>
</template>

<style scoped>
.api-keys-page {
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
.mono {
  font-family: var(--el-font-family-mono, monospace);
}

.page-error {
  margin-bottom: 16px;
}

.page-summary {
  margin: 0 0 12px;
  color: var(--el-text-color-secondary);
}

.scope-tag {
  margin: 2px 6px 2px 0;
}

.form-field {
  margin-bottom: 16px;
}

.form-label {
  display: block;
  margin-bottom: 8px;
  font-weight: 600;
}

.scope-option {
  display: flex;
  align-items: center;
  height: auto;
  margin-right: 0;
  margin-bottom: 6px;
}

.scope-option__label {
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
