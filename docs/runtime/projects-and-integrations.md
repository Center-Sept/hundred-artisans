# 多项目与企业集成（plan-02）

> 项目 = 成员分组 + 项目级非敏感集成配置 + 能力就绪视图。**每个用户仍然只有一个 workspace**；
> 项目配置不注入运行时，不改变容器命名、home 卷、密钥 AAD、模型 key 或知识库挂载。
> 实现入口：`apps/gateway/src/projects/`、`apps/gateway/src/integrations/`、
> `apps/gateway/src/http/routes.project-*.ts`、`apps/admin-ui/src/pages/projects/`；
> 数据迁移为 `apps/gateway/src/migrations/004-projects.sql`；端到端用例见
> `scripts/dev/e2e-projects.sh`（P01–P10）。

## 1. 能力与边界

本期提供：

- **项目分组**：管理员创建项目，把自己和成员纳入同一个管理分组；项目名称全局唯一。
- **项目角色**：`owner` 管理本项目成员与集成配置，`member` 只读；全局管理员（角色
  `kind=admin`）可管理全部项目。
- **企业系统集成配置**：按固定的 7 个系统登记非敏感配置（GitLab 组路径、OAG 项目 Key、
  Jenkins 作业前缀、企业域名等），并展示当前用户凭据、团队凭据覆盖与显式端点探测。
- **能力就绪视图**：按项目成员的角色汇总 skill / MCP / 工具面，并由 owner/admin 显式触发
  一次容器标签供给检查。
- **审计**：项目、成员与集成配置的写操作全部写审计（中文标签在管理页「审计」与 CSV 中一致）。

明确不包含：

- 项目**不是**运行时隔离边界：不按项目创建容器、网络或卷，也不按项目下发环境变量。
- 项目配置**不参与**角色能力解析与 dsh patch 生成，不会触发租户重建（见
  [capability-matrix.md](capability-matrix.md) §8）。
- 集成配置不是凭据仓库：任何 token/secret/password 都不能作为项目配置字段；凭据仍只存在
  `user_secrets` 中，按**用户**归属，不按项目共享。
- 端点探测与能力就绪都**不是健康检查**：前者是固定 URL 的连通性采样，后者是容器标签比对。

## 2. 数据模型（迁移 004，纯增量）

`004-projects.sql` 只新增三张表，不修改 `users` / `roles` / `tenant_state` / `user_secrets`：

| 表 | 关键列 | 说明 |
|---|---|---|
| `projects` | `id`、`name`（唯一，区分大小写）、`description`、`is_system`、`created_by`、`created_at`、`updated_at` | 项目本身；名称受 UNIQUE 约束，`is_system=1` 为系统默认项目。 |
| `project_members` | `project_id`、`user_id`、`role`（`owner` / `member`） | 复合主键，成员删除随项目或用户级联。 |
| `project_integrations` | `project_id`、`system_key`、`enabled`、`config_json`、`updated_by`、`updated_at` | 项目级非敏感配置；`system_key` 由应用层 registry 校验，不建 DB CHECK。 |

迁移同时：

- 插入系统默认项目「默认项目」（`is_system=1`）；
- 回填全部既有用户：全局管理员为 `owner`，其他用户为 `member`；
- 迁移后新建的普通用户在建号事务内自动加入默认项目（`member`）；`bootstrap-admin` 创建首个
  管理员时在同一事务内加入为 `owner`。不会出现「账号已建但不在任何项目」的中间态。

**兼容与回滚**：004 是纯增量迁移，旧版网关可以直接在新增表之上运行（忽略它们）；回滚只需
重新部署旧镜像，不需要回退数据，也不需要删除表。默认项目不可删除（409 `system_project`）。

## 3. 权限模型

