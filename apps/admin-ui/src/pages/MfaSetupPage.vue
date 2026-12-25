<script setup lang="ts">
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElButton, ElMessage } from 'element-plus'
import { api, ApiError } from '../api'
import MfaEnrollment from '../components/MfaEnrollment.vue'
import { clearSession, setCurrentUser } from '../session'

/**
 * Forced enrollment page: a deployment with HA_MFA_REQUIRED gives a
 * password-only login a session that may only finish enrollment. The router
 * sends every such session here; a successful setup promotes it server-side
 * (the session is refreshed through /auth/me before continuing).
 */
const router = useRouter()
const finishing = ref(false)
const loggingOut = ref(false)

async function continueToApp(): Promise<void> {
  if (finishing.value) return
  finishing.value = true
  try {
    const { user } = await api.me()
    setCurrentUser(user)
    await router.replace('/')
  } catch {
    ElMessage.error('无法确认登录状态，请刷新页面重试')
  } finally {
    finishing.value = false
  }
}

async function logout(): Promise<void> {
  if (loggingOut.value) return
  loggingOut.value = true
  try {
    await api.logout()
  } catch (error) {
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
    <div class="auth-card mfa-card">
      <div class="auth-brand">
        <span class="auth-brand__mark">HA</span>
        <span class="auth-brand__name">百工</span>
        <span class="auth-brand__sub">企业级 AI 研发协同平台</span>
      </div>
      <h1 class="auth-title">启用两步验证</h1>
      <p class="auth-hint">
        当前部署要求所有账号启用两步验证。完成绑定后即可继续使用；绑定过程只需一次。
      </p>
      <MfaEnrollment @done="continueToApp" />
      <div class="auth-footer">
        <span class="auth-footer__hint">遇到问题？</span>
        <el-button link type="primary" :loading="loggingOut" @click="logout">退出登录</el-button>
      </div>
    </div>
  </main>
</template>

<style scoped>
.mfa-card {
  width: 460px;
}

.auth-footer {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  margin-top: 16px;
  font-size: 13px;
  color: var(--ha-text-secondary);
}
</style>
