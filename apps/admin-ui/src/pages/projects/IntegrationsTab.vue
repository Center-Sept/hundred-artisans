<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { RouterLink } from 'vue-router'
import {
  ElAlert,
  ElButton,
  ElDialog,
  ElEmpty,
  ElForm,
  ElFormItem,
  ElInput,
  ElMessage,
  ElSkeleton,
  ElSwitch,
  ElTag,
} from 'element-plus'
import type {
  IntegrationCredentialKind,
  ProjectDetail,
  ProjectIntegrationView,
} from '@hundred-artisans/shared'
import { api, ApiError, type SecretKind } from '../../api'
import { copyText } from '../../clipboard'
import { cardFor, SECRET_CARDS, type CardDef } from '../secret-cards'
import {
  configStateLabel,
  configStateTag,
  credentialStateLabel,
  credentialStateTag,
  formatDateTime,
  probeStateLabel,
  probeStateTag,
} from './project-ui'

const props = defineProps<{ project: ProjectDetail }>()
const emit = defineEmits<{ changed: [] }>()

const integrations = ref<ProjectIntegrationView[]>([])
const loading = ref(true)
const loadFailed = ref(false)
/** Only the newest list response may be applied. */
let loadToken = 0
/** Async callbacks must not toast or emit after the tab was left. */
let disposed = false

onBeforeUnmount(() => {
  disposed = true
})

/**
 * Keeps a fresher local probe result when a response carrying an older server
 * snapshot arrives. A probe can resolve while a list/PUT request is in flight;
 * that response must not revert the tag to the previously cached probe.
 */
function withFresherProbe(
  view: ProjectIntegrationView,
  previous: ProjectIntegrationView | undefined,
): ProjectIntegrationView {
  const local = previous?.probe
  if (local === undefined || local.checkedAt === null) return view
  if (view.probe.checkedAt === null) return { ...view, probe: local }
  const localAt = new Date(local.checkedAt).getTime()
  const serverAt = new Date(view.probe.checkedAt).getTime()
  return localAt > serverAt ? { ...view, probe: local } : view
}

function applyIntegrations(next: ProjectIntegrationView[]): void {
  const current = new Map(integrations.value.map((view) => [view.key, view]))
  integrations.value = next.map((view) => withFresherProbe(view, current.get(view.key)))
}

/**
 * Loads the integration views. A silent refresh after a write keeps the cards
 * on screen instead of replacing them with the loading skeleton.
 */
async function load(options: { silent?: boolean } = {}): Promise<void> {
  const token = ++loadToken
  if (options.silent !== true) loading.value = true
  try {
    const result = await api.listProjectIntegrations(props.project.id)
    if (disposed || token !== loadToken) return
    applyIntegrations(result.integrations)
    loadFailed.value = false
  } catch {
    if (disposed || token !== loadToken) return
    if (options.silent !== true) loadFailed.value = true
  } finally {
    if (!disposed && token === loadToken && options.silent !== true) loading.value = false
  }
}

/** Missing required field keys translated to the labels the form shows. */
function missingFieldLabels(view: ProjectIntegrationView): string[] {
  return view.missingConfig.map((key) => {
    const field = view.configFields.find((entry) => entry.key === key)
    return field?.label ?? key
  })
}

/**
 * Credential guides come from the same card definitions as 「我的密钥」.
 * Unknown kinds are skipped instead of letting `cardFor` throw mid-render.
 */
function secretCardOf(kind: IntegrationCredentialKind): CardDef | null {
  if (!SECRET_CARDS.some((card) => card.kind === kind.kind)) return null
  return cardFor(kind.kind as SecretKind)
}

/** Personal credential guides shown for a system, deduplicated per card. */
function guideCards(view: ProjectIntegrationView): CardDef[] {
  const cards: CardDef[] = []
  for (const kind of view.credential.kinds) {
    const card = secretCardOf(kind)
    if (card !== null && !cards.some((entry) => entry.kind === card.kind)) cards.push(card)
  }
  return cards
}

/** Guide lists are computed once per list response, not once per render. */
const guidesByKey = computed<Record<string, CardDef[]>>(() => {
  const result: Record<string, CardDef[]> = {}
  for (const view of integrations.value) result[view.key] = guideCards(view)
  return result
})

function guidesFor(key: string): CardDef[] {
  return guidesByKey.value[key] ?? []
}

function guideText(card: CardDef): string {
  if (card.guide === undefined) return `${card.title}：${card.hint}`
  return [card.guide.heading, ...card.guide.steps].join('\n')
}