| 操作 | 全局管理员 | 项目 owner | 项目 member | 非成员 |
|---|---|---|---|---|
| 查看项目列表/详情 | 全部项目 | 自己项目 | 自己项目 | 列表过滤，详情 404 |
| 创建 / 改名 / 删除项目 | ✅ | ❌（403） | ❌（403） | ❌（403） |
| 查看成员 | ✅ | ✅ | ✅ | 404 |
| 添加/改角色/移除成员 | ✅ | ✅ | ❌（403） | 404 |
| 查看/修改集成配置 | ✅ | ✅ | 只读 | 404 |
| 显式端点探测 | ✅ | ✅ | ❌（403） | 404 |
| 能力就绪概览 | ✅ | ✅ | ✅ | 404 |
| 显式供给检查 | ✅ | ✅ | ❌（403） | 404 |

不变量：

- **非成员一律 404**（不是 403），避免通过项目 id 枚举他人项目；非法项目 id 同样 404。
- 项目**最后一名 owner 不可降级或移除**（409 `last_owner`），全局管理员同样受约束。
- 项目名称去除首尾空白后 1–50 字符、不得含控制字符，受 `projects.name` 的 UNIQUE 约束保护
  （区分大小写；冲突 409 `name_taken`，非法 400 `invalid_name`）；描述最长 200 字符
  （非法 400 `invalid_request`）。
- 删除项目必须在请求体给 `{"confirm":"<项目名>"}`，不一致返回 400 `confirm_mismatch`。
- 项目写接口（`POST`/`PATCH`/`DELETE`/`PUT`）都经过路由级**双提交 CSRF** 校验；缺少
  `x-csrf-token` 返回 403 `csrf`。

## 4. API 一览

所有接口都在 `/api` 下，使用登录会话；写接口需要 CSRF 头。

| 方法与路径 | 最低权限 | 行为 |
|---|---|---|
| `GET /api/projects` | 登录 | 管理员看到全部项目；普通用户只看到自己所属项目。 |
| `POST /api/projects` | 全局管理员 | 创建项目，创建者自动成为 owner；201。 |
| `GET /api/projects/:projectId` | 项目成员 / admin | 项目详情（含 `canManageMembers` / `canManageIntegrations` / `canDelete`）。 |
| `PATCH /api/projects/:projectId` | 全局管理员 | 改名或改描述；至少提供一个字段。 |
| `DELETE /api/projects/:projectId` | 全局管理员 | 删除分组、成员关系与集成配置；不触碰用户与 workspace。 |
| `GET /api/projects/:projectId/members` | 项目成员 / admin | 成员列表（含全局角色是否 admin、账号状态）。 |
| `GET /api/projects/:projectId/member-candidates?q=` | owner / admin | 候选用户，仅返回 active 且未入组用户，最多 10 条（`q` 至少 2 字符）。 |
| `POST /api/projects/:projectId/members` | owner / admin | `{userId, role?}`，默认 `member`；201。 |
| `PATCH /api/projects/:projectId/members/:userId` | owner / admin | 改项目角色 `owner` / `member`。 |
| `DELETE /api/projects/:projectId/members/:userId` | owner / admin | 移除成员；204。 |
| `GET /api/projects/:projectId/integrations` | 项目成员 / admin | 7 个系统的四层状态；**只读数据库与探测缓存，绝不外呼**。 |
| `PUT /api/projects/:projectId/integrations/:systemKey` | owner / admin | `{enabled, config?}`；只接受 registry 白名单字段；省略 `config` 时保留已存草稿，显式 `{}` 才清空。 |
| `POST /api/projects/:projectId/integrations/:systemKey/probe` | owner / admin | 显式探测固定 URL，结果缓存 60s。 |
| `GET /api/projects/:projectId/capability-readiness` | 项目成员 / admin | 能力就绪概览；只读 SQLite，**不访问 Docker**。 |
| `POST /api/projects/:projectId/capability-readiness/check` | owner / admin | 显式供给检查；只读容器标签。 |

管理页路由：`/projects`（项目列表）与 `/projects/:projectId`（成员 / 集成 / 能力就绪页签）。

