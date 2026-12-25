# 用户首页与上手引导（`/home`）

本文件说明用户端入口增量：登录后的用户首页 `/home`、只读接口 `GET /api/me/home`、
按角色能力匹配的起步样例、凭据自检，以及 `/t/` 冷启动 503 启动页的友好化。

本增量**无数据库迁移、无新环境变量、无 Compose 变更**：数据只读自现有角色表、
`tenant_state` 状态与 `/api/me/secrets` 元数据。相关文档：
[authentication.md](authentication.md)（登录流程与落地规则）、
[usage.md](usage.md)（用量账本）、[context.md](context.md)（分层上下文）、
[capability-matrix.md](capability-matrix.md)（角色能力到运行时）、
[known-limits.md](known-limits.md)（§24 边界）、
[deployment.md](deployment.md)（dev 入口接线）。

## 1. 入口与登录落地规则

`/home` 是管理台 SPA 的受限路由（`requiresAuth: true`，标题「首页」），**所有已登录用户**
（含管理员）都可访问。导航栏第一项「首页」链接到 `/home`；品牌区链接对管理员指向 `/users`、
对普通用户指向 `/home`；「我的工作区」仍以新标签页打开 `/t/<username>/`。

本地密码登录页（`/login`）与目录登录页（`/login/ldap/:slug`）共用
`apps/admin-ui/src/navigation.ts` 的 `loginLanding(user, redirect)`，规则按以下顺序判定：

| 顺序 / 条件 | 落地 |
|---|---|
| 账号被标记必须改密（`mustChangePassword`） | `/change-password` |
| 账号处于强制 MFA 绑定（`mfaEnrollmentRequired`） | `/mfa-setup` |
| 管理员 | 同源安全 `redirect` ?? `/users` |
| 普通用户，无可用的 `redirect` | `/home` |
| 普通用户，`redirect` 是**本人**工作区（`/t/<username>` 或 `/t/<username>/…`） | 整页进入该工作区路径（网关提供 `/t/`；裸 `/t/<username>` 会补尾斜杠为 `/t/<username>/`） |
| 普通用户，`redirect` 是其它 `/t/` 路径（他人工作区） | `/home`（绝不进入他人工作区） |
| 普通用户，其它同源 `redirect`（如 `/secrets`、`/my-context`、`/home`） | 保留该路径；若为管理台路由，再由路由守卫送回 `/home` |

- 仅接受以 `/` 开头且不以 `//` 开头的同源路径；协议相对 URL（`//host`）、绝对 URL 与
  其它 scheme（如 `javascript:`）一律丢弃并回退默认落地页。
- **路由守卫**：`requiresAdmin` 路由对 `isAdmin === false` 的已登录用户返回 `{ path: '/home' }`；
  缺少 `isAdmin` 字段（旧版网关响应）按管理员兼容处理。`/` 仍重定向 `/users`，因此普通用户
  访问 `/` 也会被守卫送到 `/home`。匿名访问需要认证的路由则转到 `/login?redirect=<原路径>`。
- **改密页一致性**（`ChangePasswordPage.vue`）：改密成功后管理员进入 `/users`，普通用户进入
  `/home`；`isAdmin` 缺失时按旧版兼容进入 `/users`。
- **强制 MFA 一致性**（`MfaSetupPage.vue`）：绑定完成后 `replace('/')`，经 `/` → `/users` 与
  路由守卫，管理员最终落 `/users`、普通用户落 `/home`。
- **外登（OIDC / LDAP）落地统一**：网关 `apps/gateway/src/sso/account.ts` 的
  `ExternalAccountService.landingPath` 与 admin-ui `navigation.ts` 的 `loginLanding` 采用同一规则。OIDC 授权码回调由
  `service.ts` 把 `sanitizeRedirect` 校验过的 `redirect` 传给 `landingPath` 后直接 302：普通用户
  默认 `/home`、本人工作区深链直达、他人 `/t/` 落 `/home`、其它同源安全路径保留；管理员为
  `redirect ?? /users`，改密/强制 MFA 门仍优先。LDAP 登录/第二步验码的网关响应固定传
  `redirectPath = null`（`ldap-service.ts`），因此响应中的 `landingPath` 只是默认落地（普通用户
  `/home`、管理员 `/users`，改密/强制 MFA 门优先）；目录登录页 `LdapLoginPage.vue` 拿到用户后
  在前端用 `loginLanding(route.query.redirect)` 按同一规则保留安全 `redirect` 与本人工作区深链。
  详见 [authentication.md](authentication.md) 与 [sso.md](sso.md)。

