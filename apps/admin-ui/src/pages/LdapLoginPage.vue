<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { ElAlert, ElButton, ElForm, ElFormItem, ElInput } from 'element-plus'
import type { InputInstance } from 'element-plus'
import type { SsoProviderEntry, UserSummary } from '@hundred-artisans/shared'
import { api, ApiError } from '../api'
import { goToWorkspace, loginLanding, safeRedirectPath, workspacePath } from '../navigation'
import { setCurrentUser } from '../session'

/**
 * 公开的企业目录（LDAP/AD）登录页。
 *
 * 两步：目录用户名 + 密码；若该本地账号启用了 TOTP，再输入验证器验证码或
 * 恢复码。所有失败都显示固定中文文案——目录细节、DN、错误诊断不会到达浏览器。
 */
const route = useRoute()
const router = useRouter()

const slug = computed(() => {
  const raw = route.params.slug
  return Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '')
})

const form = reactive({ username: '', password: '' })
const usernameInput = ref<InputInstance | null>(null)
const passwordInput = ref<InputInstance | null>(null)
const submitting = ref(false)
const errorMessage = ref('')
const redirecting = ref(false)

// Second step: the directory password was accepted but no session exists yet.
const phase = ref<'password' | 'mfa'>('password')
const challengeToken = ref('')
const mfaCode = ref('')
const recoveryMode = ref(false)
const recoveryCode = ref('')
const codeInput = ref<InputInstance | null>(null)

// Provider metadata: the list endpoint is public and only exposes slug/name/type.
const providers = ref<SsoProviderEntry[]>([])
const providersLoaded = ref(false)
const providersFailed = ref(false)
const provider = computed(() =>
  providers.value.find((item) => item.slug === slug.value && item.type === 'ldap'),
)
const providerName = computed(() => provider.value?.name ?? slug.value)
// Loaded successfully but this slug is unknown/disabled: the entry is dead.
// A failed probe says nothing about the slug and must not hide the form.
const providerMissing = computed(
  () => providersLoaded.value && !providersFailed.value && provider.value === undefined,
)

onMounted(async () => {
  usernameInput.value?.focus()
  try {
    const result = await api.listSsoProviders()
    providers.value = result.providers
  } catch {
    // 入口元数据不可用不阻断登录：目录接口可能仍然正常，只提示状态未知。
    providersFailed.value = true
  } finally {
    providersLoaded.value = true
  }
})

const loginHref = computed(() => {
  const redirect = safeRedirectPath(route.query.redirect)
  return redirect === null ? '/login' : `/login?redirect=${encodeURIComponent(redirect)}`
})

/** Password bullets hide Caps Lock; surface it before the first failed attempt. */
const capsLock = ref(false)
function trackCapsLock(event: Event | KeyboardEvent): void {
  capsLock.value = (event as KeyboardEvent).getModifierState?.('CapsLock') === true
}

/** 固定错误文案：网关只回稳定错误码，不回显目录诊断。 */
function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'invalid_credentials') return '用户名或密码错误'
    if (error.code === 'invalid_code') return '验证码不正确，请重试'
    if (error.code === 'sso_account_not_linked') {
      return '该目录账号尚未关联本站账号，请联系管理员开通'
    }
    if (error.code === 'sso_account_disabled') return '账号已被停用，请联系管理员'
    if (error.code === 'not_found') return '该目录登录入口不存在或已停用'
    if (error.code === 'ldap_unavailable') {
      return '目录服务暂不可用，请稍后重试或改用账号密码登录'
    }
    if (error.code === 'mfa_unavailable') return '两步验证暂不可用，请联系管理员'
    if (error.code === 'invalid_request') return '请求无效，请刷新页面后重试'
    if (error.status === 429) return '尝试次数过多，请稍后再试'
    if (error.status === 403) return '账号无法登录，请联系管理员'
    if (error.status === 401) return '登录失败，请检查用户名和密码'
  }
  return '登录失败，请稍后重试'
}

/** Shared landing rules; the local login page uses the same helper. */
async function finishLogin(user: UserSummary): Promise<void> {
  setCurrentUser(user)
  const landing = loginLanding(user, route.query.redirect)
  if (landing.kind === 'route') {
    await router.push(landing.path)
    return
  }
  redirecting.value = true
  if (landing.path === workspacePath(user.username)) {
    goToWorkspace(user.username)
    return
  }
  window.location.assign(landing.path)
}

async function submitPassword(): Promise<void> {
  if (submitting.value) return
  errorMessage.value = ''
  const username = form.username.trim()
  if (username === '') {
    errorMessage.value = '请输入目录用户名'
    usernameInput.value?.focus()
    return
  }
  if (form.password === '') {
    errorMessage.value = '请输入密码'
    passwordInput.value?.focus()
    return
  }
  submitting.value = true
  try {
    const result = await api.ldapLogin({
      slug: slug.value,
      username,
      password: form.password,
    })
    if ('mfaRequired' in result) {
      challengeToken.value = result.challengeToken
      phase.value = 'mfa'
      mfaCode.value = ''
      recoveryCode.value = ''
      recoveryMode.value = false
      await nextTick()
      codeInput.value?.focus()
      return
    }
    await finishLogin(result.user)
  } catch (error) {
    // 密码值从不回显，也不进入日志。
    errorMessage.value = errorText(error)
  } finally {
    if (!redirecting.value) submitting.value = false
  }
}

