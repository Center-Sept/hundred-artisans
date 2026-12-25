<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { ElAlert, ElButton, ElSkeleton, ElTag } from 'element-plus'
import type { MeHome, StarterSample } from '@hundred-artisans/shared'
import { api, ApiError, SECRET_KINDS, type SecretKind, type SecretMeta } from '../api'
import { copyText } from '../clipboard'
import { workspacePath } from '../navigation'
import { currentUser } from '../session'
import { SECRET_CARDS } from './secret-cards'
import {
  categoryLabel,
  mcpServerLabel,
  secretTitle,
  skillLabel,
  workspaceStateText,
} from './home-catalog'

type SecretStatus = 'configured' | 'unconfigured' | 'unknown'

interface SampleNeed {
  kind: string
  title: string
  status: SecretStatus
}

interface SampleView extends StarterSample {
  needs: SampleNeed[]
}

interface CopyFeedback {
  id: string
  ok: boolean
  text: string
}

const UNAVAILABLE = '凭据功能暂不可用（服务端未配置主密钥）'

const me = ref<MeHome | null>(null)
const meLoading = ref(true)
const meError = ref<string | null>(null)
let meToken = 0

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

// Metadata only: the page never receives or renders a stored credential value.
const secretMetas = ref<Record<SecretKind, SecretMeta>>(emptyMeta())
const secretsLoaded = ref(false)
const secretsLoading = ref(true)
const secretsError = ref<string | null>(null)
let secretsToken = 0

const displayName = computed(() => currentUser.value?.displayName ?? '')

const workspaceHref = computed(() =>
  currentUser.value === null ? null : workspacePath(currentUser.value.username),
)

/** 空角色名（账号角色缺失/角色树损坏）回退占位，不让顶部留白或报错。 */
const roleName = computed(() => {
  const name = me.value?.role?.name
  return name !== undefined && name.trim() !== '' ? name : '未分配角色'
})

const workspaceStateLabel = computed(() => workspaceStateText(me.value?.workspace?.state ?? null))

const workspaceTagType = computed<'success' | 'warning' | 'danger' | 'info'>(() => {
  const state = me.value?.workspace?.state ?? null
  if (state === 'running') return 'success'
  if (state === 'starting') return 'warning'
  if (state === 'error') return 'danger'
  return 'info'
})

const configuredCount = computed(
  () => SECRET_KINDS.filter((kind) => secretMetas.value[kind]?.configured === true).length,
)

const skillTags = computed(() =>
  (me.value?.capabilities.skills ?? []).map((name) => ({ name, label: skillLabel(name) })),
)

const mcpTags = computed(() =>
  (me.value?.capabilities.mcpServers ?? []).map((name) => ({
    name,
    label: mcpServerLabel(name),
  })),
)

const capabilitiesEmpty = computed(() => {
  const capabilities = me.value?.capabilities
  if (capabilities === undefined) return false
  return (
    capabilities.skills.length === 0 &&
    capabilities.mcpServers.length === 0 &&
    !capabilities.shell &&
    !capabilities.webAccess
  )
})

const copyFeedback = ref<CopyFeedback | null>(null)

function secretStatus(kind: string): SecretStatus {
  if (!secretsLoaded.value) return 'unknown'
  if (!(SECRET_KINDS as readonly string[]).includes(kind)) return 'unknown'
  return secretMetas.value[kind as SecretKind]?.configured === true ? 'configured' : 'unconfigured'
}

function statusText(status: SecretStatus): string {
  if (status === 'configured') return '已配置'
  if (status === 'unconfigured') return '未配置'
  return '状态未知'
}

function statusTagType(status: SecretStatus): 'success' | 'warning' | 'info' {
  if (status === 'configured') return 'success'
  if (status === 'unconfigured') return 'warning'
  return 'info'
}

const sampleViews = computed<SampleView[]>(() =>
  (me.value?.samples ?? []).map((sample) => ({
    ...sample,
    needs: sample.needsSecrets.map((kind) => ({
      kind,
      title: secretTitle(kind),
      status: secretStatus(kind),
    })),
  })),
)

function copyFeedbackText(id: string): string {
  const feedback = copyFeedback.value
  return feedback !== null && feedback.id === id ? feedback.text : ''
}

function copyFeedbackClass(id: string): string {
  const feedback = copyFeedback.value
  if (feedback === null || feedback.id !== id) return ''
  return feedback.ok ? 'home__copy-feedback--ok' : 'home__copy-feedback--fail'
}

async function loadHome(): Promise<void> {
  const token = ++meToken
  meLoading.value = true
  meError.value = null
  try {
    const result = await api.meHome()
    if (token !== meToken) return
    me.value = result
  } catch {
    if (token !== meToken) return
    meError.value = '首页信息加载失败，请稍后重试'
  } finally {
    if (token === meToken) meLoading.value = false
  }
}