## 2. `GET /api/me/home` 契约

实现：`packages/shared/src/me-home.ts`（共享类型 `MeHome` / `StarterSample`）、
`apps/gateway/src/http/routes.me-home.ts`（路由）、`apps/gateway/src/starter/catalog.ts`
（样例目录），在 `apps/gateway/src/http/app.ts` 注册。

| 项目 | 约定 |
|---|---|
| 方法与路径 | `GET /api/me/home` |
| 认证 | 匿名 **401** `{ "error": "unauthorized" }`；所有已登录用户（含管理员）**200** |
| 副作用 | 只读；无写路径、无 CSRF 要求、不写审计事件；响应 `cache-control: no-store`（应用级 onSend） |
| 依赖 | 只读 SQLite 角色表、`TenantService.statusFor`（只读）、静态样例目录；不读取凭据值 |

响应结构：

```json
{
  "role": { "id": 7, "name": "后端开发" },
  "capabilities": {
    "skills": ["enterprise-code-scan", "enterprise-lifecycle"],
    "mcpServers": ["enterprise-gitlab", "enterprise-ops"],
    "shell": true,
    "webAccess": true
  },
  "workspace": { "state": "running", "lastActiveAt": "2026-12-15T08:00:00.000Z" },
  "samples": [
    {
      "id": "what-can-do",
      "title": "先让助手介绍能做什么",
      "prompt": "请先介绍一下你现在能帮我做什么，以及开始前需要准备什么。",
      "category": "inspect",
      "needsSecrets": []
    }
  ]
}
```

字段说明与边界：

- **`role`**：`{ id, name }`。`id` 取当前会话的 `roleId`；`name` 来自 `RoleStore.list()` 中同 id
  角色的名称。角色行缺失或读取角色失败时返回 `{ id: roleId, name: "" }`、能力为空、仅通用样例；
  角色树损坏（例如父角色缺失/成环，`resolveCapabilities` 抛错）时保留角色名，能力降级为空。
- **`capabilities`**：只包含 `skills`（字符串数组）、`mcpServers`（字符串数组）、`shell`（布尔）、
  `webAccess`（布尔）四项，缺省为 `[]` / `false`。值来自 `resolveCapabilities(roles, roleId)`
  （`packages/shared/src/roles.ts`）：从根到叶逐级叠加，每个角色按**已定义字段**覆盖祖先；
  数组字段整体替换、不做拼接。**不返回** `sandboxMode` / `approvalPolicy` / `tools` 等其它模板字段。
- **`workspace`**：`null` 或 `{ state, lastActiveAt }`。
  - `state` 为 `TenantState`：`absent` / `created` / `starting` / `running` / `stopped` / `error`；
    `lastActiveAt` 为 ISO 时间字符串或 `null`。
  - 来源是 `TenantService.statusFor(user.id)`：**只读**读取 `tenant_state`（行存在时合并进程内
    最近活跃时间），不申请操作槽、不写库、不写审计、**不启动/重建/停止容器**。
  - 本部署未接入租户运行时（`AppDeps.tenants` 缺失，对应 `DOCKER_PROXY_URL` 未配置）或
    `statusFor` 抛错时返回 `null`，接口仍为 200，不影响首页其余区块。
  - 只映射 `state` 与 `lastActiveAt` 两个字段，**永不返回 `containerId`**、IP 或错误文案。
- **`samples`**：`selectStarterSamples(capabilities, 6)` 的结果，顺序稳定、最多 6 条，通用样例
  `what-can-do` 恒在首位（见下一节）。
- **字段边界**：响应不含 `containerId`、IP、上游/状态读取错误文本，也不含任何个人凭据值；
  接口没有写路径，不产生审计副作用。测试 `apps/gateway/test/me-home.spec.ts` 对这些边界有断言。

## 3. 样例目录与角色能力匹配