async function submitMfa(): Promise<void> {
  if (submitting.value) return
  errorMessage.value = ''
  const code = mfaCode.value.replace(/\s+/g, '')
  const recovery = recoveryCode.value.trim()
  if (!recoveryMode.value && !/^\d{6}$/.test(code)) {
    errorMessage.value = '请输入验证器中的 6 位验证码'
    codeInput.value?.focus()
    return
  }
  if (recoveryMode.value && recovery === '') {
    errorMessage.value = '请输入恢复码'
    return
  }
  submitting.value = true
  try {
    const result = await api.ldapLogin({
      slug: slug.value,
      challengeToken: challengeToken.value,
      ...(recoveryMode.value ? { recoveryCode: recovery } : { code }),
    })
    if ('mfaRequired' in result) {
      // 不应发生：第二步不会再签发挑战；按接口异常处理。
      errorMessage.value = '验证失败，请返回重新登录'
      return
    }
    await finishLogin(result.user)
  } catch (error) {
    errorMessage.value = errorText(error)
  } finally {
    if (!redirecting.value) submitting.value = false
  }
}

function onSubmit(): void {
  if (phase.value === 'password') void submitPassword()
  else void submitMfa()
}

function toggleRecovery(): void {
  recoveryMode.value = !recoveryMode.value
  errorMessage.value = ''
}

/** Returns to the password step; the unused challenge simply expires. */
function backToPassword(): void {
  phase.value = 'password'
  challengeToken.value = ''
  mfaCode.value = ''
  recoveryCode.value = ''
  recoveryMode.value = false
  errorMessage.value = ''
  void nextTick(() => passwordInput.value?.focus())
}
</script>

<template>
  <main class="auth-shell">
    <el-form class="auth-card" label-position="top" @submit.prevent="onSubmit">
      <div class="auth-brand">
        <span class="auth-brand__mark">HA</span>
        <span class="auth-brand__name">百工</span>
        <span class="auth-brand__sub">企业级 AI 研发协同平台</span>
      </div>
      <h1 class="auth-title">{{ phase === 'mfa' ? '两步验证' : '企业目录登录' }}</h1>
      <p v-if="phase === 'mfa'" class="auth-hint">
        目录密码已通过。请输入验证器 App 中的 6 位验证码，或使用一个恢复码。
      </p>
      <p v-else class="auth-hint">
        使用 <strong>{{ providerName }}</strong> 目录账号登录你的 dsh 工作区。
      </p>
      <el-alert
        v-if="providerMissing"
        title="该目录登录入口不存在或已停用，请返回登录页选择其它方式。"
        type="error"
        :closable="false"
        show-icon
      />
      <el-alert
        v-else-if="providersFailed"
        title="无法确认该登录入口的状态，仍可尝试登录。"
        type="warning"
        :closable="false"
        show-icon
      />
      <el-alert
        v-if="errorMessage !== ''"
        :title="errorMessage"
        type="error"
        :closable="false"
        show-icon
      />
      <el-alert
        v-if="redirecting"
        title="登录成功，正在打开你的工作区（首次使用约需 10 秒）…"
        type="success"
        :closable="false"
        show-icon
      />
      <template v-if="!providerMissing">
        <template v-if="phase === 'password'">
          <el-form-item label="目录用户名">
            <el-input
              ref="usernameInput"
              v-model="form.username"
              autocomplete="username"
              autocapitalize="off"
              spellcheck="false"
            />
          </el-form-item>
          <el-form-item label="密码">
            <el-input
              ref="passwordInput"
              v-model="form.password"
              type="password"
              show-password
              autocomplete="current-password"
              @keydown="trackCapsLock"
              @keyup="trackCapsLock"
              @blur="capsLock = false"
            />
            <p v-if="capsLock" class="caps-hint" aria-live="polite">大写锁定已开启</p>
          </el-form-item>
        </template>
        <template v-else>
          <el-form-item :label="recoveryMode ? '恢复码' : '验证码'">
            <el-input
              v-if="!recoveryMode"
              ref="codeInput"
              v-model="mfaCode"
              maxlength="6"
              inputmode="numeric"
              autocomplete="one-time-code"
              placeholder="000000"
              class="mfa-code"
              @keyup.enter="submitMfa"
            />
            <el-input
              v-else
              v-model="recoveryCode"
              autocomplete="off"
              spellcheck="false"
              placeholder="XXXXX-XXXXX"
            />
            <div class="mfa-switch">
              <el-button link type="primary" @click="toggleRecovery">
                {{ recoveryMode ? '使用验证器验证码' : '使用恢复码' }}
              </el-button>
            </div>
          </el-form-item>
        </template>
        <el-button type="primary" native-type="submit" :loading="submitting" class="auth-submit">
          {{
            phase === 'mfa'
              ? submitting
                ? '正在验证…'
                : '验证'
              : redirecting
                ? '正在打开工作区…'
                : '登录'
          }}
        </el-button>
        <p v-if="phase === 'mfa'" class="auth-back">
          <el-button link type="primary" @click="backToPassword">返回重新登录</el-button>
        </p>
      </template>
      <p class="auth-footnote">
        <RouterLink :to="loginHref">使用账号密码或其它方式登录</RouterLink>
      </p>
    </el-form>
  </main>
</template>

<style scoped>
.auth-submit {
  width: 100%;
  margin-top: 4px;
}

.auth-card .el-alert {
  margin-bottom: 16px;
}

.caps-hint {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--el-color-warning);
}

.mfa-code :deep(input) {
  letter-spacing: 4px;
  font-size: 18px;
}

.mfa-switch {
  margin-top: 6px;
}

.auth-back {
  margin: 10px 0 0;
  text-align: center;
}

.auth-footnote {
  margin: 14px 0 0;
  text-align: center;
  font-size: 12px;
  color: var(--ha-text-secondary);
}
</style>
