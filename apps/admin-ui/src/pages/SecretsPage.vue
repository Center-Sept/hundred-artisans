<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { ElAlert, ElMessageBox, ElTabPane, ElTabs } from 'element-plus'
import { api, ApiError, SECRET_KINDS, type SecretKind, type SecretMeta } from '../api'
import { workspacePath } from '../navigation'
import { currentUser } from '../session'
import SecretCard from './SecretCard.vue'
import { cardFor, GITLAB_KINDS, SECRET_CARDS, type CardDef } from './secret-cards'

interface Notice {
  type: 'success' | 'warning' | 'error'
  text: string
}

const gitlabTab = ref<SecretKind>('gitlab-pat')
/**
 * One page-wide write at a time: saving and clearing share this lock, so a
 * second card cannot start a competing request while another is in flight.
 */
const busy = ref<{ kind: SecretKind; action: 'save' | 'clear' } | null>(null)
const saving = computed<SecretKind | null>(() => {
  const current = busy.value
  return current !== null && current.action === 'save' ? current.kind : null
})
const clearing = computed<SecretKind | null>(() => {
  const current = busy.value
  return current !== null && current.action === 'clear' ? current.kind : null
})
const busyHint = computed(() => {
  const current = busy.value
  if (current === null) return ''
  const action = current.action === 'save' ? '保存' : '清除'
  return `正在${action}「${cardFor(current.kind).title}」，完成后再操作`
})
const notice = ref<Notice | null>(null)
/** True after a failed metadata load so the notice offers a retry action. */
const loadFailed = ref(false)
/** True once metadata has loaded successfully at least once. */
const metaLoaded = ref(false)
const reloading = ref(false)

const values = reactive<Record<SecretKind, string>>({
  'gitlab-pat': '',
  'gitlab-ssh-key': '',
  'oag-pat': '',
  'mail-authcode': '',
  'tencent-meeting-token': '',
  'deploy-env': '',
})

/** Bumped after the server accepts a write so the card rebuilds its input cleanly. */
const inputResets = reactive<Record<SecretKind, number>>({
  'gitlab-pat': 0,
  'gitlab-ssh-key': 0,
  'oag-pat': 0,
  'mail-authcode': 0,
  'tencent-meeting-token': 0,
  'deploy-env': 0,
})

/** Non-blank text is unsaved content; whitespace-only input does not count. */
const hasUnsavedContent = computed(() =>
  Object.values(values).some((value) => value.trim() !== ''),
)

/**
 * Browsers show their own generic prompt for `beforeunload`; the handler must
 * never put the credential itself into a message. The listener exists only
 * while something is unsaved, so a clean page closes without a prompt.
 */
function onBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault()
  event.returnValue = ''
}

function syncBeforeUnload(dirty: boolean): void {
  if (dirty) {
    window.addEventListener('beforeunload', onBeforeUnload)
  } else {
    window.removeEventListener('beforeunload', onBeforeUnload)
  }
}

watch(hasUnsavedContent, syncBeforeUnload, { immediate: true })

onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', onBeforeUnload)
})

/**
 * One confirmation at a time: a second navigation while the dialog is open
 * (for example the 401 handler firing mid-dialog) is blocked instead of
 * stacking another modal.
 */
let leavePromptPending = false

onBeforeRouteLeave(async () => {
  // Logout and the global 401 handler clear the session before navigating.
  // Never hold the user on a page whose session is already gone.
  if (!hasUnsavedContent.value || currentUser.value === null) return true
  if (leavePromptPending) return false
  leavePromptPending = true
  try {
    await ElMessageBox.confirm(
      '有未保存的凭据内容，离开将丢失。是否继续离开？',
      '未保存的凭据',
      { confirmButtonText: '离开', cancelButtonText: '留下', type: 'warning' },
    )
    return true
  } catch {
    // Cancelled by the user; stay on the page and keep the draft.
    return false
  } finally {
    leavePromptPending = false
  }
})

function emptyMeta(): Record<SecretKind, SecretMeta> {
  return {
    'gitlab-pat': { kind: 'gitlab-pat', configured: false, updatedAt: null },
    'gitlab-ssh-key': { kind: 'gitlab-ssh-key', configured: false, updatedAt: null },
    'oag-pat': { kind: 'oag-pat', configured: false, updatedAt: null },
    'mail-authcode': { kind: 'mail-authcode', configured: false, updatedAt: null },
    'tencent-meeting-token': {
      kind: 'tencent-meeting-token',
      configured: false,
      updatedAt: null,
    },
    'deploy-env': { kind: 'deploy-env', configured: false, updatedAt: null },
  }
}