async function copyGuide(card: CardDef): Promise<void> {
  const copied = await copyText(guideText(card))
  if (copied) {
    ElMessage.success('获取指引已复制')
  } else {
    ElMessage.error('复制失败，请手动选择文本复制')
  }
}

/** Probe is explicit: the list endpoint never calls out, so must this button. */
const probing = ref<Record<string, boolean>>({})

async function probe(view: ProjectIntegrationView): Promise<void> {
  if (probing.value[view.key] === true) return
  const projectId = props.project.id
  probing.value = { ...probing.value, [view.key]: true }
  try {
    const result = await api.probeProjectIntegration(projectId, view.key)
    // A response that lands after leaving or switching belongs to the old list.
    if (disposed || props.project.id !== projectId) return
    if (result.probe.state === 'not_checked') {
      // No probe URL is configured for this system (deployment env missing).
      ElMessage.warning('未配置探测地址，无法检测该端点')
    }
    integrations.value = integrations.value.map((entry) =>
      entry.key === view.key ? { ...entry, probe: result.probe } : entry,
    )
  } catch {
    if (disposed || props.project.id !== projectId) return
    ElMessage.error('检测失败，请稍后重试')
  } finally {
    if (!disposed && props.project.id === projectId) {
      const next = { ...probing.value }
      delete next[view.key]
      probing.value = next
    }
  }
}

const editVisible = ref(false)
const editTarget = ref<ProjectIntegrationView | null>(null)
const editEnabled = ref(false)
const editValues = reactive<Record<string, string>>({})
const editSaving = ref(false)
const editError = ref('')

const editTitle = computed(() =>
  editTarget.value === null ? '编辑配置' : `编辑配置 · ${editTarget.value.name}`,
)

function openEdit(view: ProjectIntegrationView): void {
  if (!props.project.canManageIntegrations) return
  editTarget.value = view
  editEnabled.value = view.enabled
  editError.value = ''
  for (const key of Object.keys(editValues)) delete editValues[key]
  for (const field of view.configFields) {
    editValues[field.key] = view.config[field.key] ?? ''
  }
  editVisible.value = true
}

function closeEdit(): void {
  if (editSaving.value) return
  editVisible.value = false
}

function onEditClosed(): void {
  // A dialog reopened before the leave transition finished must keep its target.
  if (editVisible.value) return
  editTarget.value = null
  editError.value = ''
  editSaving.value = false
}

function saveErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'config_incomplete':
        return '启用前请补齐所有必填配置'
      case 'invalid_config':
        return '配置格式不正确，请检查后重试'
      case 'invalid_request':
        return '请求参数不合法，请刷新后重试'
      case 'forbidden':
        return '只有项目负责人或管理员可以修改配置'
      default:
        break
    }
    if (error.status === 403) return '会话校验失败，请刷新页面后重试'
  }
  return '保存失败，请稍后重试'
}

async function saveEdit(): Promise<void> {
  const target = editTarget.value
  if (target === null || editSaving.value) return
  const config: Record<string, string> = {}
  for (const field of target.configFields) {
    config[field.key] = editValues[field.key] ?? ''
  }

  const projectId = props.project.id
  editSaving.value = true
  editError.value = ''
  try {
    const result = await api.putProjectIntegration(projectId, target.key, {
      enabled: editEnabled.value,
      config,
    })
    // The dialog was closed by a project switch or the tab was left; do not
    // merge the result, toast, or emit on a page that is no longer current.
    if (disposed || props.project.id !== projectId) return
    integrations.value = integrations.value.map((entry) =>
      entry.key === target.key ? withFresherProbe(result.integration, entry) : entry,
    )
    editVisible.value = false
    // Unlock the page before the silent reload; a slow refresh must not leave
    // the next dialog's save button stuck in its loading state.
    editSaving.value = false
    ElMessage.success('配置已保存')
    emit('changed')
    await load({ silent: true })
  } catch (error) {
    if (disposed || props.project.id !== projectId) return
    editError.value = saveErrorMessage(error)
  } finally {
    // A save from the previous project must not unlock the new project's dialog.
    if (!disposed && props.project.id === projectId) editSaving.value = false
  }
}

watch(
  () => props.project.id,
  () => {
    // Switching projects must not leave a dialog editing the previous one:
    // its draft would otherwise be saved against the new project id.
    editVisible.value = false
    editTarget.value = null
    editError.value = ''
    editSaving.value = false
    probing.value = {}
    void load()
  },
  { immediate: true },
)
</script>