样例目录是网关内的**静态代码**（`apps/gateway/src/starter/catalog.ts` 的 `STARTER_SAMPLES`，
共 12 条）。每条包含 `id` / `title` / `prompt`（复制到工作区的第一句提示词）/ `category` /
`needsSecrets` / `requires`；`requires` 是只读检查有效能力的纯函数谓词（现有条目只依赖
`skills` / `mcpServers`，`catalog.ts` 另导出 `hasSkill` / `hasMcp` / `hasShell` 谓词供扩展）。

| id | 类别 | 标题 | 匹配条件（有效能力） | `needsSecrets` |
|---|---|---|---|---|
| `what-can-do` | `inspect` | 先让助手介绍能做什么 | 无条件（任何角色可见） | — |
| `ops-dev-logs` | `inspect` | 查看 dev 环境日志 | `mcpServers` 含 `enterprise-ops` | `deploy-env` |
| `ops-nacos-config` | `inspect` | 列出 Nacos 配置项 | `mcpServers` 含 `enterprise-ops` | `deploy-env` |
| `deploy-status` | `inspect` | 查看部署状态与最近发布 | `skills` 含 `enterprise-deploy` | `deploy-env` |
| `code-scan` | `test` | 按工单做上线前增量扫描 | `skills` 含 `enterprise-code-scan` | `gitlab-pat` |
| `gitlab-code-search` | `develop` | 查找仓库实现与最近提交 | `mcpServers` 含 `enterprise-gitlab` | `gitlab-pat` |
| `oag-ticket-release` | `develop` | 查询 OAG 工单上线内容 | `mcpServers` 含 `enterprise-oag` **或** `skills` 含 `enterprise-ticket` | `oag-pat` |
| `lifecycle-docs` | `docs` | 整理需求 / 方案文档 | `skills` 含 `enterprise-lifecycle` | — |
| `tencent-docs-summary` | `docs` | 总结腾讯文档要点 | `skills` 含 `tencent-docs` | — |
| `launch-merge-mail` | `collab` | 生成上线合并邮件草稿 | `skills` 含 `enterprise-launch-merge` | `oag-pat` |
| `tencent-meeting-today` | `collab` | 查看当天会议 | `skills` 含 `tencent-meeting-mcp` | `tencent-meeting-token` |
| `tencent-meeting-minutes` | `collab` | 获取最近会议智能纪要 | `skills` 含 `tencent-meeting-mcp` | `tencent-meeting-token` |

- **选择规则**（`selectStarterSamples`）：按能力过滤满足 `requires` 的条目（通用 `what-can-do`
  无条件保留），按固定类别顺序 `inspect → test → develop → docs → collab`、同类内按目录书写顺序
  排序，通用样例固定排第一，最后截断到 `limit = 6`（`STARTER_SAMPLE_LIMIT`）。因此同样的角色
  能力每次返回相同列表；返回值中的 `needsSecrets` 是副本。
- **凭据需求约束**：`needsSecrets` 只能使用「我的密钥」现有的 6 种 kind
  （`gitlab-pat`、`gitlab-ssh-key`、`oag-pat`、`mail-authcode`、`tencent-meeting-token`、
  `deploy-env`），由 `isStarterSecretKind` 与测试校验。当前目录只用到其中 `deploy-env`、
  `gitlab-pat`、`oag-pat`、`tencent-meeting-token`；`tencent-docs` 的凭据模式是租户内 OAuth，
  网关不管理，因此对应样例不声明 `needsSecrets`（见 [known-limits.md](known-limits.md) §14）。
- **管理员如何调整可见样例**：进入管理台「角色」页（`/roles`）编辑角色能力字段里的 `skills` /
  `mcpServers`（保存到 `role_capabilities`）。

  - 角色树继承照常生效：子角色未覆盖的字段沿用父角色，覆盖的数组整体替换；管理员改完后，
    用户的**下一次 `GET /api/me/home` 请求**立即反映新的能力标签与样例，无需改代码、无需发版、
    无需迁移。
  - 首页只读当前角色配置；容器内 skill / MCP 供给仍按既有机制在用户下次进入工作区（`ensure`）
    时按能力指纹同步或重建（见 [capability-matrix.md](capability-matrix.md) 与
    [known-limits.md](known-limits.md) §10），因此首页样例可能先于容器生效。
  - 展示层对未知 skill / MCP 名称回退显示原名，不会出现空白（映射在
    `apps/admin-ui/src/pages/home-catalog.ts`）。

