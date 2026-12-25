<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElAlert, ElButton, ElForm, ElFormItem, ElInput, ElMessage } from 'element-plus'
import type { InputInstance } from 'element-plus'
import { api, ApiError } from '../api'
import { clearSession, ensureSession, setCurrentUser } from '../session'

const router = useRouter()

const form = reactive({ oldPassword: '', newPassword: '', confirmPassword: '' })
const oldPasswordInput = ref<InputInstance | null>(null)
const submitting = ref(false)
const loggingOut = ref(false)
const errorMessage = ref('')

// A user landing here from a forced reset already knows the old password is the
// one thing they must retype first; focus it so they can start typing at once.
onMounted(() => {
  oldPasswordInput.value?.focus()
})

/**
 * The new password is typed twice behind bullets; Caps Lock silently corrupts
 * case and makes the two entries look identical while failing to match later.
 */
const capsLock = ref(false)
function trackCapsLock(event: Event | KeyboardEvent): void {
  // Element Plus types the input's key handlers as Event | KeyboardEvent.
  capsLock.value = (event as KeyboardEvent).getModifierState?.('CapsLock') === true
}

/** Mirrors the server policy: at least 10 characters with a letter and a digit. */
function meetsPolicy(value: string): boolean {
  return value.length >= 10 && /[A-Za-z]/.test(value) && /\d/.test(value)
}

/** Live requirement checklist; turns green as each rule is satisfied. */
const passwordChecks = computed(() => [
  { key: 'length', label: '至少 10 位', met: form.newPassword.length >= 10 },
  { key: 'letter', label: '包含字母', met: /[A-Za-z]/.test(form.newPassword) },
  { key: 'digit', label: '包含数字', met: /\d/.test(form.newPassword) },
])

/** The confirmation row only appears once something has been typed there. */
const confirmMatches = computed(
  () => form.confirmPassword !== '' && form.newPassword === form.confirmPassword,
)

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'password_policy') return '新密码至少 10 位，且需同时包含字母和数字'
    if (error.code === 'invalid_credentials') return '原密码不正确'
  }
  return '修改密码失败，请稍后重试'
}

async function submit(): Promise<void> {
  if (submitting.value) return
  errorMessage.value = ''
  // The old password is what authenticates the change; say so before judging
  // the new one, which would otherwise send the user to a dead end.
  if (form.oldPassword === '') {
    errorMessage.value = '请输入原密码'
    oldPasswordInput.value?.focus()
    return
  }
  submitting.value = true

  try {
    const oldPassword = form.oldPassword
    const newPassword = form.newPassword

    if (!meetsPolicy(newPassword)) {
      errorMessage.value = '新密码至少 10 位，且需同时包含字母和数字'
      return
    }
    if (newPassword !== form.confirmPassword) {
      errorMessage.value = '两次输入的新密码不一致'
      return
    }

    const { user } = await api.changePassword(oldPassword, newPassword)
    // Only a successful change may drop what was typed; any error keeps the
    // form intact so the user can correct one field instead of retyping all.
    form.oldPassword = ''
    form.newPassword = ''
    form.confirmPassword = ''
    setCurrentUser(user)
    await ensureSession()
    if (user.isAdmin === true) {
      await router.push('/users')
      return
    }
    // Same landing rule as login: a missing flag (older gateway) keeps the console.
    if (user.isAdmin === false) {
      await router.push('/home')
      return
    }
    await router.push('/users')
  } catch (error) {
    // Passwords are never logged or echoed.
    errorMessage.value = errorText(error)
  } finally {
    submitting.value = false
  }
}

/**
 * The page has no navigation chrome, so it carries its own exit: a user who
 * cannot complete the change (wrong old password, wrong account) can sign out.
 */
async function logout(): Promise<void> {
  if (loggingOut.value) return
  loggingOut.value = true
  try {
    await api.logout()
  } catch (error) {
    // A 401 means the server session is already gone; anything else is a real
    // failure and we must not pretend the user is signed out.
    if (!(error instanceof ApiError && error.status === 401)) {
      ElMessage.error('退出登录失败，请稍后重试')
      loggingOut.value = false
      return
    }
  }
  loggingOut.value = false
  clearSession()
  await router.replace('/login')
}
</script>

<template>
  <main class="auth-shell">
    <el-form class="auth-card" label-position="top" @submit.prevent="submit">
      <div class="auth-brand">
        <span class="auth-brand__mark">HA</span>
        <span class="auth-brand__name">百工</span>
        <span class="auth-brand__sub">企业级 AI 研发协同平台</span>
      </div>
      <h1 class="auth-title">修改密码</h1>
      <p class="auth-hint">首次登录或密码被重置后，必须先设置新密码。</p>
      <el-alert
        v-if="errorMessage !== ''"
        :title="errorMessage"
        type="error"
        :closable="false"
        show-icon
      />
      <el-form-item label="原密码">
        <el-input
          ref="oldPasswordInput"
          v-model="form.oldPassword"
          type="password"
          show-password
          autocomplete="current-password"
          placeholder="原密码"
        />
      </el-form-item>
      <el-form-item label="新密码">
        <div class="password-field">
          <el-input
            v-model="form.newPassword"
            type="password"
            show-password
            autocomplete="new-password"
            placeholder="新密码"
            @keydown="trackCapsLock"
            @keyup="trackCapsLock"
            @blur="capsLock = false"
          />
          <p v-if="capsLock" class="caps-hint" aria-live="polite">大写锁定已开启</p>
          <ul class="password-checks" aria-label="密码要求">
            <li
              v-for="check in passwordChecks"
              :key="check.key"
              :class="{ 'is-met': check.met }"
            >
              <span class="password-checks__mark" aria-hidden="true">
                {{ check.met ? '✓' : '○' }}
              </span>
              {{ check.label }}
            </li>
          </ul>
        </div>
      </el-form-item>
      <el-form-item label="确认新密码">
        <div class="password-field">
          <el-input
            v-model="form.confirmPassword"
            type="password"
            show-password
            autocomplete="new-password"
            placeholder="确认新密码"
            @keydown="trackCapsLock"
            @keyup="trackCapsLock"
            @blur="capsLock = false"
          />
          <p
            v-if="form.confirmPassword !== ''"
            class="confirm-hint"
            :class="{ 'is-met': confirmMatches }"
            aria-live="polite"
          >
            {{ confirmMatches ? '两次输入一致' : '两次输入不一致' }}
          </p>
        </div>
      </el-form-item>
      <el-button type="primary" native-type="submit" :loading="submitting" class="auth-submit">
        修改密码
      </el-button>
      <div class="auth-footer">
        <span class="auth-footer__hint">想换个账号？</span>
        <el-button link type="primary" :loading="loggingOut" @click="logout">退出登录</el-button>
      </div>
    </el-form>
  </main>
</template>

<style scoped>
.auth-submit {
  width: 100%;
  margin-top: 4px;
}

.auth-footer {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  margin-top: 12px;
  font-size: 13px;
  color: var(--ha-text-secondary);
}

.auth-card .el-alert {
  margin-bottom: 16px;
}

.password-field {
  width: 100%;
}

.caps-hint {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--el-color-warning);
}

.password-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  margin: 6px 0 0;
  padding: 0;
  list-style: none;
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.password-checks li.is-met {
  color: var(--el-color-success);
}

.password-checks__mark {
  margin-right: 4px;
}

.confirm-hint {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--el-color-danger);
}

.confirm-hint.is-met {
  color: var(--el-color-success);
}
</style>