<template>
  <section class="integrations-tab">
    <div v-if="loading" class="integrations-state" role="status" aria-live="polite">
      <ElSkeleton :rows="5" animated />
      <p class="integrations-state__hint">正在加载企业系统配置…</p>
    </div>

    <ElAlert
      v-else-if="loadFailed"
      class="integrations-error"
      title="企业系统集成加载失败"
      type="error"
      show-icon
      :closable="false"
    >
      <template #default>
        <ElButton size="small" @click="load()">重试</ElButton>
      </template>
    </ElAlert>

    <ElEmpty v-else-if="integrations.length === 0" description="暂无可用的企业系统" />

    <div v-else class="integration-list">
      <article
        v-for="view in integrations"
        :key="view.key"
        class="integration-card"
        :data-integration-card="view.key"
      >
        <header class="integration-card__head">
          <div class="integration-card__identity">
            <h2 class="integration-card__title">{{ view.name }}</h2>
            <p class="integration-card__description">{{ view.description }}</p>
          </div>
          <div class="integration-card__actions">
            <a
              v-if="view.deepLink !== null && view.deepLink !== ''"
              class="integration-card__deep-link"
              :href="view.deepLink"
              target="_blank"
              rel="noopener noreferrer"
            >打开系统</a>
            <template v-if="project.canManageIntegrations">
              <ElButton size="small" @click="openEdit(view)">编辑配置</ElButton>
              <ElButton
                size="small"
                :loading="probing[view.key] === true"
                @click="probe(view)"
              >检测连通性</ElButton>
            </template>
          </div>
        </header>

        <dl class="integration-card__layers">
          <div class="integration-layer">
            <dt>项目配置</dt>
            <dd>
              <ElTag size="small" :type="configStateTag(view)">{{ configStateLabel(view) }}</ElTag>
              <span v-if="view.missingConfig.length > 0" class="integration-layer__hint">
                待补：{{ missingFieldLabels(view).join('、') }}
              </span>
            </dd>
          </div>

          <div class="integration-layer">
            <dt>我的凭据</dt>
            <dd>
              <ElTag size="small" :type="credentialStateTag(view.credential.state)">
                {{ credentialStateLabel(view.credential.state) }}
              </ElTag>
              <ul v-if="view.credential.kinds.length > 0" class="credential-kinds">
                <li
                  v-for="kind in view.credential.kinds"
                  :key="kind.kind"
                  class="credential-kind"
                  :data-credential-kind="kind.kind"
                >
                  <span class="credential-kind__label">{{ kind.label }}</span>
                  <span
                    class="credential-kind__state"
                    :class="{ 'is-configured': kind.configured }"
                  >
                    {{ kind.configured ? '已配置' : '未配置' }}
                  </span>
                  <span v-if="kind.configured && kind.updatedAt !== null" class="credential-kind__time">
                    更新于 {{ formatDateTime(kind.updatedAt) }}
                  </span>
                </li>
              </ul>
            </dd>
          </div>

          <div v-if="view.teamCredential !== null" class="integration-layer" data-team-coverage>
            <dt>团队覆盖</dt>
            <dd>已配置 {{ view.teamCredential.configuredMembers }} / {{ view.teamCredential.activeMembers }} 名成员</dd>
          </div>

          <div class="integration-layer">
            <dt>端点探测</dt>
            <dd>
              <ElTag size="small" :type="probeStateTag(view.probe.state)">
                {{ probeStateLabel(view.probe.state) }}
              </ElTag>
              <span v-if="view.probe.checkedAt !== null" class="integration-layer__hint">
                检测于 {{ formatDateTime(view.probe.checkedAt) }}
              </span>
            </dd>
          </div>
        </dl>

        <footer class="integration-card__foot">
          <div v-if="view.relatedCapabilities.length > 0" class="integration-capabilities">
            <span class="integration-capabilities__label">关联能力</span>
            <ElTag
              v-for="capability in view.relatedCapabilities"
              :key="capability"
              size="small"
              type="info"
            >{{ capability }}</ElTag>
          </div>
          <div v-if="view.credential.kinds.length > 0" class="credential-links">
            <RouterLink to="/secrets" class="credential-links__secrets">
              去我的密钥配置
            </RouterLink>
            <ElButton
              v-for="card in guidesFor(view.key)"
              :key="card.kind"
              link
              type="primary"
              size="small"
              @click="copyGuide(card)"
            >复制「{{ card.title }}」指引</ElButton>
          </div>
        </footer>

        <div v-if="guidesFor(view.key).length > 0" class="credential-guides">
          <details
            v-for="card in guidesFor(view.key)"
            :key="card.kind"
            class="credential-guide"
            :data-credential-guide="card.kind"
          >
            <summary>如何获取「{{ card.title }}」</summary>
            <template v-if="card.guide !== undefined">
              <p class="credential-guide__heading">{{ card.guide.heading }}</p>
              <ol>
                <li v-for="step in card.guide.steps" :key="step">{{ step }}</li>
              </ol>
            </template>
            <p v-else class="credential-guide__hint">{{ card.hint }}</p>
          </details>
        </div>
      </article>
    </div>

    <ElDialog
      v-model="editVisible"
      :title="editTitle"
      width="520px"
      :close-on-click-modal="!editSaving"
      :close-on-press-escape="!editSaving"
      :show-close="!editSaving"
      @closed="onEditClosed"
    >
      <ElAlert
        v-if="editError !== ''"
        class="edit-error"
        :title="editError"
        type="error"
        show-icon
        :closable="false"
      />
      <ElForm
        v-if="editTarget !== null"
        label-width="120px"
        @submit.prevent="saveEdit"
      >
        <p v-if="editTarget.configFields.length === 0" class="field-help">
          该系统没有项目级配置项，只需设置启用开关。
        </p>
        <ElFormItem
          v-for="field in editTarget.configFields"
          :key="field.key"
          :label="field.label"
          :required="field.required"
        >
          <ElInput
            v-model="editValues[field.key]"
            :maxlength="field.maxLength"
            show-word-limit
            :placeholder="field.placeholder"
            :aria-label="field.label"
          />
          <p class="field-help">{{ field.help }}</p>
        </ElFormItem>
        <ElFormItem label="启用">
          <ElSwitch v-model="editEnabled" />
          <p class="field-help">启用后项目成员才能使用该系统。</p>
        </ElFormItem>
      </ElForm>
      <template #footer>
        <ElButton :disabled="editSaving" @click="closeEdit">取消</ElButton>
        <ElButton type="primary" :loading="editSaving" @click="saveEdit">保存</ElButton>
      </template>
    </ElDialog>
  </section>