const metas = ref<Record<SecretKind, SecretMeta>>(emptyMeta())

/**
 * `loading` until the first successful metadata load, then `ready`. A failed
 * first load is `failed`; later refresh failures keep the last known statuses
 * instead of falling back to "未配置".
 */
const metaState = computed<'loading' | 'ready' | 'failed'>(() => {
  if (metaLoaded.value) return 'ready'
  return loadFailed.value ? 'failed' : 'loading'
})
const statusKnown = computed(() => metaState.value === 'ready')

/** The GitLab pair lives inside tabs; the rest follow in DOM order. */
const gitlabPat = cardFor('gitlab-pat')
const gitlabSsh = cardFor('gitlab-ssh-key')
const otherCards = SECRET_CARDS.filter((card) => !GITLAB_KINDS.includes(card.kind))

const workspaceHref = computed(() =>
  currentUser.value === null ? null : workspacePath(currentUser.value.username),
)

const UNAVAILABLE = '凭据功能暂不可用（服务端未配置主密钥）'

function isConfigured(kind: SecretKind): boolean {
  return metas.value[kind].configured
}

/** A card holds an unsaved draft while its input has non-blank text. */
function dirtyOf(kind: SecretKind): boolean {
  return values[kind].trim() !== ''
}

/** `YYYY-MM-DD HH:mm` in the viewer's locale; invalid timestamps pass through. */
function formatUpdatedAt(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function statusText(kind: SecretKind): string {
  if (metaState.value === 'loading') return '正在读取凭据状态…'
  if (metaState.value === 'failed') return '状态未知，请点击上方重试'
  const meta = metas.value[kind]
  if (!meta.configured) return '未配置'
  return meta.updatedAt === null ? '已配置' : `已配置 · ${formatUpdatedAt(meta.updatedAt)}`
}

/**
 * Only the newest metadata request may apply its result. A slow response
 * started before a write must not overwrite the state that write just
 * produced (for example flipping 已配置 back to 未配置).
 */
let loadToken = 0

async function load(): Promise<void> {
  const token = ++loadToken
  reloading.value = true
  try {
    const result = await api.listSecrets()
    if (token !== loadToken) return
    const next = emptyMeta()
    for (const meta of result.secrets) {
      if ((SECRET_KINDS as readonly string[]).includes(meta.kind)) {
        next[meta.kind] = meta
      }
    }
    metas.value = next
    metaLoaded.value = true
    // A successful retry clears the failure notice it was offering to fix.
    if (loadFailed.value) notice.value = null
    loadFailed.value = false
  } catch (error) {
    if (token !== loadToken) return
    loadFailed.value = true
    notice.value = { type: 'error', text: loadFailureMessage(error) }
  } finally {
    // A superseded request must not hide the spinner of the newer one.
    if (token === loadToken) reloading.value = false
  }
}

function loadFailureMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 503) return UNAVAILABLE
  return '加载凭据状态失败，请稍后重试'
}

function saveFailureMessage(kind: SecretKind, error: unknown): string {
  if (!(error instanceof ApiError)) return '保存失败，请稍后重试'
  switch (error.status) {
    case 400:
      return kind === 'gitlab-ssh-key'
        ? '凭据格式不正确：SSH 私钥需以 -----BEGIN 开头'
        : '凭据格式不正确，请检查后重试'
    case 403:
      return '会话校验失败，请刷新页面后重试'
    case 413: {
      const limit = SECRET_CARDS.find((card) => card.kind === kind)?.limitLabel ?? '4 KiB'
      return `内容过大，上限 ${limit}，请精简后重试`
    }
    case 502:
      // The gateway stored the value and failed to hot-apply it; it will be
      // applied the next time the workspace starts.
      return '已保存，下次进入工作区生效'
    case 503:
      return UNAVAILABLE
    default:
      return '保存失败，请稍后重试'
  }
}

function clearFailureMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 503) return UNAVAILABLE
  if (error instanceof ApiError && error.status === 502) return '清除未生效，请稍后重试'
  return '清除失败，请稍后重试'
}

