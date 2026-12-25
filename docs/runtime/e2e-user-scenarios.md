# hundred-artisans 使用人场景 E2E 用例（plan-02）

> 执行脚本：`scripts/dev/e2e-user-scenarios.sh`（在 34.192 上走 36.241:18084 的真实链路）。
> 每个用例独立判定，输出 `PASS/FAIL [Sxx] …`，末尾汇总 `total/fails`。不打印任何密码。

## 用例总览

| 编号 | 使用人场景 | 前置/步骤 | 期望 | 自动化断言 |
|------|-----------|----------|------|-----------|
| S01 | 未登录访客 | 打开登录页；直接访问 `/t/<他人>/`、`/api/admin/*` | 登录页 200；工作区与管理接口被拦（302/401/403） | HTTP 状态码 |
| S02 | 管理员登录 | 输入账号密码 | 200，返回用户信息并下发 CSRF token | 状态码 + cookie |
| S03 | 管理员开通账号 | 找到「开发」角色；创建/校正测试用户并重置密码 | 201 或 409；重置 204 | API 返回 |
| S04 | 新用户首登 | 用初始密码登录 | 200 且 mustChangePassword=true；改密后变 false；新密码可再登录 | API 返回 |
| S05 | 进入我的工作区 | 首次访问 `/t/<me>/` | 先 503 启动页，冷启动后 200；容器 Running | 轮询 + docker inspect |
| S06 | 共享知识库 | 进入容器看 `/home/artisan/knowledge` | 只读挂载存在、标签有指纹、能读说明、写操作失败 | docker inspect/exec |
| S07 | 角色技能 | 查看 `$DSH_HOME/skills` 与 `~/workspace/enterprise/.claude/skills` | 两套布局**恰好** `enterprise-code-scan` / `enterprise-deploy` / `enterprise-lifecycle` / `tencent-docs` / `tencent-meeting-mcp`（多一个少一个都失败）；容器标签 `hundred-artisans.skills` = 排序逗号串 | 目录逐项比对 + docker inspect |
| S08 | 个人密钥 | 保存 GitLab PAT → 查看元数据 → 删除 | 204；元数据 configured=true；容器内 `.git-credentials` 出现/移除 git.example.com 行 | API + docker exec |
| S09 | GitLab MCP | 查看角色 patch 与进程 | patch 含 `mcp-enterprise-gitlab`；MCP 进程在线（按需启动不判失败） | docker exec |
| S10 | 越权 | 管理员进他人工作区；用户进管理员工作区/管理接口 | 均 403 | HTTP 状态码 |
| S11 | 数据与自愈 | 在 home 写文件 → 管理员停止租户 → 再访问 | 容器停止；再访问自动拉起 200；文件仍在；知识库仍在 | docker + HTTP |
| S12 | 退出登录 | 调 `/api/auth/logout` 后访问工作区 | 204；之后工作区被拒 | HTTP 状态码 |
| S13 | 账号停用/启用 | 管理员停用 → 用户登录 → 启用 → 登录 | 停用后容器停止、登录 403；启用后登录 200、工作区 200 | API + docker |
| S14 | 管理台日常 | 用户/租户/角色列表、审计 | 全部 200；审计事件非空 | API |
| S15 | 模型可用性 | 查看容器环境与 dsh 启动参数 | 模型 patch 已下发；dsh 以 `--patch team-model.patch` 启动 | docker inspect/exec |
| S16 | 两人并发 | 管理员与测试用户同时进入工作区 | 两者均 200；租户网络 IP 不同 | HTTP + docker |
| S17 | 角色 MCP 与 patch 结构 | 解码角色 patch；在容器内对两个 MCP 脚本发 `tools/list` | patch 声明三项 MCP（`enterprise-gitlab` / `enterprise-oag` / `enterprise-ops`）；`enterprise-ops` 有 `enterprise_log_tid` 无 `enterprise_deploy`；`enterprise-oag` 有 `oag_issue`；`enterprise-gitlab` 仅 patch 声明（进程按需启动，不单独断言）；patch 含 `sandbox-policy`（workspace-write + workspaceRoot）、`approval`（ask）、`ui-agent-preset` 与四个 plugin-manager 行被禁用、`ui-permission` 未被禁用 | docker exec |
| S18 | OAG 个人凭据 | 保存 OAG PAT → 查看 `~/.oag-token` → 删除 | 204；文件内容一致；删除后清除 | API + docker exec |
| S19 | enterprise-ops 功能面 | 在容器内调用无需个人凭据的只读工具：内置探活、知识库检索、部署地图 | 探活有可达项；检索有命中；地图含 34.192 | docker exec |
| S20 | 用户首页与上手引导 | 匿名访问 `/api/me/home`；管理员与测试用户分别登录读取首页契约；访问 `/t/<test_user>/`；核对凭据接口 | 匿名 401；登录用户 200 且角色/能力/样例（≤6、含通用样例）符合契约、`workspace` 无 `containerId`；工作区状态转为 `running`/`starting`；`/api/me/secrets` 仅元数据 | 见「用户首页专项 E2E」（`scripts/dev/e2e-me-home.sh`） |

