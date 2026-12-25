# 角色能力矩阵（plan-02 租户运行时）

> 本文回答三个问题：`CapabilityTemplate` 的每个字段最终落在 dsh 的哪一行/哪个机制上、运行时
> 实际能看到什么、用什么验证。字段的**不生效边界**与租户内 MCP 细节见
> [known-limits.md](known-limits.md)；使用人视角的远端用例见
> [e2e-user-scenarios.md](e2e-user-scenarios.md)。

## 1. 链路总览

```text
角色树（RoleWithCapabilities，parentId 链）
  → resolveCapabilities：最近祖先优先、数组整体替换
  → CapabilityTemplate（11 个字段）
      ├─ buildRolePatch → dsh --patch YAML（role-<roleId> preset + host 行）
      │    → 容器环境 HA_ROLE_PATCH_B64 + 标签 hundred-artisans.capabilities（sha256[:16]）
      └─ skills 不生成 patch：
           HA_SKILLS（排序逗号串）+ 标签 hundred-artisans.skills
           → 入口脚本 sync-skills.sh → 两套 skill 布局 + toolkit
```

实现位置：

| 环节 | 文件 |
|---|---|
| 能力继承/合并 | `packages/shared/src/roles.ts`（`resolveCapabilities`） |
| 能力 → dsh patch | `apps/gateway/src/runtime/role-patch.ts`（`buildRolePatch`） |
| 指纹与容器创建 | `apps/gateway/src/runtime/docker-runtime.ts` |
| 重建判定 | `apps/gateway/src/runtime/tenant-service.ts` |
| 容器内 skill/toolkit 安装 | `apps/runtime/sync-skills.sh` |

## 2. 能力矩阵总览

验证层记号：

- **L**：`--local` 单测（`packages/shared/test/capability-matrix.spec.ts`、
  `apps/gateway/test/role-capability-matrix.spec.ts`、`tenant-service.spec.ts`、`runtime-docker.spec.ts`）；
- **D**：U4 真实 dsh 解析（`scripts/dev/verify-role-patch-dump.sh`，`DUMP_ALL_PASS`）；
- **R**：远端 `scripts/dev/e2e-capability-matrix.sh` 的 CM00–CM08。

| `CapabilityTemplate` 字段 | 生成的 dsh patch 行 / 机制 | 运行时效果 | 只读角色特例 | 验证层 |
|---|---|---|---|---|
| `sandboxMode` | `- id: sandbox-policy` → `config.mode`，并**重述** `workspaceRoot: "/home/artisan/workspace"` | 新会话默认沙箱模式（`read-only` / `workspace-write` / `danger-full-access`） | `read-only` 时审批强制 `never`（见下行） | L、D（read-only-auditor / developer）、R CM01/CM03/CM04 |
| `approvalPolicy` | `- id: approval` → `config.policy`；未声明时回落 `ask` | 需要审批的动作走 `ask`（租户本人批准）或 `never`；不是独立审批服务 | **强制 `never`**，不信任模板里的 `ask`，避免自助升权 | L、D、R CM01/CM03/CM04 |
| `shell` | 角色 preset 挂 `@deepseek-ai/dsh-tool-bash`（`shell: true` **或** `tools` 含 `bash`） | 提供 bash 工具 | 不挂载 | L、D、R CM03（无）/CM04（有） |
| `tools` | `- id: tool-fs` → `read` / `readImage` / `write` / `edit`；`grep` 或 `glob` → `- id: tool-fs-search`；`bash` → tool-bash | 文件读写/检索工具面；`applyPatch` 固定 `false`（模板无对应字段） | 只读角色默认 `read`，`write`/`edit` 为 false | L、D、R CM03/CM04 |
| `webAccess` | `- id: tool-web`（`@deepseek-ai/dsh-tool-web`） | 提供 web_fetch / web_search | 不挂载 | L、D（product-writer）、R CM04 |
| `subagents` | `- id: delegation` 组（subagent / subagent_fork / workflow-ptc 等） | 提供子代理与 workflow 工具 | 不挂载 | L、D、R CM03（无）/CM04（有） |
| `pluginInstall` | 非 `true` 时禁用 `plugin-manager` / `tool-plugin-manager` / `ui-plugin-manager` / `ui-settings-plugins` | 用户不能在 UI 安装/管理插件；`true` 时保持默认启用 | 通常为 false（同左） | L、D、R CM04 |
| `skills` | 不生成 patch：`HA_SKILLS`（去重排序逗号串）+ 标签 `hundred-artisans.skills`；`sync-skills.sh` 写入 `$DSH_HOME/skills` 与 `~/workspace/enterprise/.claude/skills`，并记录托管清单 | 角色拿到指定 skill（镜像内置 5 个 enterprise 系 + `tencent-docs` / `tencent-meeting-mcp`，见 [tencent-skills.md](tencent-skills.md)）；含 `enterprise-deploy` / `enterprise-ticket` / `enterprise-launch-merge` 时额外安装 toolkit | 无特例；只读角色的工具面仍由 `shell` / `tools` 决定，toolkit 门槛只看上述三个 skill | L（继承）、`apps/runtime/test-skills.sh`、R CM03–CM06 |
| `mcpServers` | host 顶层插入 `@deepseek-ai/dsh-mcp-client` 行，按固定顺序 `enterprise-gitlab` → `enterprise-oag` → `enterprise-ops`，去重 | 三个 server 的注入见 §4 与 known-limits §12；不支持的 server 名忽略并告警 | 通常为空（无 MCP 行） | L、D、R CM00（种子有效能力）/CM03（无）/CM04（三个+顺序）/CM07 |
| `networkEgress` | **无** dsh 对应能力；有值时网关写一条固定告警 | 不生效（出网仍是宿主共享路径） | 同左 | L 仅验证继承/合并；不验证运行时效果 |
| `approvalRules` | **无** dsh 对应能力；有值时网关写一条固定告警 | 不生效（没有审批服务） | 同左 | L 仅验证继承/合并；不验证运行时效果 |

