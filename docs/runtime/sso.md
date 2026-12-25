# 单点登录（SSO / OIDC + LDAP·AD）

企业员工可以用现有的 OIDC 身份提供方（IdP，例如 Keycloak、Azure AD、Authing、企业自建 SSO）
或 AD / LDAP 目录账号登录 hundred-artisans；本地账号密码登录保持不变，管理员始终保留本地登录作为破窗通道。
实现范围、接口与安全属性见本文；当前**不支持**的能力见
[known-limits.md §22](known-limits.md#22-单点登录sso--oidc--ldapad-的边界)。

## 范围

| 支持 | 不支持（后续增量） |
|---|---|
| OIDC 授权码流程 + PKCE(S256) + state + nonce | SAML、企微/钉钉/飞书 |
| ID Token 验签（RS/PS/ES 系列，JWKS） | 组声明 → 角色映射、SCIM / HR 同步 |
| LDAP/AD simple bind（服务账号 + 用户 DN 二次绑定） | STARTTLS、SASL / GSSAPI / Kerberos、referral、分页 |
| LDAP 子树搜索 + RFC 4515 转义的用户过滤模板 | 已存在账号的邮箱/用户名自动关联 |
| 首次登录可选自动建号（只能分配非管理员角色） | IdP-initiated 登录、独立域名/白标 |
| 管理员在管理台维护多个身份源（OIDC / LDAP） | 密码回写目录 |
| 本地 TOTP 作为 LDAP 登录的第二步 | OIDC 与本地 TOTP 叠加为双因子（仍拒绝） |

LDAP 登录流程（浏览器视角）：

```text
登录页「用 <名称> 登录」→ /login/ldap/<slug>（本地表单页）
  → POST /api/auth/ldap/login {slug, username, password}
      服务账号绑定 → 按 userFilter 子树搜索 → 唯一结果 → 用用户 DN + 密码二次绑定
      → 本地账号解析/自动建号 → 会话 + CSRF（若本地账号启用 TOTP，返回 challenge）
  → （可选）POST /api/auth/ldap/login {slug, challengeToken, code|recoveryCode}
  → 落地（管理员 `/users`，普通用户 `/home` 或本人工作区深链等）
```

OIDC 流程（浏览器视角）：

```text
登录页「用 <名称> 登录」
  → GET /api/auth/sso/:slug/start         生成 state/verifier/nonce，写一次性 state 行
                                          与 HttpOnly state cookie，302 到 IdP
  → IdP 认证（账号密码/企业 SSO）
  → GET /api/auth/sso/:slug/callback      校验 state cookie + 服务端 state 行，
                                          换 code、验 ID Token、解析账号
  → 建会话（ha_session + ha_csrf），302 落地（管理员 `/users`，普通用户 `/home` 或本人工作区深链等）
```

失败一律 302 回 `/login?sso_error=<固定码>`（LDAP 表单页内直接显示固定中文文案），
不回显 IdP 的错误文本、code、token、state 或目录诊断。

## 数据模型（迁移 013 → 014 → 015）

`013-identity-providers.sql` 建立 OIDC 身份源；`014-identity-providers-ldap.sql` 重建
`identity_providers` 支持 `type='oidc'|'ldap'`（OIDC 列可空，新增 LDAP 连接/过滤/属性映射/CA 列；
按类型 CHECK 保证两种行不混字段）；`015-mfa-challenge-context.sql` 给 `mfa_challenges` 增加
`method`（`password`/`ldap`）与 `provider_id`，隔离本地登录与 LDAP 登录的第二步挑战。

| 表 | 用途 |
|---|---|
| `identity_providers` | 身份源配置：slug/名称/类型；OIDC 的 issuer/client id、AEAD 加密的 client secret；LDAP 的 url/baseDn/bindDn、AEAD 加密的绑定密码、userFilter、属性映射、CA；自动建号开关与默认角色、启停 |
| `user_identities` | 外部身份 ↔ 本地账号绑定：`(provider_id, subject)` 唯一，同一用户在同一身份源只绑一次；记录 email/display name/last_login_at |
| `sso_login_states` | 一次性登录 state：provider、PKCE verifier、nonce、服务端保存的落地路径、10 分钟过期、`consumed_at` 原子消费 |
| `mfa_challenges` | 两步验证挑战：token 哈希、用户、IP、过期；014 起带 `method`/`provider_id`，两入口不可互兑 |

迁移文件按顺序自动执行并先做迁移前快照（见 [migrations.md](migrations.md)）；014 的重建顺序
（先删子表、再删父表）在该文中有专门说明。过期 state 在每次发起登录时惰性清理，不跑后台任务。

OIDC client secret 用 `sha256(HA_SECRETS_KEY || 'hundred-artisans-sso-provider')` 派生的 AES-256-GCM
密钥加密，AAD 绑定 `oidc-provider:<id>`；LDAP 绑定密码使用独立领域标签派生的密钥，AAD 为
`ldap-provider:<id>`。与 MFA、Webhook 相同的领域分离方式，互不可解。secret 永不进入列表、详情、
审计、日志或错误响应。

## 配置

### 环境变量

```text
HA_SECRETS_KEY=                 # 复用主密钥；缺失时管理写入 503、SSO 发起不可用，本地登录不受影响
HA_SSO_ALLOW_HTTP=              # 默认 false（生产必须 https）；仅 dev/E2E 用 http mock IdP 时置 1
HA_LDAP_ALLOW_PLAINTEXT=        # 默认 false（生产必须 ldaps://）；仅内网/dev 用明文地址联调时置 1
```

`HA_SSO_ALLOW_HTTP=1` 只放宽 discovery/token/JWKS 端点的 http 校验，其它安全校验不变；
生产不要打开。`HA_LDAP_ALLOW_PLAINTEXT=1` 只让管理 API 接受 `ldap://` 地址，登录链路的
其余校验不变；没有「跳过证书校验」开关，自签/企业 CA 请用 CA PEM 字段。

### IdP 侧登记

在 IdP 为 hundred-artisans 建一个 OIDC 客户端，回调地址按实际入口填写：

```text
<网关公开基址>/api/auth/sso/<slug>/callback
```

- `<网关公开基址>` 与 `.env` 的 `TENANT_PUBLIC_BASE_URL` 一致（或直连端口下的实际地址）。
- `<slug>` 是管理台创建身份源时填的 slug（只能小写字母、数字、连字符）。
- scope 至少 `openid`；建议 `profile email`，用于自动建号的用户名与显示名。
- 认证方式支持 `client_secret_post`（默认）与 `client_secret_basic`，与 IdP 客户端配置一致。

### LDAP / AD 侧准备

在目录侧准备一个**只读服务账号**（或确认目录允许匿名搜索），并确认以下字段：

| 管理台字段 | 说明 | 典型 AD 值 |
|---|---|---|
| 目录地址 | `ldaps://host:636`；明文 `ldap://` 仅在开关放行时可用 | `ldaps://ad.example.com:636` |
| Base DN | 用户搜索起点，不能太大 | `dc=example,dc=com` |
| 服务账号 DN / 绑定密码 | 用于搜索；留空 = 匿名绑定（仅当目录允许匿名搜索） | `cn=svc-hundred-artisans,ou=service,dc=example,dc=com` |
| 用户过滤器 | 必须含 `{username}` 占位符；用户输入按 RFC 4515 转义 | `(sAMAccountName={username})` |
| 用户名 / 邮箱 / 显示名属性 | 映射到本地账号；邮箱与显示名可留空 | `sAMAccountName` / `mail` / `displayName` |
| CA 证书 | 自签或企业内 CA 的根证书（PEM，可含证书链），使用系统信任链时留空 | — |

目录账号登录时网关先做服务账号绑定，再按过滤器做子树搜索（sizeLimit 2）：0 条或 ≥2 条都按
「用户名或密码错误」拒绝（后者审计 `ambiguous`），唯一结果才用用户 DN + 用户密码做第二次绑定。
因此服务账号只需要**读 + 搜索**权限，不需要任何写权限。

### 管理台操作

「身份源」页（仅管理员）→ 新建身份源 → 选择类型：

1. **OIDC**：填 slug、名称、Issuer、Client ID、Client Secret，选择令牌认证方式与 scope；
2. **LDAP / AD**：填目录地址、Base DN、服务账号 DN 与绑定密码、用户过滤器、属性映射与 CA；
3. 按需开启「首次登录自动建号」并选择默认角色（只能是**非管理员**角色）；
4. 保存后点「测试」（OIDC 执行 discovery；LDAP 做服务账号绑定 + base DN 搜索），只显示固定结果；
5. 启用状态下，登录页出现「用 <名称> 登录」（LDAP 进入 `/login/ldap/<slug>` 表单页）。

其它动作：编辑（不含 secret；LDAP 改服务账号 DN 必须同时给新绑定密码）、轮换 secret
（OIDC「轮换密钥」/ LDAP「轮换绑定密码」，旧值立即失效）、停用（登录页隐藏入口，已绑定用户可改用
密码登录）、删除（有用户绑定返回 409，只能停用）。类型创建后不可修改。

### 审计

| 事件 | 触发 |
|---|---|
| `identity_provider.create` / `update` / `enable` / `disable` / `delete` | 管理操作；update 带前后快照（不含 secret）与 changed 列表 |
| `identity_provider.secret.rotate` | 轮换 OIDC client secret，只记 provider id |
| `identity_provider.bind_secret.rotate` | 轮换 LDAP 绑定密码，只记 provider id |
| `identity_provider.test` | 连通性测试，记录 ok 与固定错误码 |
| `auth.login` | 登录成功，detail 带 `method:'sso'` 或 `'ldap'`、providerId、identityId、autoProvisioned、mfa |
| `auth.login.failed` | 登录失败，detail 带 `method:'sso'` 或 `'ldap'`、providerId、固定 reason |
| `user.create` | 自动建号，detail 带 `via:'sso'` 或 `'ldap'`、providerId、roleId |

任何 code、token、state、nonce、密码、绑定密码、CA PEM、完整回调 URL 或 LDAP 过滤值都不进审计
detail；LDAP 失败时 target 只保留截断后的尝试用户名。

## 账号解析与落地规则

1. `user_identities(provider_id, subject)` 命中 → 该用户，刷新绑定上的 email/display name
   与 `last_login_at`。
2. 未命中且身份源开启自动建号 → 建本地账号：
   - 用户名取 `preferred_username`，没有则取 email 的本地部分；归一化为
     `^[a-z0-9][a-z0-9._-]*$`、最长 28 字符，冲突时追加 `-2`…（上限 32）；
   - 显示名取 `name`，没有则取 email；
   - `must_change_password=0`，密码列写入随机 32 字节的 argon2 哈希（本地密码登录不可用）；
   - 角色固定为该身份源的默认角色（保存时校验非管理员）；
   - 加入默认项目成员；审计 `user.create`（`via:'sso'`）。
3. 未命中且未开自动建号 → `/login?sso_error=sso_account_not_linked`（LDAP 表单页显示
   「该目录账号尚未关联本站账号」）。

LDAP 的 `subject` 优先级：16 字节 `objectGUID` 规范化为 UUID → 小写 `entryUUID` →
`dn:<搜索结果 DN>`；属性名大小写不敏感并去掉 `;binary` 选项，取第一个非空值。用户名取
`attrUsername`（AD 通常是 `sAMAccountName`），邮箱/显示名取对应属性；自动建号规则与 OIDC 相同
（随机本地密码、非管理员角色、加入默认项目、`via:'ldap'` 审计），不做邮箱/用户名自动关联。

落地顺序（OIDC 与密码登录一致；LDAP 的 MFA 行为见下）：

| 条件 | 落地 |
|---|---|
| 本地账号已绑定 TOTP（OIDC） | `/login?sso_error=sso_mfa_required`（提示改用密码 + 验证码；SSO 不会绕过 MFA） |
| 本地账号已绑定 TOTP（LDAP） | 返回 `{mfaRequired:true, challengeToken}`，表单页切第二步；验码后建会话 |
| 账号 `status != active` | `/login?sso_error=sso_account_disabled`（LDAP 页显示固定文案） |
| MFA 强制策略要求但未绑定 | `/mfa-setup`（受限会话，与密码登录相同） |
| `must_change_password=1`（既有本地账号被关联） | `/change-password` |
| 管理员 | `redirect ?? /users` |
| 普通用户 | 默认 `/home`；`redirect` 为本人工作区（`/t/<自己>` 或 `/t/<自己>/…`）时直达（裸 `/t/<自己>` 补尾斜杠）；`redirect` 为其它 `/t/` 路径时 `/home`；其它同源安全 `redirect` 原样保留 |

- 落地规则由网关 `ExternalAccountService.landingPath` 与管理台 `loginLanding` 保持一致。
  **OIDC 回调**把 `sanitizeRedirect` 校验过的 `redirect` 传给 `landingPath` 后直接 302；
  **LDAP** 登录/第二步验码的网关响应固定传 `redirectPath = null`（`ldap-service.ts`），故其
  `landingPath` 为默认落地（普通用户 `/home`、管理员 `/users`，改密/强制 MFA 门优先）；
  `redirect` 与本人工作区深链的保留由目录登录页 `LdapLoginPage.vue` 在前端用
  `loginLanding(route.query.redirect)` 按同一规则完成。

LDAP 第二步的挑战绑定 `method='ldap'` 与 `provider_id`，在 `/api/auth/mfa/verify`（只接受
`method='password'`）与 `/api/auth/ldap/login` 之间不可互兑；入口不匹配返回失败且
不消耗尝试次数。挑战一次性，过期即失效。

## 接口

公开（无需会话/CSRF）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/auth/sso/providers` | 登录页用，`{available, providers:[{slug,name,type}]}`；没有启用的可用项时 `available=false`（OIDC 需主密钥；LDAP 匿名目录不需要） |
| GET | `/api/auth/sso/:slug/start?redirect=` | 302 到 IdP；按 IP 限流 30 次/5 分钟；LDAP slug 一律 `sso_provider_not_found` |
| GET | `/api/auth/sso/:slug/callback?code&state` | 校验并建会话；同样按 IP 限流，state cookie 无论成败都清除 |
| POST | `/api/auth/ldap/login` | 第一步 `{slug, username, password}` 或第二步 `{slug, challengeToken, code 或 recoveryCode}`；IP 30 次/5 分钟 + 用户键 5 次/15 分钟 |

LDAP 登录错误映射（固定码，不回显目录诊断）：

| 情况 | HTTP | `error` |
|---|---|---|
| 身份源不存在/停用/类型不符 | 404 | `not_found` |
| 缺主密钥/连接/TLS/超时/服务绑定/base DN | 503 | `ldap_unavailable` |
| 空密码/0 条/用户绑定 49/歧义 | 401 | `invalid_credentials` |
| 本地未关联 / 账号停用 | 403 | `sso_account_not_linked` / `sso_account_disabled` |
| TOTP 码错误 / MFA 不可用 | 401 / 503 | `invalid_code` / `mfa_unavailable` |
| 请求体非法 | 400 | `invalid_request` |
| 达到用户键 / IP 限流 | 429 | `too_many_attempts` / `rate_limited`（带 `Retry-After`） |

管理（`/api/admin/**`，管理员 + CSRF）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/identity-providers` | 列表（无 secret；按类型返回 OIDC 或 LDAP 字段，LDAP 只给 `caConfigured`） |
| POST | `/api/admin/identity-providers` | 创建；`type` 缺省 `'oidc'`；OIDC 错误码 `invalid_slug/name/issuer/client_id/client_secret/token_auth_method/scopes/role`、`slug_taken`、`secrets_key_missing`；LDAP 另有 `invalid_ldap_url/base_dn/bind_dn/bind_secret/user_filter/attr/ca`、`ldap_plaintext_forbidden`、`invalid_type` |
| PATCH | `/api/admin/identity-providers/:id` | 局部更新；`type` 不可变；LDAP 改 `bindDn` 必须同时给 `bindSecret`，`bindDn:null` 清空绑定，`caPem:null` 清空 CA |
| POST | `/api/admin/identity-providers/:id/rotate-secret` | 轮换 OIDC client secret |
| POST | `/api/admin/identity-providers/:id/rotate-bind-secret` | 轮换 LDAP 绑定密码；匿名目录（`bindDn=null`）400 |
| POST | `/api/admin/identity-providers/:id/test` | OIDC discovery / LDAP 服务账号绑定 + base DN 搜索连通性（只回 host/baseDn 与固定错误码） |
| DELETE | `/api/admin/identity-providers/:id` | 无绑定 204；有绑定 409 `identity_provider_in_use` |

## 安全属性

- **PKCE(S256)**：每个 state 一条 code_verifier，回调时随换码提交；授权码被截获也无法单独换 token。
- **state 双提交 + 原子消费**：state 同时存在于服务端行与 HttpOnly `ha_sso_state` cookie
  （`path=/api/auth/sso`、`SameSite=Lax`、10 分钟），比对用常量时间；消费 SQL 为
  `update ... where consumed_at is null and expires_at > now`，重放/并发只有一次成功。
- **nonce**：授权请求写入，ID Token 的 `nonce` 必须相等。
- **ID Token 校验**：alg 白名单 RS256/384/512、PS256/384/512、ES256/384，拒绝 `none`/HS*；
  `kid` 查 JWKS，未知 kid 限频重取（60 秒冷却）；严格校验 `iss`（与配置完全相等）、`aud`
  含 client id、多 aud 时 `azp`=client id、`exp/iat/nbf`（60 秒偏差）、`sub` 非空。
- **开放重定向防护**：redirect 存在服务端 state 行里，只接受 `/` 开头且非 `//`，拒绝控制字符、
  反斜杠与任何 `..` 路径段；普通用户不会被送到他人工作区（他人 `/t/` 一律回 `/home`）。
- **发现与出站**：issuer 必须绝对 http(s)、无 userinfo；discovery 5 秒超时、响应上限 256KB、
  缓存 1 小时；token 端点 10 秒超时、响应上限 64KB；错误只映射固定码。
- **MFA 不被绕过**：OIDC 已绑定 TOTP 的账号拒绝 SSO 登录；LDAP 已绑定 TOTP 的账号必须完成第二步
  验码或恢复码，挑战绑定 method/provider 且一次性；强制绑定策略下两种 SSO 会话同样受限。
- **限流**：OIDC start/callback 匿名按 IP 30 次/5 分钟；LDAP 登录另有「provider+用户名+IP」
  5 次/15 分钟的绑定前计数，目录绑定成功立即清零；管理 API 在全局管理员限流之内。

LDAP 专项：

- **空密码不出网**：用户名或密码为空在本地直接拒绝，任何 socket 写入之前返回，避免 RFC 4513
  的「空密码 = 未认证绑定」被误当成匿名成功。
- **过滤注入**：过滤模板保存时预解析并要求含 `{username}`；运行时用户输入按 RFC 4515 转义
  （反斜杠、NUL、`(`、`)`、`*`）；只支持 equality、present、`&`/`|`/`!`。
- **多结果 fail closed**：0 条与 ≥2 条都按凭据错误拒绝；找到 DN 之后仍必须用用户密码完成
  二次绑定，搜索本身不产生登录。
- **TLS**：默认要求 `ldaps://` 且校验证书；自签/企业内 CA 用 CA PEM 字段（保存时即用
  `X509Certificate` 解析校验，避免「保存成功、登录时才失败」）；没有跳过校验的开关；
  明文 `ldap://` 只由 `HA_LDAP_ALLOW_PLAINTEXT` 放行，生产必须关闭。
- **目录诊断不回显**：LDAP resultCode、diagnosticMessage、DN、过滤值只映射为固定错误码，
  不进响应、审计或日志；连接/操作超时分别为 5s/8s，错误即销毁 socket。
- **账号锁定**：网关在绑定前按「用户名+IP」限流，降低把 AD 账号打到锁定阈值的概率；
  目录侧锁定阈值应不低于网关阈值（见 known-limits）。

## 排障

| 现象 | 排查 |
|---|---|
| 登录页没有 SSO 按钮 | 「身份源」列表是否启用；`GET /api/auth/sso/providers` 的 `available` 是否为 true（主密钥缺失会 false） |
| 点登录后回登录页并提示「企业登录暂不可用」 | 网关到 IdP 的 discovery 失败：网络/证书/issuer 拼写；管理台「测试」给固定错误码 |
| 提示「登录请求已失效」 | state 过期（>10 分钟）、浏览器拦截 state cookie、或回调地址 host 与发起时不一致；重新发起 |
| 提示「该企业账号尚未关联本站账号」 | 身份源未开自动建号且 `(provider, sub)` 没有绑定；由管理员建号后无法自助绑定 |
| 提示「账号已被停用」 | 本地账号 `status != active`；在「用户管理」启用 |
| 提示「该账号已启用两步验证…」 | 该本地账号已绑 TOTP；SSO 不叠加第二因子，请用密码 + 验证码，或先由管理员重置 MFA |
| 回调提示 `invalid_host`（400） | 请求 Host 头不可用；配置 `TENANT_PUBLIC_BASE_URL` 让回调地址固定 |
| IdP 报 redirect_uri 不匹配 | IdP 登记值与 `<公开基址>/api/auth/sso/<slug>/callback` 不完全一致 |
| `/login/ldap/<slug>` 提示「入口不存在或已停用」 | 身份源被停用/删除或类型不是 LDAP；在「身份源」页确认并刷新 |
| LDAP 登录提示「目录服务暂不可用」 | 网关到目录的网络/TLS/CA、服务账号 DN 或 Base DN 有问题；先在管理台点「测试」拿固定错误码 |
| 目录密码确定正确却提示「用户名或密码错误」 | 用户过滤器命中 0 条或 ≥2 条（歧义）；用同一过滤器与 Base DN 在目录侧验证只命中一个用户 |
| LDAP 改服务账号 DN 保存失败（`invalid_ldap_bind_secret`） | 改 DN 必须同时填写新的绑定密码；轮换密码可直接只填密码 |
| LDAP 登录频繁 429 | IP 键 30 次/5 分钟或用户键 5 次/15 分钟触发；等 `Retry-After` 后再试 |

## 回滚

OIDC 部分重新部署旧 `gateway` / `admin-ui` 即可：013 与 014/015 均为前进式迁移，旧网关忽略新表；
本地账号、MFA、会话与既有数据不受影响。SSO 用户仍可用本地密码登录的前提是管理员为它们设置过密码——
自动建号的账号密码不可知，回滚前应先确认管理员可以处理这些账号（例如重置密码）。

LDAP 有两点额外约束：

- **回滚镜像前先处理 LDAP 身份源**：旧版网关只认识 `type='oidc'`，遇到 LDAP 行会解析失败。
  先停用并删除 LDAP 身份源（或直接删除行），再回退镜像；否则恢复迁移前快照也会丢掉迁移后
  新建的 OIDC 身份源与登录绑定。
- 自动建号的目录账号没有可用本地密码；管理员需要给仍要保留的账号重置密码并考虑 TOTP 状态。