## 5. 七个固定企业系统

系统目录固定为 7 个，顺序即 UI 卡片顺序；新增系统需修改 registry 与共享常量，不在数据库里
自由扩展。项目配置只包含下表「配置字段」，且每个字段都有长度与格式校验。

| `systemKey` | 名称 | 分类 | 项目配置字段（全部非敏感） | 个人凭据（「我的密钥」） | 端点探测 |
|---|---|---|---|---|---|
| `gitlab` | GitLab | dev | `groupPath`（如 `enterprise/hundred-artisans`） | `gitlab-pat` 或 `gitlab-ssh-key` | `HA_PROBE_GITLAB_URL`（未配置则 `not_checked`） |
| `oag` | OAG | dev | `projectKey`（如 `ENTERPRISE`，大写字母/数字/下划线，≤10） | `oag-pat` | `HA_PROBE_OAG_URL`（未配置则 `not_checked`） |
| `jenkins` | Jenkins | dev | `jobPrefix`（如 `ENTERPRISE`） | 无 | `HA_PROBE_JENKINS_URL`（未配置则 `not_checked`） |
| `mail` | 企业邮箱 | office | `domain`（如 `mail.example.com`，小写域名） | `mail-authcode` | `HA_PROBE_MAIL_URL`（未配置则 `not_checked`） |
| `tencent-meeting` | 腾讯会议 | office | 无 | `tencent-meeting-token` | 固定 `https://meeting.tencent.com/` |
| `tencent-docs` | 腾讯文档 | office | 无 | 租户内 OAuth（网关不接触） | 固定 `https://docs.qq.com/` |
| `enterprise-ops` | enterprise-ops | ops | 无 | `deploy-env` | 无（`not_checked`） |

深链只由「固定 origin + 校验后的配置片段」拼成，不接收完整用户 URL：GitLab / Jenkins / 企业
分别读取 `HA_GITLAB_WEB_URL` / `HA_JENKINS_WEB_URL` / `HA_MAIL_WEB_URL`，
未配置时不给深链，不是错误。

## 6. 集成状态拆四层

`GET /api/projects/:id/integrations` 为每个系统返回一个视图，状态**不合并**成「健康」：

1. **项目配置**：`enabled`、`config`、`missingConfig`（必填但缺失/格式不符的字段 key）。
2. **我的凭据**：当前查看者自己的 `user_secrets` 元数据，状态 `configured` / `missing` /
   `not_applicable`（如 Jenkins）/ `tenant_oauth`（腾讯文档）；只返回是否配置与更新时间，
   **不解密、不返回值**。
3. **团队凭据覆盖**：仅项目 owner / 全局管理员可见；只给聚合人数
   `{configuredMembers, activeMembers}`，不暴露成员名单；member 得到 `null`。
4. **端点探测**：`not_checked` / `ok` / `http_error` / `timeout` / `unreachable`。
   - 只有 owner/admin 显式点击「检测连通性」才执行；
   - URL 只来自 registry（固定值）或部署侧 env，不接受用户输入；
   - 1.5s 超时、最多读 4 KiB、不跟随重定向、不带 Cookie/Authorization；
   - 结果缓存 60s，失败结果同样缓存；
   - **页面加载/GET 只读缓存，绝不自动外呼**；未探测过时固定返回 `not_checked`。

配置校验顺序：未知字段、非字符串、超长、控制字符、键名命中 `token|secret|password` 一律
400 `invalid_config`；业务格式不符同样 `invalid_config`；`enabled=true` 但必填字段缺失返回
400 `config_incomplete`。审计只记录 `projectId`、`systemKey`、`enabled` 与变更字段名
（`changedKeys`），**不记录配置值**。

## 7. 能力就绪

### 7.1 概览（`GET .../capability-readiness`）