固定 UI 行为（与字段无关，所有生成 patch 的角色一致）：

- `- id: ui-agent-preset` 始终 `disabled: true`，并禁用内置 `preset-standard` / `preset-minimal` /
  `preset-ptc` / `preset-cordis`，防止用户从 Web UI 切回全工具预设；
- `ui-permission`（权限预设选择器）**只对 `read-only` 关闭**；非只读角色保留，用户可在 UI 里
  把后续会话切到「完全权限」或用 `/permission` 切换。这是有意的自助选择，不是角色默认值。

## 3. 明确不生效的字段

| 字段 | 现状 | 依据 |
|---|---|---|
| `networkEgress` | 只参与解析/继承；没有按角色的出网白名单、出网代理或网络层实现 | known-limits §1 |
| `approvalRules` | 只参与解析/继承；没有「登记 → 阻塞 → 审批人批准 → 放行」的审批服务 | known-limits §4 |

网关首次遇到这两个字段有值时写一条固定告警（不含字段值）：

```text
gateway: role capability fields networkEgress/approvalRules are not enforced yet (capability_fields_unmapped)
```

`mcpServers` 中不在 `enterprise-gitlab` / `enterprise-oag` / `enterprise-ops` 之列的名字、`tools` 中未识别的工具名
同样忽略并告警（告警不打印名字）。完整边界见 [known-limits.md](known-limits.md)「能力字段的实际落点」。

## 4. MCP 供给（patch 行）

`buildRolePatch` 只为已登记的 server 生成 host 顶层行；凭据都来自租户 home 里的个人文件：

| server | 进程与入口 | 凭据来源 | 只读/写模式 |
|---|---|---|---|
| `enterprise-gitlab` | `node /opt/hundred-artisans/mcp/enterprise-gitlab.mjs`，`GITLAB_BASE_URL=https://git.example.com` | `~/.git-credentials` 中的 GitLab PAT（host 精确匹配） | 只读工具：`list_projects` / `list_branches` / `read_file` / `list_commits` |
| `enterprise-oag` | `python3 /opt/hundred-artisans/toolkit/mcp/oag_mcp.py`，`OAG_TOKEN_FILE=~/.oag-token`、`OAG_ATTACH_ROOT=~/workspace` | 个人 OAG PAT（网关写入 `~/.oag-token`） | 不设 `ENTERPRISE_ALLOW_WRITE`，写操作明确拒绝 |
| `enterprise-ops` | `python3 /opt/hundred-artisans/toolkit/mcp/enterprise_ops_mcp.py`，`ENTERPRISE_MCP_READONLY=1`、`ENTERPRISE_SVC_ALLOW_TARGETS=0` 等 | 个人 dev 运维配置 `~/.enterprise-deploy.env` | 固定只读模式；写工具不暴露 |