## 用户首页专项 E2E

- 执行脚本：`scripts/dev/e2e-me-home.sh`（已交付；沿用 JumpServer
  heredoc 模式，经 34.192 走 36.241:18084 的真实链路；与其它 E2E 套件一样**不得并发**执行，
  不打印密钥/口令）。
- 场景 S20 断言：
  - 匿名 `GET /api/me/home` → 401；
  - 管理员登录后 `GET /api/me/home` → 200，`role` / `capabilities` / `workspace` / `samples`
    字段齐全；
  - 测试用户登录后 `GET /api/me/home` → 200：返回角色名、能力数组、≤6 条样例（含通用样例
    `what-can-do` 且 `needsSecrets` 合法）、`workspace` 为 `null` 或 `{state,lastActiveAt}`
    且响应不含 `containerId` / 凭据值；
  - 访问 `/t/<test_user>/` 后 `workspace.state` 变为 `running` / `starting`；
  - `GET /api/me/secrets` 仍只返回元数据（无 `value` 字段）；
  - 脚本末尾输出 `E2E_ALL_PASS` 视为通过。
- 状态：脚本与断言已交付（`scripts/dev/e2e-me-home.sh`）；本地语法/静态检查与回归已完成
  （gateway 1003/1003、admin-ui 467/467、shared build/typecheck、`scripts/check-compose.test.sh`）。
  2026-12-15 dev 实跑：gateway/admin-ui 镜像发布后，`e2e-me-home.sh` 32/32 通过并输出
  `E2E_ALL_PASS`；既有 `e2e-user-scenarios.sh` 回归 79/79 通过（登录/改密/工作区入口断言基线
  不变）。dev 部署、浏览器走查与完整记录见 [实施进度.md](../enterprise/实施进度.md)。

## 公共知识库专项 E2E

- 执行脚本：`scripts/dev/e2e-kb.sh`（同样经 JumpServer 在 34.192 上走 36.241:18084），
  当前 102 条断言（K00–K06）：环境自检、租户文章发布与成员可见、项目/群组/用户三层
  非成员 404 与管理 403、群组向下广播与祖先 manager 覆盖、中文搜索与归档、Markdown
  渲染消毒（`<script>` 被清除、无 `href="javascript:`、加粗保留）、导入器 dry-run 不落库、
  敏感文件只报类型不泄露值、重复导入幂等。
- 脚本会在 dev 创建临时用户/项目/组织单元并在结束时尽力清理；文章统一归档。
  它同样创建管理员会话与临时账号，**不得与其它 E2E 套件并发**。
- 用例细节与四层权限语义见 [knowledge-base.md](knowledge-base.md)。

## 单点登录专项 E2E

- 执行脚本：`scripts/dev/e2e-sso.sh`（同样经 JumpServer 在 34.192 上走 36.241:18084），
  当前 102 条断言（S00–S11）：环境自检、在网关容器内启动 mock OIDC（随机端口，仅监听
  127.0.0.1）、创建身份源（列表/轮换不回显 secret、审计无 secret 字段、连通性测试）、
  匿名 provider 列表、完整授权码流程（start → authorize → callback → 会话 →
  `/api/auth/me`，自动建号角色正确、二次登录复用账号、重放被拒）、关闭自动建号时拒绝、
  state 缺 cookie/篡改拒绝、停用后 start 404 且列表隐藏、非管理员 403 与缺 CSRF 403、
  有绑定身份源删除 409、停用用户拒绝、审计核对与清理。
