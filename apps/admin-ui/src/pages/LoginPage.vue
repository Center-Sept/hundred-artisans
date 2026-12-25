<script setup lang="ts">
import { nextTick, onMounted, reactive, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElAlert, ElButton, ElForm, ElFormItem, ElInput } from 'element-plus'
import type { InputInstance } from 'element-plus'
import type { SsoProviderEntry, UserSummary } from '@hundred-artisans/shared'
import { api, ApiError } from '../api'
import { goToWorkspace, loginLanding, safeRedirectPath, workspacePath } from '../navigation'
import { setCurrentUser } from '../session'

const router = useRouter()
const route = useRoute()

const form = reactive({ username: '', password: '' })
const usernameInput = ref<InputInstance | null>(null)
const passwordInput = ref<InputInstance | null>(null)
const submitting = ref(false)
const errorMessage = ref('')
// The global 401 handler lands here with `expired=1` when the session died.
const expiredNotice = ref(route.query.expired === '1')
// Entering a workspace is a full page load and the first visit cold-starts the
// tenant container (~10s). Show it instead of leaving the form looking dead.
const redirecting = ref(false)

// Second login step: a confirmed TOTP factor turns the password check into a
// five-minute challenge; the session only exists after the code is verified.
const phase = ref<'password' | 'mfa'>('password')
const challengeToken = ref('')
const mfaCode = ref('')
const recoveryMode = ref(false)
const recoveryCode = ref('')
const codeInput = ref<InputInstance | null>(null)

// The first thing a keyboard user wants on the login page is the username
// field, including after an in-app redirect (where autofocus would not fire).
onMounted(() => {
  usernameInput.value?.focus()
})

// SSO entry points are an optional second path into the app: the password form
// must work identically when the gateway has no identity source or the probe
// fails, so loading them never surfaces an error.
const ssoProviders = ref<SsoProviderEntry[]>([])
const ssoAvailable = ref(false)
onMounted(async () => {
  try {
    const result = await api.listSsoProviders()
    ssoAvailable.value = result.available
    ssoProviders.value = result.providers
  } catch {
    // Keep the password form alone.
  }
})

/**
 * Full-page entry point per provider type: OIDC goes straight to the gateway
 * start endpoint; LDAP has its own SPA form page (password + optional TOTP).
 * An in-app deep link is carried along only when it is a safe local path.
 */
function ssoHref(provider: SsoProviderEntry): string {
  const redirect = safeRedirectPath(route.query.redirect)
  const path =
    provider.type === 'ldap'
      ? `/login/ldap/${encodeURIComponent(provider.slug)}`
      : `/api/auth/sso/${encodeURIComponent(provider.slug)}/start`
  return redirect === null ? path : `${path}?redirect=${encodeURIComponent(redirect)}`
}

// The gateway reports SSO failures with fixed codes only; the IdP's own error
// text is never echoed back, and neither is this mapping generated server-side.
const SSO_ERROR_TEXT: Record<string, string> = {
  sso_denied: '企业登录已取消或被拒绝，请重试。',
  sso_failed: '企业登录失败，请稍后重试，或改用账号密码登录。',
  sso_invalid_state: '企业登录请求已失效，请重新发起。',
  sso_account_not_linked: '该企业账号尚未关联本站账号，请联系管理员开通。',
  sso_account_disabled: '账号已被停用，请联系管理员。',
  sso_mfa_required: '该账号已启用两步验证，请改用账号密码 + 验证码登录。',
  sso_unavailable: '企业登录暂不可用，请稍后重试或使用账号密码登录。',
}
const rawSsoError = typeof route.query.sso_error === 'string' ? route.query.sso_error : ''
const ssoNotice = ref(
  rawSsoError === '' ? '' : (SSO_ERROR_TEXT[rawSsoError] ?? '企业登录失败，请稍后重试。'),
)