## 4. `/home` 页面

页面实现：`apps/admin-ui/src/pages/HomePage.vue`（展示映射 `home-catalog.ts`，接口调用
`api.meHome()` / `api.listSecrets()`）。窄屏（≤760px）为单列布局。

- **顶部概览**：欢迎语 + 当前用户显示名 + 角色标签（角色名为空时显示「未分配角色」）+ 工作区
  状态徽标 + 主按钮「进入我的工作区」（新标签页打开 `/t/<username>/`，带
  `rel="noopener noreferrer"`，并提示首次打开约 10–30 秒）+「刷新」按钮。工作区状态文案：

  | `workspace.state` | 徽标文案 |
  |---|---|
  | `running` | 运行中 |
  | `starting` | 启动中 |
  | `error` | 上次启动未成功可重试 |
  | 其它已知状态或 `null` | 打开时自动启动 |

- **开始前准备**：三步清单——① 配置个人凭据（显示已配置 n/6，链接 `/secrets`）；
  ② 查看我的上下文（链接 `/my-context`）；③ 选一个样例任务（滚动到样例区）。
- **我的凭据**（只读元数据）：按 `SECRET_CARDS` 逐项显示标题、用途提示与「已配置 / 未配置」
  （加载失败时为「状态未知」）。数据**只来自 `GET /api/me/secrets` 的元数据**（`kind` /
  `configured` / `updatedAt`），页面**不接收也不渲染任何凭据值**。
  - 该请求与 `GET /api/me/home` 独立发起、独立错误态，互不阻塞。
  - 主密钥未配置导致凭据接口 503（`secrets_unavailable`）时，显示「凭据功能暂不可用（服务端
    未配置主密钥）」+「重试」+「去我的密钥查看」链接；其它失败显示通用提示并可重试；首页其余
    区块（状态、能力、样例、入口）仍正常显示。
  - 初始加载用骨架屏；请求带递增 token，迟到响应与组件卸载后的响应会被丢弃。
- **我能做什么**：能力标签（`skills` / `mcpServers` 中文映射、`shell` / `webAccess` 开关标签；
  无任何能力时提示联系管理员调整角色能力）+ 样例任务卡片：
  - 每张卡片展示类别中文标签、标题、完整提示词、`needsSecrets` 对应的凭据名称与状态
    （结合 `/api/me/secrets` 元数据标「已配置 / 未配置 / 状态未知」，未配置时提供「去配置」
    链接到 `/secrets`）。
  - 「复制提示词」按钮调用现有 `copyText(sample.prompt)`，成功显示「已复制，打开工作区后粘贴
    即可」，失败显示「复制失败，请手动复制提示词」。剪贴板写入保持在点击事件链内，异步后不
    打开新窗口，避免被弹窗拦截。
- **常用入口**：我的密钥 `/secrets`、我的上下文 `/my-context`、项目 `/projects`、组织 `/org`、
  知识库 `/kb`、安全 `/security`。
- **错误处理**：`GET /api/me/home` 失败时在顶部显示警告与「重试」，不隐藏凭据、常用入口等区块；
  重试成功后恢复。样例区的空态、空角色、空能力均有文案兜底。

## 5. `/t/` 冷启动 503 启动页

用户访问 `/t/<username>/` 而租户容器尚未可用时，网关（`apps/gateway/src/http/routes.tenant-proxy.ts`
的 `startingPage` / `sendStarting`）返回 **503** `text/html; charset=utf-8`，`cache-control: no-store`，
无 `Location` 重定向。页面保持：

- `<html lang="zh-CN">`、`<meta charset="utf-8">`、`<title>正在启动</title>`；
- `<meta http-equiv="refresh" content="2">`（每 2 秒自动刷新轮询，直到工作区就绪返回 200）；
- `<body data-tenant-state="__STATE__">`，状态值只允许在白名单
  `absent` / `created` / `starting` / `running` / `stopped` / `error` 内替换；
- 一行「返回我的首页」链接 `<a href="/home">返回我的首页</a>`（同源外层 nginx 会把 `/home`
  交给 admin-ui SPA）。

按状态展示的用户文案（不含任何容器 ID、IP、上游错误或日志细节）：

