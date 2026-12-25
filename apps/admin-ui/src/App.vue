<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { workspacePath } from './navigation'
import { api, ApiError } from './api'
import { clearSession, currentUser } from './session'

const route = useRoute()
const router = useRouter()
const loggingOut = ref(false)

const workspaceHref = computed(() =>
  currentUser.value === null ? null : workspacePath(currentUser.value.username),
)

/**
 * Admin links require a signed-in user whose flag is not explicitly false. A
 * missing flag means an older gateway response and keeps the console links for
 * compatibility; an anonymous visitor has no console at all.
 */
const showAdminLinks = computed(() => currentUser.value !== null && currentUser.value.isAdmin !== false)

/**
 * Pages without the admin chrome: login (local and LDAP directory), forced
 * password change and forced MFA enrollment (a pending session cannot use the rest
 * of the console).
 */
const showNav = computed(
  () =>
    route.path !== '/change-password' &&
    route.path !== '/mfa-setup' &&
    route.path !== '/login' &&
    !route.path.startsWith('/login/'),
)

/** The router only mounts one view, so moving focus there skips the nav. */
const mainContent = ref<HTMLElement | null>(null)
function focusMainContent(event: Event): void {
  event.preventDefault()
  void nextTick(() => {
    mainContent.value?.focus()
  })
}

async function logout(): Promise<void> {
  if (loggingOut.value) return
  loggingOut.value = true
  try {
    await api.logout()
  } catch (error) {
    // A 401 means the server session is already gone; anything else is a real
    // failure and we must not pretend the user is logged out.
    if (!(error instanceof ApiError && error.status === 401)) {
      ElMessage.error('退出登录失败，请稍后重试')
      loggingOut.value = false
      return
    }
  }
  loggingOut.value = false
  clearSession()
  await router.push('/login')
}
</script>

<template>
  <a v-if="showNav" class="skip-link" href="#main-content" @click="focusMainContent">跳到主要内容</a>
  <header v-if="showNav" class="app-nav">
    <RouterLink v-if="showAdminLinks" to="/users" class="app-nav__brand" aria-label="百工 管理台">
      <span class="app-nav__mark">DSH</span>
      <span class="app-nav__name">百工</span>
    </RouterLink>
    <RouterLink
      v-else-if="workspaceHref !== null"
      to="/home"
      class="app-nav__brand"
      aria-label="百工 首页"
    >
      <span class="app-nav__mark">DSH</span>
      <span class="app-nav__name">百工</span>
    </RouterLink>
    <nav class="app-nav__links" aria-label="主导航">
      <RouterLink v-if="currentUser !== null" to="/home" class="app-nav__link">首页</RouterLink>
      <RouterLink v-if="currentUser !== null" to="/projects" class="app-nav__link">项目</RouterLink>
      <RouterLink v-if="currentUser !== null" to="/org" class="app-nav__link">组织</RouterLink>
      <RouterLink v-if="currentUser !== null" to="/kb" class="app-nav__link">知识库</RouterLink>
      <template v-if="showAdminLinks">
        <RouterLink to="/users" class="app-nav__link">用户管理</RouterLink>
        <RouterLink to="/roles" class="app-nav__link">角色</RouterLink>
        <RouterLink to="/audit" class="app-nav__link">审计</RouterLink>
        <RouterLink to="/usage" class="app-nav__link">用量</RouterLink>
        <RouterLink to="/context" class="app-nav__link">上下文</RouterLink>
        <RouterLink to="/system" class="app-nav__link">系统状态</RouterLink>
        <RouterLink to="/api-keys" class="app-nav__link">API 密钥</RouterLink>
        <RouterLink to="/webhooks" class="app-nav__link">Webhook</RouterLink>
        <RouterLink to="/identity-providers" class="app-nav__link">身份源</RouterLink>
      </template>
      <RouterLink v-if="currentUser !== null" to="/my-context" class="app-nav__link">
        我的上下文
      </RouterLink>
      <RouterLink v-if="currentUser !== null" to="/security" class="app-nav__link">安全</RouterLink>
      <RouterLink to="/secrets" class="app-nav__link">我的密钥</RouterLink>
      <a
        v-if="workspaceHref !== null"
        :href="workspaceHref"
        class="app-nav__link"
        target="_blank"
        rel="noopener noreferrer"
      >我的工作区</a>
    </nav>
    <div class="app-nav__actions">
      <span v-if="currentUser !== null" class="app-nav__user">{{ currentUser.displayName }}</span>
      <el-button v-if="currentUser !== null" size="small" :loading="loggingOut" @click="logout">
        退出登录
      </el-button>
      <RouterLink v-else to="/login" class="app-nav__link">登录</RouterLink>
    </div>
  </header>
  <div id="main-content" ref="mainContent" tabindex="-1">
    <RouterView />
  </div>
</template>

<style scoped>
/* Keyboard users can jump past the nav; off-screen until focused, then a
   high-contrast chip pinned over the sticky header (z-index 10). */
.skip-link {
  position: fixed;
  top: -100px;
  left: 8px;
  z-index: 100;
  padding: 10px 16px;
  border: 2px solid var(--ha-primary);
  border-radius: 6px;
  background: #fff;
  color: var(--ha-text);
  font-size: 14px;
  font-weight: 600;
  text-decoration: underline;
}

.skip-link:focus {
  top: 8px;
}

.app-nav__mark {
  width: 26px;
  height: 26px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  background: var(--ha-logo-bg);
  color: #fff;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.5px;
}

.app-nav__name {
  font-size: 14px;
  font-weight: 600;
}

.app-nav__user {
  font-size: 13px;
  color: var(--ha-text-secondary);
}
</style>
