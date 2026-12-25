import { ElMessage } from 'element-plus'
import type { UserSummary } from '@hundred-artisans/shared'
import {
  createRouter,
  createWebHistory,
  type Router,
  type RouterHistory,
  type RouteRecordRaw,
} from 'vue-router'
import { setUnauthorizedHandler } from './api'
import { clearSession, ensureSession } from './session'
import ApiKeysPage from './pages/ApiKeysPage.vue'
import AuditPage from './pages/AuditPage.vue'
import ChangePasswordPage from './pages/ChangePasswordPage.vue'
import ContextAdminPage from './pages/context/ContextAdminPage.vue'
import HomePage from './pages/HomePage.vue'
import IdentityProvidersPage from './pages/IdentityProvidersPage.vue'
import KnowledgeArticlePage from './pages/kb/KnowledgeArticlePage.vue'
import KnowledgePage from './pages/kb/KnowledgePage.vue'
import LdapLoginPage from './pages/LdapLoginPage.vue'
import LoginPage from './pages/LoginPage.vue'
import MfaSetupPage from './pages/MfaSetupPage.vue'
import MyContextPage from './pages/context/MyContextPage.vue'
import NotFoundPage from './pages/NotFoundPage.vue'
import OrgPage from './pages/OrgPage.vue'
import ProjectDetailPage from './pages/projects/ProjectDetailPage.vue'
import ProjectListPage from './pages/projects/ProjectListPage.vue'
import RolesPage from './pages/RolesPage.vue'
import SecretsPage from './pages/SecretsPage.vue'
import SecurityPage from './pages/SecurityPage.vue'
import SystemPage from './pages/SystemPage.vue'
import UsagePage from './pages/UsagePage.vue'
import UsersPage from './pages/UsersPage.vue'
import WebhooksPage from './pages/WebhooksPage.vue'

declare module 'vue-router' {
  interface RouteMeta {
    /** Routes that require a signed-in session; anonymous users go to /login. */
    requiresAuth?: boolean
    /**
     * Admin-console routes. A signed-in user explicitly flagged as non-admin
     * (`isAdmin === false`) is sent to the home page instead; a missing
     * flag means an older gateway response and keeps the console accessible.
     */
    requiresAdmin?: boolean
    /** Browser tab title for the page (rendered as `<title> · 百工`). */
    title?: string
  }
}

export const routes: RouteRecordRaw[] = [
  { path: '/', redirect: '/users' },
  { path: '/login', name: 'login', component: LoginPage, meta: { title: '登录' } },
  // 公开的企业目录登录页：slug 决定身份源，页内两步（密码 → 验证码）。
  {
    path: '/login/ldap/:slug',
    name: 'ldap-login',
    component: LdapLoginPage,
    meta: { title: '企业目录登录' },
  },
  {
    path: '/change-password',
    name: 'change-password',
    component: ChangePasswordPage,
    meta: { requiresAuth: true, title: '修改密码' },
  },
  {
    path: '/mfa-setup',
    name: 'mfa-setup',
    component: MfaSetupPage,
    meta: { requiresAuth: true, title: '启用两步验证' },
  },
  {
    path: '/home',
    name: 'home',
    component: HomePage,
    meta: { requiresAuth: true, title: '首页' },
  },
  {
    path: '/users',
    name: 'users',
    component: UsersPage,
    meta: { requiresAuth: true, requiresAdmin: true, title: '用户管理' },
  },
  {
    path: '/roles',
    name: 'roles',
    component: RolesPage,
    meta: { requiresAuth: true, requiresAdmin: true, title: '角色管理' },
  },
  {
    path: '/audit',
    name: 'audit',
    component: AuditPage,
    meta: { requiresAuth: true, requiresAdmin: true, title: '审计日志' },
  },
  {
    path: '/usage',
    name: 'usage',
    component: UsagePage,
    meta: { requiresAuth: true, requiresAdmin: true, title: '用量报表' },
  },
  {
    path: '/context',
    name: 'context',
    component: ContextAdminPage,
    meta: { requiresAuth: true, requiresAdmin: true, title: '上下文管理' },
  },
  {
    path: '/system',
    name: 'system',
    component: SystemPage,
    meta: { requiresAuth: true, requiresAdmin: true, title: '系统状态' },
  },
  {
    path: '/api-keys',
    name: 'api-keys',
    component: ApiKeysPage,
    meta: { requiresAuth: true, requiresAdmin: true, title: 'API 密钥' },
  },
  {
    path: '/webhooks',
    name: 'webhooks',
    component: WebhooksPage,
    meta: { requiresAuth: true, requiresAdmin: true, title: 'Webhook' },
  },
  {
    path: '/identity-providers',
    name: 'identity-providers',
    component: IdentityProvidersPage,
    meta: { requiresAuth: true, requiresAdmin: true, title: '身份源' },
  },
  {
    path: '/my-context',
    name: 'my-context',
    component: MyContextPage,
    meta: { requiresAuth: true, title: '我的上下文' },
  },
  {
    path: '/secrets',
    name: 'secrets',
    component: SecretsPage,
    meta: { requiresAuth: true, title: '我的密钥' },
  },
  {
    path: '/security',
    name: 'security',
    component: SecurityPage,
    meta: { requiresAuth: true, title: '安全' },
  },
  {
    path: '/projects',
    name: 'projects',
    component: ProjectListPage,
    meta: { requiresAuth: true, title: '项目' },
  },
  {
    path: '/org',
    name: 'org',
    component: OrgPage,
    meta: { requiresAuth: true, title: '组织' },
  },
  {
    path: '/kb',
    name: 'knowledge',
    component: KnowledgePage,
    meta: { requiresAuth: true, title: '知识库' },
  },
  {
    path: '/kb/:articleId(\\d+)',
    name: 'knowledge-article',
    component: KnowledgeArticlePage,
    meta: { requiresAuth: true, title: '知识库文章' },
  },
  {
    path: '/projects/:projectId(\\d+)',
    name: 'project-detail',
    component: ProjectDetailPage,
    meta: { requiresAuth: true, title: '项目详情' },
  },
  // Anything else gets an explicit page instead of an empty shell; public so a
  // mistyped link still explains itself before the auth guard sends the user
  // to the login page from a console link.
  {
    path: '/:pathMatch(.*)*',
    name: 'not-found',
    component: NotFoundPage,
    meta: { title: '页面不存在' },
  },
]