- 只读 SQLite：按项目成员聚合其角色解析后的能力模板，**不访问 Docker**。
- 返回 `memberCount` / `activeMemberCount`、按角色分组的 `mcpServers` / `unsupportedMcpServers` /
  `skills` / `tools` / `sandboxMode` / `approvalPolicy` / `shell` / `webAccess` / `subagents`、
  各角色 `supplyCounts`、项目 `integrationCoverage`，以及 `tenantsAvailable`。
- `supplyCounts` 只来自最近一次显式检查的 30s 缓存；没有缓存时全为 0，概览本身不会触发检查。
  管理页在「有启用成员但四项计数全为 0」时显示「— / 未检查」，不会把无缓存误报成 0；
  没有启用成员时 0 是准确值。
- `tenantsAvailable=false` 表示当前网关未接租户运行时（无 Docker 驱动）；此时概览仍可用，
  显式检查会返回 `unknown` + `tenants_unavailable`。

### 7.2 显式供给检查（`POST .../capability-readiness/check`）

- 仅 owner / 全局管理员；只读容器标签 `hundred-artisans.skills` 与 `hundred-artisans.capabilities`，与当前
  角色解析结果比对；**不重建容器、不写 `tenant_state`、不写审计**。
- 30s 缓存（同一项目重复点击复用结果）、并发 4、最多检查 100 名 active 成员；超过时
  `truncated=true`。管理页在检查成功后立即重拉一次概览，使汇总与角色计数反映本次结果；
  概览 `GET` 自身仍不触发检查。
- 每名成员四态：`supplied`（标签与当前解析一致）、`stale`（容器在跑但标签不一致）、
  `not_running`（无容器或未运行）、`unknown`（无法解析角色或 inspect 失败，带固定 `reason`）。
- 返回体只有用户 id / 用户名 / 显示名 / 角色 / 供给状态，**不返回 containerId、容器 IP 或
  任何宿主细节**。
- 它**不是 MCP 进程健康检查**，也不判断端点连通性；MCP 进程是否可用仍以租户内实际调用为准。

## 8. 安全与审计

- **配置白名单**：`normalizeIntegrationConfig` 只接受 registry 声明的字段；unknown 字段与
  命中 `token|secret|password` 的键直接拒绝，凭据不可能经项目配置落库。
- **凭据边界**：网关只读 `user_secrets` 元数据（kind / updatedAt），不解密、不返回、不代填；
  凭据仍由「我的密钥」按用户维护，项目成员之间不共享凭据。
- **审计不含配置值**：`project.integration.update` 只记录系统 key、启用状态与变更字段名；
  审计层另有敏感键剔除。项目/成员事件的审计 kind：
  `project.create`、`project.update`、`project.delete`、`project.member.add`、
  `project.member.update`、`project.member.remove`、`project.integration.update`
  （管理页审计表与 CSV 导出均有中文标签）。
- **CSRF**：所有项目写接口都是双提交 CSRF；非成员在权限层先得到 404，不会触达写路径。
- **探测不可被滥用为端口扫描**：URL 固定或来自部署 env，API 不接收目标地址；探测不携带
  任何用户凭据。

## 9. 部署与回滚

- **无新增服务/端口，也没有新的必填环境变量**：项目与集成数据落在网关同一个 SQLite 卷；迁移 004 在网关
  启动时自动执行，无需手工建表。dev 部署的卷是 `hundred-artisans-plan02_hundred-artisans-data`。
- **出包**：只重发控制面两个镜像，不动租户运行时镜像，也不动 plan-01：

  ```bash
  IMAGES="gateway admin-ui" scripts/dev/ship-images.sh
  scripts/dev/deploy-gateway.sh
  ```

- **可选环境变量**（部署侧按需提供，未配置时对应系统 `not_checked`、无深链，不是故障）：

  ```text
  HA_PROBE_GITLAB_URL / HA_GITLAB_WEB_URL
  HA_PROBE_JENKINS_URL / HA_JENKINS_WEB_URL
  HA_PROBE_MAIL_URL / HA_MAIL_WEB_URL
  ```