async function loadSecrets(): Promise<void> {
  const token = ++secretsToken
  secretsLoading.value = true
  secretsError.value = null
  try {
    const result = await api.listSecrets()
    if (token !== secretsToken) return
    const next = emptyMeta()
    for (const meta of result.secrets) {
      if ((SECRET_KINDS as readonly string[]).includes(meta.kind)) {
        next[meta.kind] = meta
      }
    }
    secretMetas.value = next
    secretsLoaded.value = true
  } catch (error) {
    if (token !== secretsToken) return
    secretsError.value =
      error instanceof ApiError && error.status === 503
        ? UNAVAILABLE
        : '加载凭据状态失败，请稍后重试'
  } finally {
    if (token === secretsToken) secretsLoading.value = false
  }
}

function refresh(): void {
  void loadHome()
  void loadSecrets()
}

function scrollToSamples(): void {
  const target = document.getElementById('home-samples')
  if (target !== null && typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
}

async function copyPrompt(sample: StarterSample): Promise<void> {
  // Clipboard writes stay inside the click handler chain; no window opened
  // after the await, so popup blockers cannot swallow anything.
  const ok = await copyText(sample.prompt)
  copyFeedback.value = ok
    ? { id: sample.id, ok: true, text: '已复制，打开工作区后粘贴即可' }
    : { id: sample.id, ok: false, text: '复制失败，请手动复制提示词' }
}

onMounted(() => {
  void loadHome()
  void loadSecrets()
})

// Bumping the tokens invalidates any response that arrives after unmount.
onBeforeUnmount(() => {
  meToken += 1
  secretsToken += 1
})
</script>

<template>
  <main class="home-page">
    <header class="home__hero">
      <div class="home__hero-copy">
        <p class="home__eyebrow">百工 用户首页</p>
        <h1 class="home__title">欢迎{{ displayName === '' ? '' : `，${displayName}` }}</h1>
        <div class="home__hero-meta">
          <ElTag v-if="me !== null" type="primary" effect="plain" data-home-role>
            {{ roleName }}
          </ElTag>
          <span
            class="home__workspace-state"
            :data-workspace-state="me?.workspace?.state ?? 'none'"
          >
            <ElTag :type="workspaceTagType">{{ workspaceStateLabel }}</ElTag>
          </span>
        </div>
        <p class="home__hero-hint">首次打开约 10–30 秒；进入后可直接对话，也可先完成下面的准备。</p>
        <div class="home__hero-actions">
          <a
            v-if="workspaceHref !== null"
            class="home__cta"
            :href="workspaceHref"
            target="_blank"
            rel="noopener noreferrer"
          >进入我的工作区</a>
          <ElButton size="small" plain @click="refresh">刷新</ElButton>
        </div>
      </div>
    </header>

    <ElAlert
      v-if="meError !== null"
      class="home__alert"
      :title="meError"
      type="warning"
      :closable="false"
      show-icon
    >
      <ElButton
        size="small"
        type="primary"
        data-home-retry="me"
        :loading="meLoading"
        @click="loadHome"
      >重试</ElButton>
    </ElAlert>

    <div class="home__grid">
      <section
        class="home__section home__section--prepare"
        aria-labelledby="home-prepare-title"
      >
        <h2 id="home-prepare-title" class="home__section-title">开始前准备</h2>
        <ol class="home__checklist">
          <li class="home__check-item">
            <span class="home__check-index">1</span>
            <div class="home__check-body">
              <RouterLink to="/secrets" class="home__check-link">配置个人凭据</RouterLink>
              <span class="home__check-detail">
                已配置 {{ secretsLoaded ? configuredCount : '—' }}/{{ SECRET_KINDS.length }}
              </span>
            </div>
          </li>
          <li class="home__check-item">
            <span class="home__check-index">2</span>
            <div class="home__check-body">
              <RouterLink to="/my-context" class="home__check-link">查看我的上下文</RouterLink>
              <span class="home__check-detail">助手已知的上下文会在这里维护</span>
            </div>
          </li>
          <li class="home__check-item">
            <span class="home__check-index">3</span>
            <div class="home__check-body">
              <a href="#home-samples" class="home__check-link" @click.prevent="scrollToSamples">
                选一个样例任务
              </a>
              <span class="home__check-detail">从下方挑一个，复制提示词到工作区即可开始</span>
            </div>
          </li>
        </ol>
      </section>

      <section
        class="home__section home__section--credentials"
        data-home-credentials
        aria-labelledby="home-credentials-title"
      >
        <header class="home__section-head">
          <h2 id="home-credentials-title" class="home__section-title">我的凭据</h2>
          <span class="home__section-note">只显示是否已配置，不会展示凭据内容</span>
        </header>

        <ElAlert
          v-if="secretsError !== null"
          class="home__alert"
          :title="secretsError"
          type="warning"
          :closable="false"
          show-icon
        >
          <div class="home__alert-actions">
            <ElButton
              size="small"
              type="primary"
              data-home-retry="secrets"
              :loading="secretsLoading"
              @click="loadSecrets"
            >重试</ElButton>
            <RouterLink to="/secrets" class="home__alert-link">去我的密钥查看</RouterLink>
          </div>
        </ElAlert>

        <div v-if="secretsLoading && !secretsLoaded" class="home__loading">
          <ElSkeleton :rows="3" animated />
        </div>
        <ul v-else class="home__credentials">
          <li
            v-for="card in SECRET_CARDS"
            :key="card.kind"
            class="home__credential"
            :data-credential="card.kind"
          >
            <div class="home__credential-main">
              <span class="home__credential-title">{{ card.title }}</span>
              <span class="home__credential-hint">{{ card.hint }}</span>
            </div>
            <ElTag
              size="small"
              :type="statusTagType(secretStatus(card.kind))"
            >{{ statusText(secretStatus(card.kind)) }}</ElTag>
          </li>
        </ul>
      </section>

      <section
        id="home-samples"
        class="home__section home__section--can-do"
        data-home-can-do
        aria-labelledby="home-can-do-title"
      >
        <h2 id="home-can-do-title" class="home__section-title">我能做什么</h2>

        <div v-if="meLoading && me === null" class="home__loading">
          <ElSkeleton :rows="5" animated />
        </div>

        <template v-else-if="me !== null">
          <div class="home__capabilities">
            <div class="home__cap-group" data-capability="skills">
              <span class="home__cap-label">Skills</span>
              <div class="home__cap-tags">
                <ElTag v-for="skill in skillTags" :key="skill.name" size="small">
                  {{ skill.label }}
                </ElTag>
                <span v-if="skillTags.length === 0" class="home__muted">未配置 skill</span>
              </div>
            </div>
            <div class="home__cap-group" data-capability="mcpServers">
              <span class="home__cap-label">MCP 服务</span>
              <div class="home__cap-tags">
                <ElTag v-for="server in mcpTags" :key="server.name" size="small">
                  {{ server.label }}
                </ElTag>
                <span v-if="mcpTags.length === 0" class="home__muted">未配置 MCP 服务</span>
              </div>
            </div>
            <div class="home__cap-group" data-capability="environment">
              <span class="home__cap-label">运行环境</span>
              <div class="home__cap-tags">
                <ElTag size="small" :type="me.capabilities.shell ? 'success' : 'info'">
                  {{ me.capabilities.shell ? 'Shell 命令' : '无 Shell 权限' }}
                </ElTag>
                <ElTag size="small" :type="me.capabilities.webAccess ? 'success' : 'info'">
                  {{ me.capabilities.webAccess ? '联网访问' : '无联网访问' }}
                </ElTag>
              </div>
            </div>
            <p v-if="capabilitiesEmpty" class="home__muted">
              当前角色还没有配置可用能力，请联系管理员调整角色能力。
            </p>
          </div>

          <h3 class="home__subtitle">样例任务</h3>
          <p v-if="sampleViews.length === 0" class="home__muted">当前角色没有匹配到样例任务。</p>
          <div v-else class="home__samples">
            <article
              v-for="sample in sampleViews"
              :key="sample.id"
              class="home__sample"
              :data-sample="sample.id"
            >
              <header class="home__sample-head">
                <ElTag size="small" effect="plain">{{ categoryLabel(sample.category) }}</ElTag>
                <h4 class="home__sample-title">{{ sample.title }}</h4>
              </header>
              <p class="home__sample-prompt">{{ sample.prompt }}</p>
              <div v-if="sample.needs.length > 0" class="home__sample-needs">
                <span class="home__sample-needs-label">需要凭据：</span>
                <span
                  v-for="need in sample.needs"
                  :key="need.kind"
                  class="home__sample-need"
                >
                  <span>{{ need.title }}</span>
                  <ElTag size="small" :type="statusTagType(need.status)">
                    {{ statusText(need.status) }}
                  </ElTag>
                  <RouterLink
                    v-if="need.status === 'unconfigured'"
                    to="/secrets"
                    class="home__sample-need-link"
                  >去配置</RouterLink>
                </span>
              </div>
              <div class="home__sample-actions">
                <ElButton size="small" type="primary" plain @click="copyPrompt(sample)">
                  复制提示词
                </ElButton>
                <span
                  v-if="copyFeedbackText(sample.id) !== ''"
                  class="home__copy-feedback"
                  :class="copyFeedbackClass(sample.id)"
                  role="status"
                >{{ copyFeedbackText(sample.id) }}</span>
              </div>
            </article>
          </div>
        </template>

        <p v-else-if="meError !== null" class="home__muted">
          能力与样例暂不可用，请点击上方重试。
        </p>
      </section>

      <section class="home__section home__section--entries" aria-labelledby="home-entries-title">
        <h2 id="home-entries-title" class="home__section-title">常用入口</h2>
        <nav class="home__entries" aria-label="常用入口" data-home-entries>
          <RouterLink to="/secrets" class="home__entry">我的密钥</RouterLink>
          <RouterLink to="/my-context" class="home__entry">我的上下文</RouterLink>
          <RouterLink to="/projects" class="home__entry">项目</RouterLink>
          <RouterLink to="/org" class="home__entry">组织</RouterLink>
          <RouterLink to="/kb" class="home__entry">知识库</RouterLink>
          <RouterLink to="/security" class="home__entry">安全</RouterLink>
        </nav>
      </section>
    </div>
  </main>
</template>

<style scoped>
.home-page {
  max-width: 1040px;
  margin: 0 auto;
  padding: 24px;
}

.home__hero {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 16px;
  padding: 20px;
  border: 1px solid var(--ha-border);
  border-radius: var(--ha-radius);
  background: var(--ha-panel);
}

.home__eyebrow {
  margin: 0 0 4px;
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.home__title {
  margin: 0 0 10px;
  font-size: 22px;
  font-weight: 650;
}

.home__hero-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.home__workspace-state {
  display: inline-flex;
}

.home__hero-hint {
  margin: 0 0 14px;
  font-size: 13px;
  color: var(--ha-text-secondary);
}

.home__hero-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.home__cta {
  display: inline-flex;
  align-items: center;
  padding: 9px 18px;
  border-radius: 8px;
  background: var(--ha-primary);
  color: #fff;
  font-size: 14px;
  font-weight: 600;
  text-decoration: none;
}

.home__cta:hover {
  background: var(--ha-primary-hover);
}

.home__alert {
  margin-bottom: 12px;
}

.home__alert-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-top: 8px;
}

.home__alert-link {
  font-size: 13px;
  color: var(--ha-primary);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.home__grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
}

.home__section {
  padding: 16px 18px;
  border: 1px solid var(--ha-border);
  border-radius: var(--ha-radius);
  background: var(--ha-panel);
}

.home__section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}