- 前置要求 dev 的网关容器带 `HA_SSO_ALLOW_HTTP=1`（mock IdP 是 http）；
  `deploy-gateway.sh` 用同名环境变量控制是否写入 compose `.env`，脚本本身不改配置。
  它在 dev 创建临时身份源/用户，验证后删除。
- mock 通过 `scripts/dev/tools/mock-oidc-server.mjs` 提供；运行时镜像没有 curl，
  `scripts/dev/tools/mock-oidc-drive.mjs` 在容器内用 Node fetch 驱动 authorize/_config。
- 与其它 E2E 套件一样**不得并发**执行（登录会话与容器操作共享同一网关）。

## LDAP / AD 专项 E2E

- 执行脚本：`scripts/dev/e2e-ldap.sh`（同样经 JumpServer 在 34.192 上走 36.241:18084），
  当前 140 条断言（L00–L13）：环境自检（迁移头 015、LDAP 列、明文开关）、在网关容器内启动
  mock LDAP（明文 + TLS + 控制口，随机端口）、身份源创建/列表/轮换/停用与审计无 secret、
  连通性测试、自动建号（objectGUID 规范化 subject、非管理员角色）、二次登录复用、错误密码
  5 次后 429 + Retry-After、空密码本地拒绝且不出网、搜索结果歧义 fail closed、未开自动建号
  403、停用用户 403、LDAP 密码 + 本地 TOTP 两步（跨入口挑战不可兑换、挑战一次性）、
  LDAPS 自签证书 + CA 校验与错误 CA 503、清理与审计敏感值扫描。
- 前置要求 dev 网关容器带 `HA_LDAP_ALLOW_PLAINTEXT=1`（mock 目录是明文）；
  它在 dev 创建临时身份源/用户，验证后删除；mock 通过
  `scripts/dev/tools/mock-ldap-server.mjs` 提供、`mock-ldap-drive.mjs` 在容器内驱动，
  TOTP 取码用 `scripts/dev/tools/totp-code.mjs`（容器内执行，密钥走 stdin）。
- 网关对 LDAP 登录有「按 IP 30 次/5 分钟」滑动窗口，本套件单轮约 20 次 LDAP 登录；
  同一出口 IP 连续两轮需间隔 5 分钟以上，否则后半段会被 429 误伤（不是功能缺陷）。
- 与其它 E2E 套件一样**不得并发**执行。

## 与能力矩阵验证的关系

- 能力字段 → dsh patch/指纹的完整说明见 [capability-matrix.md](capability-matrix.md)；矩阵的本地契约与
  远端 CM00–CM08 由 `scripts/dev/verify-capability-matrix.sh`（`--list` / `--local` / `--remote` / `--all`）
  统一驱动。本脚本的 S07/S17 只覆盖「开发角色」的落点，不能替代矩阵套件。
- **远端串行约束**：`e2e-capability-matrix.sh`（矩阵套件）与本脚本（用户场景套件）都经
  JumpServer 在 34.192 上操作同一网关、登录/轮换管理员会话并创建/重建租户容器，**不得并发执行**；
  两者请排队运行。矩阵套件自带宿主机级 `flock` 与并发预检，但本脚本没有跨套件锁，并发会互相顶掉
  管理员会话或误判容器状态。同样不要与 `e2e-tenant.sh` 并发。

## 说明与边界

- 用例只使用一个专用测试账号 `e2e-kb`（角色「开发」）和管理员账号；不改动真实用户数据。
- 所有写方法（含无 body 的 `DELETE` / `POST`）都带 `x-csrf-token`；缺这个头会被网关 403，
  属于预期的双提交 CSRF 防护，不是接口缺陷。
- S08 用的 GitLab PAT 是明显的假值，只验证「保存 → 落地到容器 `.git-credentials` → 删除」链路，结束即删除。
- S09/S15 的“进程参数”检查在 dsh 版本变化时可能不适用：脚本输出 `INFO` 而不是 `FAIL`，
  避免把实现细节当成用户可见故障。
- S13 结束时会重新启用测试账号，可重复执行；测试账号的 home 卷保留。
- 密码只在远端 0700 暂存目录出现，脚本用后 `shred`；日志中不出现明文。
- 与 `e2e-tenant.sh` 的关系：后者验证生命周期特性（改密守卫、空闲回收、停用），
  本脚本覆盖使用人视角的完整功能面；两者可先后叠加执行，但**不得并发**（见上节串行约束）。
