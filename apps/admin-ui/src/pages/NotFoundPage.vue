<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { RouterLink } from 'vue-router'
import { workspacePath } from '../navigation'
import { currentUser, probeCurrentSession } from '../session'

/** A non-admin has no console to return to; the workspace is their home. */
const consoleHref = computed(() => (currentUser.value?.isAdmin === false ? null : '/users'))

/**
 * A flagged user is held on the password-change page, so advertising the
 * workspace here would only bounce them once they follow the link.
 */
const workspaceHref = computed(() => {
  const user = currentUser.value
  if (user === null || user.mustChangePassword) return null
  return workspacePath(user.username)
})

// This route is public, so a cold load never filled the in-memory session and
// the workspace shortcut would be missing. Probe once, quietly: signed-in
// users get their link, anonymous visitors stay on the explanation page.
onMounted(() => {
  if (currentUser.value === null) void probeCurrentSession()
})
</script>

<template>
  <main class="not-found-page">
    <section class="not-found-card">
      <p class="not-found-code" aria-hidden="true">404</p>
      <h1>页面不存在</h1>
      <p class="not-found-hint">地址可能有误，或者页面已经被移动。</p>
      <div class="not-found-actions">
        <RouterLink
          v-if="consoleHref !== null"
          :to="consoleHref"
          class="not-found-link not-found-link--primary"
        >
          回到用户管理
        </RouterLink>
        <RouterLink to="/secrets" class="not-found-link">我的密钥</RouterLink>
        <a
          v-if="workspaceHref !== null"
          :href="workspaceHref"
          class="not-found-link"
          target="_blank"
          rel="noopener noreferrer"
        >
          进入我的工作区
        </a>
      </div>
    </section>
  </main>
</template>

<style scoped>
.not-found-page {
  min-height: calc(100vh - 60px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}

.not-found-card {
  width: 420px;
  max-width: 100%;
  padding: 36px 32px 32px;
  text-align: center;
  background: var(--ha-panel);
  border: 1px solid var(--ha-border);
  border-radius: var(--ha-radius);
}

.not-found-code {
  margin: 0 0 4px;
  font-size: 44px;
  font-weight: 700;
  line-height: 1;
  color: var(--ha-primary);
}

.not-found-card h1 {
  margin: 0 0 8px;
  font-size: 20px;
}

.not-found-hint {
  margin: 0 0 24px;
  font-size: 13px;
  color: var(--ha-text-secondary);
}

.not-found-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
}

.not-found-link {
  padding: 8px 14px;
  border: 1px solid var(--ha-border);
  border-radius: 8px;
  background: var(--ha-panel);
  color: var(--ha-text);
  text-decoration: none;
  font-size: 13px;
}

.not-found-link:hover {
  color: var(--ha-primary);
  border-color: var(--ha-primary);
}

.not-found-link--primary {
  border-color: var(--ha-primary);
  background: var(--ha-primary);
  color: #fff;
}

.not-found-link--primary:hover {
  background: var(--ha-primary-hover);
  color: #fff;
}
</style>