.home__section-title {
  margin: 0 0 10px;
  font-size: 15px;
  font-weight: 600;
}

.home__section-head .home__section-title {
  margin-bottom: 0;
}

.home__section-note {
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.home__subtitle {
  margin: 16px 0 8px;
  font-size: 13px;
  font-weight: 600;
}

.home__loading {
  padding: 8px 0;
}

.home__muted {
  margin: 0;
  font-size: 13px;
  color: var(--ha-text-secondary);
}

.home__checklist {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.home__check-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.home__check-index {
  flex: none;
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  background: #eef1ff;
  color: var(--ha-primary);
  font-size: 12px;
  font-weight: 600;
}

.home__check-body {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
}

.home__check-link {
  font-size: 13px;
  font-weight: 600;
  color: var(--ha-primary);
  text-decoration: none;
}

.home__check-link:hover {
  text-decoration: underline;
}

.home__check-detail {
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.home__credentials {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.home__credential {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--ha-border);
  border-radius: 8px;
}

.home__credential-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.home__credential-title {
  font-size: 13px;
  font-weight: 600;
}

.home__credential-hint {
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.home__capabilities {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-bottom: 12px;
}

.home__cap-group {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
}

.home__cap-label {
  flex: none;
  min-width: 64px;
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.home__cap-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.home__samples {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 12px;
}

.home__sample {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--ha-border);
  border-radius: 8px;
}

.home__sample-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.home__sample-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.home__sample-prompt {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--ha-bg);
  font-size: 12px;
  line-height: 1.65;
  color: var(--ha-text);
  white-space: pre-wrap;
  word-break: break-word;
}

.home__sample-needs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.home__sample-need {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.home__sample-need-link {
  color: var(--ha-primary);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.home__sample-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: auto;
}

.home__copy-feedback {
  font-size: 12px;
}

.home__copy-feedback--ok {
  color: #2f9e44;
}

.home__copy-feedback--fail {
  color: #d9480f;
}

.home__entries {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.home__entry {
  display: block;
  padding: 10px 12px;
  border: 1px solid var(--ha-border);
  border-radius: 8px;
  color: var(--ha-text);
  font-size: 13px;
  text-decoration: none;
}

.home__entry:hover {
  color: var(--ha-primary);
  border-color: var(--ha-primary);
}

@media (max-width: 760px) {
  .home-page {
    padding: 16px;
  }

  .home__hero {
    flex-direction: column;
    gap: 12px;
    padding: 16px;
  }

  .home__credentials,
  .home__samples,
  .home__entries {
    grid-template-columns: 1fr;
  }
}
</style>