- **能力就绪与租户驱动**：网关正常带 `DOCKER_PROXY_URL` 时才能执行显式供给检查；未接租户
  运行时（纯 API 部署）时 `tenantsAvailable=false`，检查返回 `unknown` / `tenants_unavailable`，
  其余功能不受影响。
- **回滚**：重新部署旧版 `gateway` / `admin-ui` 镜像即可。004 是纯增量迁移，旧网关忽略新表；
  数据卷保留，不需要回退数据。不要删除 `hundred-artisans-plan02_hundred-artisans-data`。
- **验证**：登录后管理页出现「项目」入口；`GET /api/projects` 至少返回「默认项目」；打开某项目
  的集成页签，未探测的系统显示 `not_checked`；点击探测只影响该系统缓存；能力就绪概览可打开，
  owner/admin 可执行供给检查。

## 10. E2E（P01–P10）

脚本：`scripts/dev/e2e-projects.sh`。与既有 E2E 一样经 JumpServer 在 dev 机执行，输出
`PASS/FAIL [Pxx] ...`，末尾 `SUMMARY total=... pass=... fails=N`，全部通过时打印
`E2E_ALL_PASS`。

```bash
# 默认走 36.241:18084（dev plan-02）
scripts/dev/e2e-projects.sh

# 覆盖入口 / 执行机 / 密码文件（与其它 E2E 一致）
BASE_URL=http://198.51.100.20:18084 HOST=198.51.100.10 \
  ADMIN_PW_FILE=~/.hundred-artisans-plan02-admin.pw scripts/dev/e2e-projects.sh
```

覆盖范围：

| 编号 | 场景 | 关键断言 |
|---|---|---|
| P01 | 默认项目 | 存在 `isSystem=true` 的「默认项目」；新用户自动入组为 member。 |
| P02 | 创建项目 | 管理员创建 201；重名 409 `name_taken`；空白/超长名称 400 `invalid_name`。 |
| P03 | 非管理员边界 | 测试用户首登改密；创建项目 403 `forbidden`。 |
| P04 | 成员管理 | owner/admin 添加、改角色、移除；重复添加 409；非成员访问 404；member 写集成/探测/供给检查 403；最后一名 owner 降级/移除 409。 |
| P05 | 集成配置校验 | 缺必填 `config_incomplete`；未知/敏感字段与格式错误 `invalid_config`；合法配置 200；审计不含配置值。 |
| P06 | GET 不外呼 | 7 个系统齐全；未探测系统 `probe.state=not_checked`、`checkedAt=null`。 |
| P07 | 显式探测 | 固定 URL 探测返回 `ok/http_error/timeout/unreachable` 之一；随后 GET 复用同一缓存状态。 |
| P08 | 能力就绪概览 | `GET` 200，返回项目 id、成员数与 `tenantsAvailable` 布尔值。 |
| P09 | 显式供给检查 | owner/admin `POST` 200；supply 仅为四态；响应不含 containerId / IP。 |
| P10 | 删除与清理 | 系统项目删除 409；确认名不符 400；正常删除 204 后 404；停用并删除测试用户，清理 E2E 项目。 |

约束：

- 只使用管理员账号与一个带随机后缀的临时测试用户；项目名含时间戳与随机后缀，避免冲突。
- 测试用户密码在 dev 机本地随机生成，不出现在命令行/日志；管理员密码文件用后 `shred`。
- 不写任何真实凭据；集成配置只用示例值（`enterprise/hundred-artisans`）。
- **不得与 `e2e-user-scenarios.sh` / `e2e-tenant.sh` / `e2e-capability-matrix.sh` 并发执行**：
  这些套件共用管理员会话与 dev 环境。本脚本会在 dev 机取 host 级 `flock` 并做并发预检，
  但跨套件串行仍需人工排队。