async function save(card: CardDef): Promise<void> {
  if (busy.value !== null) return
  const value = values[card.kind]
  if (value.trim() === '') {
    notice.value = { type: 'warning', text: '请输入凭据内容后再保存' }
    return
  }

  notice.value = null
  busy.value = { kind: card.kind, action: 'save' }
  try {
    await api.setSecret(card.kind, value)
    // Write-only: drop the value from UI state as soon as the server has it,
    // but keep whatever the user typed while the request was in flight.
    discardSubmittedValue(card.kind, value)
    notice.value = { type: 'success', text: '已应用，新开命令即可使用' }
    await load()
  } catch (error) {
    notice.value = { type: 'error', text: saveFailureMessage(card.kind, error) }
    // 502 means the value is stored but not applied: the status is still true.
    if (error instanceof ApiError && error.status === 502) {
      discardSubmittedValue(card.kind, value)
      await load()
    }
  } finally {
    busy.value = null
  }
}

/**
 * Clears the edit box after a successful write unless the user kept typing
 * while the request was in flight. Rebuilding the input also resets the
 * reveal toggle, so the next value is masked again.
 */
function discardSubmittedValue(kind: SecretKind, submitted: string): void {
  if (values[kind] !== submitted) return
  values[kind] = ''
  inputResets[kind] += 1
}

async function clear(card: CardDef): Promise<void> {
  if (busy.value !== null) return
  // Hold the page-wide lock across the confirmation too: a second clear from
  // another card must not open a competing dialog or request.
  busy.value = { kind: card.kind, action: 'clear' }
  try {
    try {
      await ElMessageBox.confirm(
        `确定清除「${card.title}」？清除后相关工作区将立即生效。`,
        '清除凭据',
        {
          confirmButtonText: '清除',
          cancelButtonText: '取消',
          type: 'warning',
          autofocus: false,
          confirmButtonType: 'danger',
        },
      )
    } catch {
      // Cancelled by the user; nothing to do.
      return
    }

    const draft = values[card.kind]
    notice.value = null
    await api.deleteSecret(card.kind)
    // Only drop the field as it was before the request; text typed while the
    // request was in flight is still unsaved work.
    discardSubmittedValue(card.kind, draft)
    notice.value = { type: 'success', text: '已清除' }
    await load()
  } catch (error) {
    notice.value = { type: 'error', text: clearFailureMessage(error) }
  } finally {
    busy.value = null
  }
}

onMounted(() => {
  void load()
})
</script>

