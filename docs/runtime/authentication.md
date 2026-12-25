# 两步验证（TOTP）与登录会话管理

本文件说明 008 迁移引入的认证增强：每用户 TOTP 两步验证、恢复码、管理员强制绑定，
以及用户自助的登录会话管理。部署与密钥见 [deployment.md](deployment.md)，边界见
[known-limits.md](known-limits.md) §18。

## 概览

- **第二因子**：RFC 6238 TOTP（SHA-1、6 位、30 秒周期，接受前后各一个时间步的时钟偏差）。
  兼容 Google Authenticator、Microsoft Authenticator、1Password 等标准验证器。
- **恢复码**：确认绑定时一次性展示 **10 个**单次恢复码（`XXXXX-XXXXX`），库中只存 sha256。
- **强制绑定**：`HA_MFA_REQUIRED=admins|all` 时，尚未绑定的用户登录后只能进入绑定页，
  绑定完成前无法访问工作区或管理接口。
- **会话管理**：用户可在「安全」页查看自己的活跃会话（IP、客户端、最近活动、过期时间），
  吊销单个会话或「退出其他设备」。
- **可用前提**：复用个人凭据主密钥 `HA_SECRETS_KEY`（领域分离派生专用加密密钥）。
  主密钥缺失时 MFA 接口统一 **503 `mfa_unavailable`**，不做明文降级，其余功能不受影响。

## 配置

```bash
# .env（compose 透传到网关进程）
HA_MFA_REQUIRED=off   # off（默认）| admins | all
```

| 取值 | 含义 |
|---|---|
| `off` | 不强制；用户可在「安全」页自愿启用 |
| `admins` | `role_kind = admin` 的用户下次登录起必须绑定 |
| `all` | 所有用户下次登录起必须绑定 |

- 非法取值会让网关**拒绝启动**（`HA_MFA_REQUIRED must be one of off, admins, all`）。
- 强制策略只作用于**登录**：已经登录的会话不受影响，直到其过期或主动退出。
- 未配置 `HA_SECRETS_KEY` 时 `admins` / `all` 不生效（没有密钥就无法安全保存
  TOTP 密钥），登录仍只凭密码；`GET /api/auth/mfa` 返回 `available: false`。
- 变更只需重启网关：`docker compose up -d gateway`。

### 密钥与存储（008 迁移）

- **TOTP 密钥**：AES-256-GCM 加密后存 `user_mfa`（nonce/ciphertext/tag 三列），
  加密密钥 = `sha256(masterKey + 'DUMMY_PASSWORD_1')`（领域分离），AAD = `<userId>:mfa-totp`。
  明文只在「开始绑定」的响应里出现一次，之后任何接口、审计、日志都不返回。
- **重放防护**：`user_mfa.last_used_step` 记录已用时间步；同一验证码第二次提交一律拒绝。
  因此确认绑定所用的那一步不能再用于紧接着的登录。
- **恢复码**：`mfa_recovery_codes` 只存 sha256（大写、去横线归一化），`used_at` 标记一次性使用。
- **挑战票据**：`mfa_challenges` 只存 `sha256(token)`，TTL 5 分钟、最多 5 次尝试、
  绑定发起登录的客户端 IP、兑现后 `consumed_at` 作废。
- **受限会话**：`login_sessions.mfa_pending = 1` 的会话只能访问
  `/api/auth/me`、`/api/auth/logout`、`/api/auth/change-password` 与 `/api/auth/mfa/*`；
  租户 HTTP 反代与 WebSocket 升级都会拒绝它。绑定确认后同一会话立即解除限制。

## 登录流程

1. `POST /api/auth/login {username, password}`
   - 未启用 MFA（或本部署不可用）：与旧版一致，直接下发会话。
   - 已启用 MFA：密码正确但**不创建会话**，返回
     `{ mfaRequired: true, challengeToken, expiresAt }`（挑战 5 分钟有效）。
2. `POST /api/auth/mfa/verify {challengeToken, code}` 或 `{challengeToken, recoveryCode}`
   - 成功：创建会话、下发 CSRF Cookie，返回 `{ user }`；审计 `auth.login`（detail 记录
     `mfa: totp|recovery_code`）。
   - 失败：统一 **401 `invalid_code`**（错误码、过期、IP 不符、尝试耗尽都不区分，避免探测）；
     审计 `auth.login.failed`（reason `mfa_invalid`）。第 5 次失败后挑战被删除，必须重新登录。