/** Password bullets hide Caps Lock; surface it before the first failed attempt. */
const capsLock = ref(false)
function trackCapsLock(event: Event | KeyboardEvent): void {
  // Element Plus types the input's key handlers as Event | KeyboardEvent.
  capsLock.value = (event as KeyboardEvent).getModifierState?.('CapsLock') === true
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return '用户名或密码错误'
    if (error.status === 429) return '尝试次数过多，请稍后再试'
    if (error.status === 403) return '账号已被停用，请联系管理员'
  }
  return '登录失败，请稍后重试'
}

function mfaErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'invalid_code') return '验证码不正确，请重试'
    if (error.status === 401) return '验证状态已失效，请返回重新登录'
    if (error.status === 429) return '尝试次数过多，请稍后再试'
  }
  return '验证失败，请稍后重试'
}

/** Shared landing rules once the gateway has issued a full session. */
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
  // Deep link inside the workspace: full page load, gateway-served.
  window.location.assign(landing.path)
}

async function submit(): Promise<void> {
  if (submitting.value) return
  errorMessage.value = ''
  // Catch empty fields locally so a blank form never reaches the gateway.
  // Whitespace around an account name is an input artifact, never part of it;
  // a password, however, is compared exactly as typed.
  const username = form.username.trim()
  if (username === '') {
    errorMessage.value = '请输入用户名'
    usernameInput.value?.focus()
    return
  }
  if (form.password === '') {
    errorMessage.value = '请输入密码'
    passwordInput.value?.focus()
    return
  }
  // A real attempt supersedes the "session expired" explanation; a form that
  // never left the page (empty field above) keeps it visible.
  expiredNotice.value = false
  ssoNotice.value = ''
  submitting.value = true
  try {
    const result = await api.login(username, form.password)
    if ('mfaRequired' in result) {
      // The password was accepted but no session exists yet; ask for the code.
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
    // The password value is never logged or echoed.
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
    const { user } = await api.mfaVerify({
      challengeToken: challengeToken.value,
      ...(recoveryMode.value ? { recoveryCode: recovery } : { code }),
    })
    await finishLogin(user)
  } catch (error) {
    errorMessage.value = mfaErrorText(error)
  } finally {
    if (!redirecting.value) submitting.value = false
  }
}

function onSubmit(): void {
  if (phase.value === 'password') {
    void submit()
  } else {
    void submitMfa()
  }
}

function toggleRecovery(): void {
  recoveryMode.value = !recoveryMode.value
  errorMessage.value = ''
}

/** Returns to the password step; the old challenge stays unused and expires. */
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
      <h1 class="auth-title">{{ phase === 'mfa' ? '两步验证' : '登录' }}</h1>
      <p v-if="phase === 'mfa'" class="auth-hint">
        密码已通过。请输入验证器 App 中的 6 位验证码，或使用一个恢复码。
      </p>
      <p v-else class="auth-hint">使用管理员分配的账号进入你的 dsh 工作区。</p>
      <el-alert
        v-if="expiredNotice"
        title="登录已过期，请重新登录"
        type="warning"
        :closable="false"
        show-icon
      />
      <el-alert
        v-if="ssoNotice !== ''"
        :title="ssoNotice"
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
      <template v-if="phase === 'password'">
      <div v-if="ssoAvailable && ssoProviders.length > 0" class="sso-links">
        <a
          v-for="provider in ssoProviders"
          :key="provider.slug"
          class="sso-link"
          :href="ssoHref(provider)"
        >
          用 {{ provider.name }} 登录
        </a>
        <p class="sso-divider">或使用账号密码</p>
      </div>
      <el-form-item label="用户名">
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
      <p v-else class="auth-footnote">忘记密码？请联系管理员为你重置。</p>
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

.sso-links {
  margin-bottom: 16px;
}

.sso-link {
  display: block;
  padding: 9px 12px;
  border: 1px solid var(--ha-border);
  border-radius: 8px;
  color: var(--ha-primary);
  text-align: center;
  text-decoration: none;
  font-weight: 600;
}

.sso-link + .sso-link {
  margin-top: 8px;
}

.sso-link:hover {
  border-color: var(--ha-primary);
  background: var(--ha-bg);
}

.sso-divider {
  margin: 14px 0 0;
  text-align: center;
  font-size: 12px;
  color: var(--ha-text-secondary);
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