所有行都带 `cwd: /home/artisan/workspace`、`expandTemplates: true`、`failOnStartupError: false`
（server 启动失败不拖垮 dsh，调用时返回 `isError`，fail closed）。细节与限制见
[known-limits.md §12](known-limits.md)。

## 5. 指纹与重建

| 标签 | 值 | 计算 |
|---|---|---|
| `hundred-artisans.skills` | 排序、去重的技能逗号串；无 skill 时为空串 | `skillsFingerprint`：`[...new Set(skills)].sort().join(',')` |
| `hundred-artisans.capabilities` | 角色 patch YAML 的 `sha256(utf8)` 前 16 位 hex；无 patch 时为空串 | `capabilitiesFingerprint` |

重建触发时机（下次访问 `/t/<username>/` 时按需完成，home 卷保留）：

- `hundred-artisans.skills` 与当前解析结果不一致（角色 skill 列表变化）；
- `hundred-artisans.capabilities` 与当前 patch 指纹不一致（能力字段或角色名/roleId 变化导致 patch 文本变化）；
- 知识库挂载指纹变化、运行时镜像 ID 变化（见 known-limits §5、§13）。

行为要点：

- 两个指纹都匹配时走快路径，**不重建**；已有会话保留创建时的插件组合，新指纹只对**新会话**生效。
- skills-only 角色（模板只有 `skills`）不生成 patch：容器无 `HA_ROLE_PATCH_B64`，
  `hundred-artisans.capabilities` 为空串。
- 远端 CM03/CM04/CM07 会从容器环境里的 base64 patch 重新计算 sha256[:16] 并与标签比对，
  作为「标签 = patch 指纹」的端到端校验。

## 6. 运行验证

统一入口：`scripts/dev/verify-capability-matrix.sh`。

```bash
scripts/dev/verify-capability-matrix.sh --list      # 列出各层与对应命令/文件
scripts/dev/verify-capability-matrix.sh --local     # 本机快速验证
scripts/dev/verify-capability-matrix.sh --remote    # 远端 CM00–CM08（经 JumpServer）
scripts/dev/verify-capability-matrix.sh --all       # 先 local，通过后再 remote
```

### `--local`（本机，约数秒）

| 层 | 内容 | 成功标记 |
|---|---|---|
| `local:env-node` | Node >= 22.12；不满足时自动尝试 `$HOME/.nvm/versions/node/v22.23.2/bin` | — |
| `local:unit-vitest` | 4 个 spec：能力解析、patch 契约、租户重建、docker 运行时（当前 193 个用例） | vitest 全绿 |
| `local:skills-runtime` | `sh -n apps/runtime/test-skills.sh` + 执行 sync-skills 行为用例 | `PASS: sync-skills.sh` |
| `local:patch-text` | `bash -n verify-role-patch-dump.sh` + `gen-role-patches.mts --check` | `PATCH_TEXT_ALL_PASS` |

每层打印 `PASS/FAIL <layer> <desc>`，最后打印 `MATRIX_LOCAL total=N pass=N fail=N`；
全部通过时打印 `MATRIX_LOCAL_ALL_PASS`，任一失败脚本 exit 1。

所有 vitest 调用都带 `--exclude '.claude/**'`：主检出里可能残留 agent 工作树，避免重复收集。

真实 dsh 解析（U4）不在 `--local` 内，需单独跑（需要 docker + 运行时镜像，或本机 dsh）：

```bash
scripts/dev/verify-role-patch-dump.sh                 # 容器模式，需 RUNTIME_IMAGE
scripts/dev/verify-role-patch-dump.sh --dsh-bin dsh   # 本机模式
# 成功输出 DUMP_ALL_PASS
```

### `--remote`（dev 机，串行）