3. 会话创建后：若该用户属于强制绑定范围且尚未绑定，登录响应为
   `{ user: { ..., mfaEnrollmentRequired: true } }`，会话是受限的（`mfa_pending`），
   管理台会强制跳到 `/mfa-setup`。

密码步骤的登录限速（按用户 + IP）与失败审计保持原有行为，MFA 挑战不绕过它。

## 登录后落地规则

本地密码登录页（`/login`）与目录登录页（`/login/ldap/:slug`）共用
`apps/admin-ui/src/navigation.ts` 的 `loginLanding(user, redirect)`，按以下顺序决定落地页：

| 顺序 / 条件 | 落地 |
|---|---|
| `mustChangePassword` | `/change-password` |
| `mfaEnrollmentRequired` | `/mfa-setup` |
| 管理员 | 同源安全 `redirect` ?? `/users` |
| 普通用户，无可用的 `redirect` | `/home` |
| 普通用户，`redirect` 指向**本人**工作区（`/t/<username>` 或 `/t/<username>/…`） | 整页进入该工作区路径（裸 `/t/<username>` 补尾斜杠） |
| 普通用户，`redirect` 指向其它 `/t/` 路径 | `/home`（绝不进入他人工作区） |
| 普通用户，其它同源 `redirect`（如 `/secrets`、`/my-context`、`/home`） | 保留该路径；管理台路由再由守卫送回 `/home` |

- 仅接受以 `/` 开头且不以 `//` 开头的同源路径；协议相对 URL、绝对 URL 与其它 scheme 一律丢弃。
- **路由守卫**：`requiresAdmin` 路由对 `isAdmin === false` 的已登录用户返回 `/home`；缺少
  `isAdmin` 字段（旧版网关响应）按管理员兼容。`/` 重定向 `/users`，普通用户经守卫落到 `/home`；
  匿名访问需要认证的路由转到 `/login?redirect=<原路径>`。
- **改密页**：改密成功后管理员进入 `/users`，普通用户进入 `/home`；`isAdmin` 缺失时进入
  `/users` 兼容旧版网关。
- **强制 MFA**：绑定完成后 `MfaSetupPage` 执行 `replace('/')`，经 `/` → `/users` 与守卫，
  管理员落 `/users`、普通用户落 `/home`。
- **外登（OIDC / LDAP）落地**：网关 `apps/gateway/src/sso/account.ts` 的
  `ExternalAccountService.landingPath` 与 admin-ui `navigation.ts` 的 `loginLanding` 采用同一规则（见 [sso.md](sso.md)）。
  OIDC 授权码回调由 `service.ts` 把已通过 `sanitizeRedirect` 校验的 `redirect` 传给
  `landingPath` 后直接 302：普通用户默认 `/home`、本人工作区深链直达、他人 `/t/` 落 `/home`、
  其它同源安全路径原样保留；管理员为 `redirect ?? /users`，改密/强制 MFA 门仍优先。LDAP
  登录/第二步验码的网关响应固定传 `redirectPath = null`（`ldap-service.ts`），因此响应的
  `landingPath` 只表达默认落地（普通用户 `/home`、管理员 `/users`，改密/强制 MFA 门优先）；
  目录登录页 `LdapLoginPage.vue` 在前端用 `loginLanding(route.query.redirect)` 按同一规则保留
  安全 `redirect` 与本人工作区深链。

用户首页 `/home` 的页面内容、`GET /api/me/home` 契约与启动页见
[user-home.md](user-home.md)。

## 接口

| 方法 | 路径 | 说明 | 主要错误 |
|---|---|---|---|
| GET | `/api/auth/mfa` | 状态：`available` / `enabled` / `confirmedAt` / `recoveryCodesRemaining` / `required` | — |
| POST | `/api/auth/mfa/enroll` | 开始绑定，返回 `{secret, otpauthUri}`（仅一次） | 409 `mfa_already_enabled`、503 `mfa_unavailable` |
| POST | `/api/auth/mfa/confirm` | `{code}` 确认绑定，返回 10 个恢复码（仅一次） | 400 `invalid_code`、409 `mfa_not_enrolled` |
| POST | `/api/auth/mfa/disable` | `{password, code}`（TOTP 或恢复码）停用 | 401 `invalid_credentials`、400 `invalid_code` |
| POST | `/api/auth/mfa/verify` | 第二步登录（公开路由） | 400 `invalid_request`、401 `invalid_code`、503 `mfa_unavailable` |
| GET | `/api/auth/sessions` | 当前用户的活跃会话列表（`current` 标记本会话） | — |
| DELETE | `/api/auth/sessions/:id` | 吊销指定会话 | 404 `session_not_found` |
| DELETE | `/api/auth/sessions` | 吊销除当前外的全部会话，返回 `{revoked}` | — |