</template>

<style scoped>
.integrations-tab {
  padding-top: 4px;
}

.integrations-state {
  padding: 12px 0;
}

.integrations-state__hint {
  margin: 8px 0 0;
  font-size: 13px;
  color: var(--ha-text-secondary);
}

.integrations-error {
  margin: 8px 0;
}

.integration-list {
  display: grid;
  gap: 12px;
}

.integration-card {
  padding: 16px;
  background: var(--ha-panel);
  border: 1px solid var(--ha-border);
  border-radius: var(--ha-radius);
}

.integration-card__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 12px;
}

.integration-card__identity {
  min-width: 0;
}

.integration-card__title {
  margin: 0 0 2px;
  font-size: 15px;
  font-weight: 600;
}

.integration-card__description {
  margin: 0;
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.integration-card__actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
}

.integration-card__deep-link {
  font-size: 13px;
  color: var(--ha-primary);
  text-decoration: none;
}

.integration-card__deep-link:hover {
  color: var(--ha-primary-hover);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.integration-card__layers {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 24px;
  margin: 0;
}

.integration-layer {
  min-width: 0;
}

.integration-layer dt {
  margin-bottom: 4px;
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.integration-layer dd {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-size: 13px;
}

.integration-layer__hint {
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.credential-kinds {
  flex-basis: 100%;
  margin: 2px 0 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 4px;
}

.credential-kind {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.credential-kind__state {
  color: var(--ha-text-secondary);
}

.credential-kind__state.is-configured {
  color: var(--el-color-success);
}

.credential-kind__time {
  color: var(--ha-text-secondary);
}

.integration-card__foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px dashed var(--ha-border);
}

.integration-capabilities {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.integration-capabilities__label {
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.credential-links {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.credential-links__secrets {
  font-size: 13px;
  color: var(--ha-primary);
  text-decoration: none;
}

.credential-links__secrets:hover {
  color: var(--ha-primary-hover);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.credential-guides {
  margin-top: 10px;
  display: grid;
  gap: 6px;
}

.credential-guide {
  padding: 8px 12px;
  background: var(--ha-bg);
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--ha-text-secondary);
}

.credential-guide summary {
  cursor: pointer;
  color: var(--ha-primary);
  font-size: 12px;
}

.credential-guide__heading {
  margin: 6px 0 2px;
  font-weight: 600;
  color: var(--ha-text);
}

.credential-guide ol {
  margin: 0;
  padding-left: 20px;
}

.credential-guide__hint {
  margin: 6px 0 0;
}

.edit-error {
  margin-bottom: 12px;
}

.field-help {
  flex-basis: 100%;
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--ha-text-secondary);
}

@media (max-width: 760px) {
  .integration-card__head {
    flex-direction: column;
    gap: 8px;
  }

  .integration-card__layers {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