| `data-tenant-state` | 文案 |
|---|---|
| `starting` | 正在启动你的工作区，请稍候…（首次启动约需 10–30 秒） |
| `error` | 工作区启动未成功，请稍后重试；多次失败请联系管理员 |
| `absent` / `created` / `running` / `stopped` | 正在准备你的工作区，请稍候… |

未知状态（不在白名单内）会被清洗为 `error`，按 `error` 文案展示，且不回显原始状态字符串。
`ensure` 失败映射为 `error`，启动超时（`TenantStartTimeoutError`）按 `starting` 展示。

## 6. 与用量、上下文、凭据的关系

- **用量**：不新增专用埋点或指标。进入 `/home` 时 SPA 会发起 `GET /api/me/home` 与
  `GET /api/me/secrets`；这两个接口都属于 `/api/*`，在既有用量账本中归类为 `api` 路由类并按
  会话用户计入 HTTP 分钟桶（见 [usage.md](usage.md)）。`/home` 页面本身由 admin-ui nginx
  托管（SPA `try_files`），不经过网关，因此不产生网关侧页面请求记录。样例复制/点击不做埋点。
- **上下文**：首页只链接到 `/my-context`，不读写 Context Notes，也不会把样例提示词写入上下文；
  上下文的维护、合成与注入仍完全按 [context.md](context.md) 的 `AGENTS.md` 托管块机制进行。
- **凭据**：首页的凭据自检只调用现有 `GET /api/me/secrets` 元数据接口（不返回凭据值）；
  用户在 `/secrets` 保存或删除后，回到 `/home` 刷新即可看到已配置状态变化。主密钥缺失时该接口
  503，首页做降级展示而不阻塞其它区块（见 [known-limits.md](known-limits.md) §11）。
- **角色能力**：首页能力标签与样例实时读取角色解析结果；容器内实际工具面/skill 同步按
  [capability-matrix.md](capability-matrix.md) 的时机生效（角色变更在下次进入工作区时触发
  同步/重建，已有会话不热更新）。
- **工作区状态与进入工作区**：首页状态徽标来自只读 `statusFor`，不会因为打开首页而启动容器；
  点击「进入我的工作区」才走 `/t/<username>/` 的既有按需启动流程，冷启动期间展示上面的 503 启动页。

## 7. 已知限制

完整边界见 [known-limits.md](known-limits.md) §24，要点：

- **会话导出/分享未做**：首页不提供 dsh 会话结论的导出、分享或沉淀。
- **样例目录静态**：没有管理台编辑样例的界面；调整可见样例只能改角色能力；目录截断为 6 条，
  能力很多的角色只能看到靠前类别的样例。
- **工作区状态是 `tenant_state` 只读近似**：不 inspect Docker，可能滞后于容器真实状态；
  不提供用户自助重启/停止工作区，也不提供「我的用量」页或个人资料/SSO 自助绑定。
- **启动页 503 仍为轮询刷新**：依赖 2 秒 `<meta http-equiv="refresh">`，没有推送；启动页上的
  「返回我的首页」依赖外层 nginx 把 `/home` 交给 admin-ui。
- **无用户行为分析埋点**：不采集样例复制/点击等前端事件。

## 8. 测试与验证

- 网关：`apps/gateway/test/me-home.spec.ts`（契约、401/200、字段边界、能力继承、样例匹配与
  目录不变量、workspace 降级与不泄露）、`apps/gateway/test/tenant-proxy.spec.ts`（启动页文案、
  状态清洗、`/home` 链接、不泄露内部信息）。
- 管理台：`home-page.spec.ts`、`home-catalog` 映射、`api.spec.ts`、`login-redirect.spec.ts`、
  `ldap-login-page.spec.ts`、`router-guard.spec.ts`、`app-nav.spec.ts`、
  `change-password-page.spec.ts`。
- 专项 E2E：`scripts/dev/e2e-me-home.sh`（场景 S20，2026-12-15 dev 实跑 32/32 通过并输出
  `E2E_ALL_PASS`）；既有 `e2e-user-scenarios.sh` 回归 79/79 通过；见
  [e2e-user-scenarios.md](e2e-user-scenarios.md)。
- dev 部署、浏览器走查与 E2E 实跑记录见 [实施进度.md](../enterprise/实施进度.md) 的用户端章节
  （2026-12-15 已补记录）。