- 所有写方法要求双提交 CSRF（Cookie `ha_csrf` + 请求头 `x-csrf-token`），缺失返回 403 `csrf`。
- 会话 ID 是对外的短标识，不是会话令牌；接口不返回令牌本身。
- 修改密码会吊销该用户全部会话（含调用方）并重发新会话；`mfa_pending` 状态会保留。

## 管理台

| 页面 | 路径 | 作用 |
|---|---|---|
| 登录页第二步 | `/login` | 密码通过后输入 6 位验证码，或切换为恢复码；返回上一步不消耗挑战 |
| 强制绑定页 | `/mfa-setup` | 仅受限会话可进；绑定成功后进入管理台。导航隐藏（无退出入口之外的外壳） |
| 安全页 | `/security` | 两步验证状态/启用/停用、恢复码剩余数警告、会话列表与吊销；导航「安全」 |

绑定组件（登录后自愿启用与强制绑定页共用）：展示分组密钥与 `otpauth://` 链接（均可复制）
→ 输入验证器验证码确认 → **一次性**展示 10 个恢复码；用户必须点「我已保存恢复码，完成设置」
才离开，避免恢复码未被保存即丢失。恢复码不会再次展示；用完或丢失只能停用后重新绑定
（需要密码 + 一个仍有效的验证码/恢复码），或由管理员破窗重置。

## 破窗运维（CLI）

用户丢失验证器且恢复码用完时，在网关容器内执行（输出不含任何密钥或验证码）：

```bash
# 只读状态：是否启用、确认时间、剩余恢复码、活跃会话数
docker exec hundred-artisans-plan02-gateway node /app/dist/cli/mfa.js status <username>

# 重置：删除 TOTP 密钥与恢复码，并吊销该用户全部会话；审计 auth.mfa.reset
docker exec hundred-artisans-plan02-gateway node /app/dist/cli/mfa.js reset <username> --yes-really
```

重置后：若部署为 `off`，用户下次只凭密码登录并可重新绑定；若为 `admins`/`all`，
下次登录进入强制绑定流程。CLI 读取容器内 `DB_PATH`、`HA_AUDIT_HMAC_KEY` /
`HA_SECRETS_KEY`（与网关切一致，仅用于校验链）。

## 审计

| 事件 | 触发 |
|---|---|
| `auth.login` | 成功登录；`detail.mfa = totp / recovery_code / none / enrollment_pending` |
| `auth.login.failed` | 密码失败或 MFA 校验失败（`reason` 区分） |
| `auth.mfa.enroll` | 生成待确认绑定 |
| `auth.mfa.confirm` | 确认绑定（记录恢复码数量） |
| `auth.mfa.disable` | 用户自助停用 |
| `auth.mfa.reset` | CLI 破窗重置（actor 为空，target 为用户名） |
| `auth.session.revoke` | 吊销单个（`scope: one`）或退出其他设备（`scope: others`） |

审计 detail 从不记录 TOTP 密钥、验证码、恢复码或挑战票据；正文按审计策略截断与脱敏。

## 部署与升级

- 008 迁移在网关启动时自动执行（`schema_migrations` 记录版本），纯增量：旧网关仍可在
  新表/新列之上运行，回滚镜像不会破坏数据。
- 备份：`user_mfa`、`mfa_recovery_codes`、`mfa_challenges` 与 `login_sessions` 都在
  SQLite（`hundred-artisans-data` 卷）内，随 [backup-restore.md](backup-restore.md) 一起备份。
  **`HA_SECRETS_KEY` 必须单独妥善保管**：恢复数据库但丢失主密钥时，所有 TOTP 密钥
  都无法解密，只能对每个用户执行 `mfa reset` 重新绑定。
- 启用强制策略前建议：先确认主密钥已配置且备份在册 → 在管理台自愿绑定验证一次 →
  再设 `HA_MFA_REQUIRED=admins` 并重启网关 → 用管理员账号走一次完整登录。