- 只做转发：调用 `scripts/dev/e2e-capability-matrix.sh`，透传 `BASE_URL` / `HOST` /
  `ADMIN_PW_FILE` / `SUBDIR`，不自己拼远端逻辑；成功标记 `CAPMX_ALL_PASS`。
- 上游默认 `BASE_URL=http://198.51.100.20:18084`、`HOST=198.51.100.10`、
  `ADMIN_PW_FILE=~/.hundred-artisans-plan02-admin.pw`（须是完成首次改密后的密码）。
- 上游在 dev 机上用 host 级 `flock`（`/run/hundred-artisans-capmx/capmx.lock`）串行，并在启动前
  `pgrep -af 'p02e2e|capmx'` 预检并发实例。注意：预检只能发现命令行里带 `p02e2e`/`capmx` 的
  实例（例如按原名运行的矩阵套件及其容器命令），跨套件的并发仍需靠人工串行。
- **不得与 `scripts/dev/e2e-user-scenarios.sh`、`e2e-tenant.sh` 并发执行**：这些套件都会登录管理员
  账号并创建/重建租户容器（`e2e-tenant.sh` 还会轮换管理员密码），并发会互相干扰
  （详见 [e2e-user-scenarios.md](e2e-user-scenarios.md)）。
- 前置：dev 上已部署 plan-02 网关与种子角色（`scripts/dev/seed-enterprise-roles.py`）。

## 7. 已知限制与产品侧待办

- **（测试发现，未修）`HA_TOOLKIT_SRC` 存在但为空时的撤销缺口**：`sync-skills.sh` 只判断
  toolkit 源目录是否存在；目录存在但为空时，allowlist 内条目全部被跳过（仅告警），
  `_toolkit_managed` 为空导致**托管清单被改写为空**，而旧条目文件仍留在
  `~/workspace/enterprise/scripts/deploy`。后果是后续 gate-off 无法再按清单撤销这些残留文件。
  当前镜像始终包含完整 toolkit，因此不影响正常角色；修复方向是「源存在但为空」按缺失源处理
  （保留旧安装与旧清单），或先校验条目完整性再改写清单。
- `networkEgress` / `approvalRules` 不生效，属于计划 03（安全执行点）与独立审批服务（见 §3）。
- 角色能力**不是安全边界**：镜像内置全部 skill 与 toolkit 子集，租户可在 home 卷复制/自装；
  `ui-permission` 对非只读角色开放也是有意为之（见 known-limits §10 与「能力边界」）。
- 租户内 MCP 写能力不按角色放开：`enterprise-ops` 固定只读、`enterprise-oag` 写操作拒绝；知识库索引是
  构建期快照，更新需重建 runtime 镜像（known-limits「租户内 MCP 的限制」）。
- 远端矩阵失败时按输出中的 `FAIL CMxx ...` 定位场景；CM00 会把 capmx 精确命名的历史残留清理
  干净后重新开始，不会触碰其它用户/角色/卷。

## 8. 项目能力就绪（只读视图，不影响 patch）

多项目与企业集成（[projects-and-integrations.md](projects-and-integrations.md)）**不参与**能力解析
与 patch 生成：项目的成员关系与集成配置不会进入 `resolveCapabilities` / `buildRolePatch`，也不会
改变 `hundred-artisans.skills` / `hundred-artisans.capabilities` 指纹或触发重建。能力就绪页只是只读视图：

- `GET /api/projects/:id/capability-readiness`：只读 SQLite（成员、角色、能力模板），不访问 Docker；
  返回按角色聚合的 skill / MCP / 工具面、`unsupportedMcpServers` 与集成覆盖情况。
- `POST /api/projects/:id/capability-readiness/check`：仅 owner/全局管理员显式触发；按容器的
  `hundred-artisans.skills` 与 `hundred-artisans.capabilities` 标签与当前解析结果比对，30s 缓存、并发 4、
  最多 100 名 active 成员；只读标签，不重建容器、不写状态、不写审计。
- 四态 `supplied` / `stale` / `not_running` / `unknown` 是**容器标签供给状态**，不是 MCP 进程或
  端点健康检查；未接租户运行时（`tenantsAvailable=false`）时显式检查返回 `unknown` +
  `tenants_unavailable`。