<template>
  <main class="secrets-page">
    <header class="page-header">
      <div>
        <h1>我的密钥</h1>
        <p class="page-sub">仅本人可见；保存后值不会回显，也不会写入日志。</p>
      </div>
      <a
        v-if="workspaceHref !== null"
        :href="workspaceHref"
        class="page-action"
        target="_blank"
        rel="noopener noreferrer"
      >
        进入我的工作区
      </a>
    </header>

    <el-alert
      v-if="notice !== null"
      class="page-notice"
      :title="notice.text"
      :type="notice.type"
      :closable="false"
      show-icon
    >
      <el-button
        v-if="loadFailed"
        class="notice-retry"
        size="small"
        :loading="reloading"
        :disabled="busy !== null || reloading"
        @click="load"
      >
        重试
      </el-button>
    </el-alert>

    <p v-if="busy !== null" class="page-busy" role="status" aria-live="polite">
      {{ busyHint }}
    </p>

    <section class="gitlab-group" aria-label="GitLab 凭据">
      <el-tabs v-model="gitlabTab">
        <el-tab-pane label="PAT" name="gitlab-pat">
          <SecretCard
            :card="gitlabPat"
            :status="statusText('gitlab-pat')"
            :configured="isConfigured('gitlab-pat')"
            :status-known="statusKnown"
            :dirty="dirtyOf('gitlab-pat')"
            :value="values['gitlab-pat']"
            :saving="saving === 'gitlab-pat'"
            :clearing="clearing === 'gitlab-pat'"
            :busy="busy !== null"
            :reset-token="inputResets['gitlab-pat']"
            @update:value="values['gitlab-pat'] = $event"
            @save="save(gitlabPat)"
            @clear="clear(gitlabPat)"
          />
        </el-tab-pane>
        <el-tab-pane label="SSH 私钥" name="gitlab-ssh-key">
          <SecretCard
            :card="gitlabSsh"
            :status="statusText('gitlab-ssh-key')"
            :configured="isConfigured('gitlab-ssh-key')"
            :status-known="statusKnown"
            :dirty="dirtyOf('gitlab-ssh-key')"
            :value="values['gitlab-ssh-key']"
            :saving="saving === 'gitlab-ssh-key'"
            :clearing="clearing === 'gitlab-ssh-key'"
            :busy="busy !== null"
            :reset-token="inputResets['gitlab-ssh-key']"
            @update:value="values['gitlab-ssh-key'] = $event"
            @save="save(gitlabSsh)"
            @clear="clear(gitlabSsh)"
          />
        </el-tab-pane>
      </el-tabs>
    </section>

    <div class="secret-grid">
      <SecretCard
        v-for="card in otherCards"
        :key="card.kind"
        :card="card"
        :status="statusText(card.kind)"
        :configured="isConfigured(card.kind)"
        :status-known="statusKnown"
        :dirty="dirtyOf(card.kind)"
        :value="values[card.kind]"
        :saving="saving === card.kind"
        :clearing="clearing === card.kind"
        :busy="busy !== null"
        :reset-token="inputResets[card.kind]"
        @update:value="values[card.kind] = $event"
        @save="save(card)"
        @clear="clear(card)"
      />
    </div>

    <section class="secret-docs" data-secret-docs aria-label="腾讯文档说明">
      <header class="secret-docs__head">
        <h2 class="secret-docs__title">腾讯文档</h2>
        <span class="secret-docs__badge">无需填写密钥</span>
      </header>
      <p class="secret-docs__text">
        腾讯文档 skill 使用 OAuth 授权，不需要在这里保存 Token：在工作区第一次提出文档需求时，按
        agent 返回的链接或二维码完成授权即可，后续调用会自动复用。
      </p>
      <p class="secret-docs__text">
        如需手工兜底，可在
        <a
          href="https://docs.qq.com/scenario/open-claw.html?nlc=1"
          target="_blank"
          rel="noopener noreferrer"
        >腾讯文档授权页</a>
        获取 Token，但不建议把 Token 直接粘贴在对话里。
      </p>
    </section>
  </main>
</template>

<style scoped>
.secrets-page {
  max-width: 900px;
  margin: 0 auto;
  padding: 24px;
}

.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}

.page-header h1 {
  margin: 0 0 4px;
  font-size: 20px;
}

.page-sub {
  margin: 0;
  font-size: 13px;
  color: var(--ha-text-secondary);
}

.page-action {
  flex: none;
  padding: 8px 14px;
  border: 1px solid var(--ha-border);
  border-radius: 8px;
  background: var(--ha-panel);
  color: var(--ha-text);
  text-decoration: none;
  font-size: 13px;
}

.page-action:hover {
  color: var(--ha-primary);
  border-color: var(--ha-primary);
}

.page-notice {
  margin-bottom: 16px;
}

.notice-retry {
  margin-top: 8px;
}

.page-busy {
  margin: 0 0 12px;
  padding: 8px 12px;
  border: 1px solid var(--ha-border);
  border-radius: 8px;
  background: var(--ha-panel);
  font-size: 13px;
  color: var(--ha-text-secondary);
}

.gitlab-group {
  margin-bottom: 12px;
}

.gitlab-group :deep(.el-tabs__header) {
  margin: 0 0 8px;
}

.secret-grid {
  display: grid;
  gap: 12px;
}

.secret-docs {
  margin-top: 12px;
  padding: 16px;
  background: var(--ha-panel);
  border: 1px dashed var(--ha-border);
  border-radius: var(--ha-radius);
}

.secret-docs__head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
}

.secret-docs__title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.secret-docs__badge {
  padding: 1px 8px;
  border: 1px solid var(--ha-border);
  border-radius: 10px;
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.secret-docs__text {
  margin: 0 0 6px;
  font-size: 13px;
  line-height: 1.7;
  color: var(--ha-text-secondary);
}

.secret-docs__text:last-child {
  margin-bottom: 0;
}

.secret-docs__text a {
  color: var(--ha-primary);
  text-decoration: underline;
  text-underline-offset: 2px;
}
</style>