/**
 * Builds the router with its auth guard and the global 401 reaction: any API
 * call that comes back 401 clears client state and lands on /login.
 */
export function createAppRouter(history: RouterHistory = createWebHistory()): Router {
  const router = createRouter({ history, routes })

  setUnauthorizedHandler(() => {
    clearSession()
    const current = router.currentRoute.value
    // 登录页（含 /login/ldap/…）里的 401 是表单错误（密码/验证码不对），
    // 不能把用户再「重定向」到登录页；其它页面才视为会话过期。
    if (!current.path.startsWith('/login')) {
      // Keep where the user was and tell the login page why they landed there.
      void router.push({
        path: '/login',
        query: { redirect: current.fullPath, expired: '1' },
      })
    }
  })

  router.afterEach((to) => {
    const title = to.meta.title
    document.title = title === undefined ? '百工' : `${title} · 百工`
  })

  router.beforeEach(async (to) => {
    // `requiresAdmin` implies authentication even if a route forgets to set
    // `requiresAuth` explicitly.
    if (to.meta.requiresAuth !== true && to.meta.requiresAdmin !== true) return true
    let user: UserSummary | null
    try {
      user = await ensureSession()
    } catch {
      // A failed session check (network outage, gateway 5xx) is not an expired
      // session: keep the user on the current page and tell them what happened
      // instead of letting the navigation abort with no visible feedback.
      // Real 401s never throw here — ensureSession resolves them to null and
      // the login redirect below handles them.
      ElMessage.error('无法确认登录状态，请检查网络后重试')
      return false
    }
    if (user === null) {
      return { path: '/login', query: { redirect: to.fullPath } }
    }
    // Flagged users may only reach the password-change page; everything else
    // would be rejected by the gateway with `password_change_required`. This
    // gate returns early: a user flagged for both password change and MFA
    // enrollment would otherwise bounce between /change-password and
    // /mfa-setup forever.
    if (user.mustChangePassword) {
      return to.path === '/change-password' ? true : { path: '/change-password' }
    }
    // A session that may only finish MFA enrollment can reach the setup page
    // and nothing else; once confirmed, /auth/me drops the flag and this
    // section stops applying.
    if (user.mfaEnrollmentRequired === true && to.path !== '/mfa-setup') {
      return { path: '/mfa-setup' }
    }
    if (to.path === '/mfa-setup' && user.mfaEnrollmentRequired !== true) {
      return { path: '/' }
    }
    // A non-admin has no business in the admin console: send them to their home
    // page. `isAdmin === undefined` comes from an older gateway and is treated
    // as an administrator for compatibility.
    if (to.meta.requiresAdmin === true && user.isAdmin === false) {
      return { path: '/home' }
    }
    return true
  })

  return router
}

export const router = createAppRouter()
