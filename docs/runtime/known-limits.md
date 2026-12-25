# 已知限制（plan-02 租户运行时）

本文件记录 plan-02（租户运行时）交付时**有意不包含**或**尚未实现**的能力，避免把当前版本当成
完整的安全多租户方案。运维细节见 [deployment.md](deployment.md)。

## 能力边界

当前版本提供的是「登录网关 + 账号/角色 + 每人一容器 + 反向代理」的**隔离与入口**能力，
以下安全能力明确**不在**本期范围：

- **不隔离租户出网**：租户容器与宿主共享同一出网路径，没有按角色的出网白名单或出网代理。
- **不签发个人模型凭据**：网关把一份**团队共享**的模型配置覆盖层注入每个租户容器（见 §2），没有按用户签发
  独立 token 的能力。
- **不暴露宿主 shell**：网关与管理页不提供宿主命令执行入口，也不把 Docker socket 暴露给租户；
  租户只能通过自己的 dsh Web UI 工作。租户容器内 dsh 自带的工具/终端属于 dsh 本身的能力，
  不在网关的控制范围内。
- **不做审批**：角色数据里的审批相关字段只是模型，当前没有阻塞式的审批服务。
- **项目不是运行时隔离边界**：项目只做成员分组与非敏感集成配置，不创建项目级容器/网络/卷，
  也不按项目下发环境变量或凭据（见 §14）。
- **角色能力由 dsh 角色 patch 施加，但不是安全沙箱**：`skills` / `sandboxMode` / `approvalPolicy` /
  `shell` / `tools` / `webAccess` / `subagents` / `pluginInstall` 会生成一份 dsh `--patch` 并随容器启动
  加载，决定模型默认看到的工具面与沙箱/审批默认值；`mcpServers` 中 `enterprise-gitlab` / `enterprise-oag` /
  `enterprise-ops` 会落地（其余 server 名忽略并告警），`networkEgress` / `approvalRules` 仍不生效。dsh 官方明确
  「presets 不是安全沙箱」，镜像内仍包含完整 skill 目录，租户可自行复制（见 §10）。

## 能力字段的实际落点（本期）

| `CapabilityTemplate` 字段 | 落点 | 状态 |
|---|---|---|
| `sandboxMode` | host 行 `sandbox-policy.config.mode`（同时重述 `workspaceRoot`） | 生效 |
| `approvalPolicy` | host 行 `approval.config.policy`（缺省 `ask`） | 生效 |
| `shell` / `tools` 含 `bash` | 角色 preset 是否挂 `@deepseek-ai/dsh-tool-bash` | 生效 |
| `tools` | 角色 preset 的 `tool-fs`（read/write/edit 布尔）与 `tool-fs-search` | 生效（未识别工具名忽略并告警） |
| `webAccess` | 角色 preset 是否挂 `@deepseek-ai/dsh-tool-web` | 生效 |
| `subagents` | 角色 preset 是否挂 `delegation` 组 | 生效 |
| `pluginInstall` | 关闭 `plugin-manager` / `tool-plugin-manager` / `ui-plugin-manager` / `ui-settings-plugins` | 生效（非 `true` 时关闭） |
| `skills` | 现有 `HA_SKILLS` / `$DSH_HOME/skills` 机制 | 生效（不变） |
| `mcpServers` | host 顶层插入 `@deepseek-ai/dsh-mcp-client` 行，支持 `enterprise-gitlab` / `enterprise-oag` / `enterprise-ops`（固定顺序、去重） | 生效（其余 server 名忽略并告警，见 §12） |
| `networkEgress` / `approvalRules` | — | **不生效**（无 dsh 对应能力；有值时网关写一条固定告警） |

补充约束：

- 网关关闭 `ui-agent-preset` 并禁用内置 `preset-standard` / `preset-minimal` / `preset-ptc` /
  `preset-cordis`，避免用户从 Web UI 切回全工具预设。非 `read-only` 角色保留 `ui-permission`
  （权限预设选择器），用户可在设置里把后续会话的默认权限切到「完全权限」或在本会话用
  `/permission` 切换；`read-only` 角色仍关闭该选择器，不给自助升权路径。
- `danger-full-access` / 完全权限会同时放开沙箱与审批，属于用户显式的自助选择，不作为角色默认值。
- 能力变化通过容器标签 `hundred-artisans.capabilities`（patch 的 sha256 前 16 位）识别；变化后**重建容器**
  （home 卷保留），且只对**新会话**生效——已有会话保留创建时的插件组合。
- `approvalPolicy: ask` 只影响会主动请求审批的动作（主要是 bash 沙箱升权）；审批交互由租户本人完成，
  不等同于独立审批人。`read-only` 一律强制 `never`（不给自助升权路径）；其余模式请按角色如实配置。
  独立的审批人/审批服务属于后续计划。
- `networkEgress` 必须在容器/宿主机网络层实现；dsh 沙箱与 `web_fetch` 都不限制出网目标。
- **不提供凭据轮换界面**：个人凭据保存后只能重新填写覆盖；主密钥轮换会让已保存凭据全部失效（见 §11）。
- **不向外部系统上报**：审计只写本地 SQLite 并在管理页查看，没有 Webhook/外部平台对接。

## 详细限制

### 1. 出网未按角色隔离（计划 03）

每个租户容器只接入自己独立的 `hundred-artisans-u<userId>` 桥接网络，容器之间不可互访，也不发布宿主端口；
但**所有租户共享宿主的出网能力**。当前没有出网代理、没有按角色的目标白名单，也无法阻止容器内程序
访问未被授权的内网/外网服务。按角色的出网策略、`tenant-guard` 与能力锁定属于**计划 03（安全执行点）**。

### 2. 模型配置是团队共享的，且以环境变量下发

租户 dsh 的可选模型来自网关配置 `TENANT_MODEL_PATCH_B64`（单行 base64 的 dsh `--patch` YAML，
典型内容是 `llm-pi-ai` 的 provider 列表 + `agent-default-model`，指向公司模型网关）。provider 的
`apiKeyEnv: NAME` 只引用环境变量名，实际 key 由 `TENANT_MODEL_API_KEY` 单独下发。网关把两者作为
`HA_MODEL_PATCH_B64` / `HA_MODEL_API_KEY` 传给每个租户容器，容器入口脚本把 patch
解码到 `/tmp` 下的随机文件名（tmpfs、0600、容器停止即消失），**写入后 unset 通用变量**，把 key 导出到
patch 声明的 `apiKeyEnv` 名字下，再以 `--patch` 覆盖层传给 dsh。不配置时租户 dsh 没有可选模型；
只配 patch 不配 key 时 dsh 会因缺少凭据无法调用模型（启动仍成功）。

限制：
- **全员共享同一份配置与 apiKey**，没有按用户签发独立 token；
- 值存在于容器创建时的环境变量与容器内 `/tmp` 文件，**宿主上能 `docker inspect` 的人可见**（宿主管理员本来就能
  读所有租户数据）；容器内 dsh 及同容器进程也能读到该 key——模型调用本身就需要它，入口脚本把 key 导出到
  patch 声明的 `apiKeyEnv` 名字下，`dsh` 及其子进程会继承该变量；容器 PID 1（tini）的 `/proc/1/environ` 与
  容器内 `/tmp` 文件在容器停止后随容器/tmpfs 一起消失；
- 配置变更只影响**之后创建/重建**的租户容器，已有容器需在管理端重建或删除后重建才生效。

### 3. 会话与审计未对外上报

登录、管理员操作、租户启停、空闲回收等事件写入网关本地 SQLite，可在管理页查看。审计已具备
哈希链校验、热库保留（默认 180 天）与 `audit-YYYYMM.jsonl.gz` 归档/回放（见
[audit.md](audit.md)），但**没有**会话/审计上报到外部系统（Webhook、公司审计平台、SIEM、
IM 通知等），链头也不做外部锚定——持有数据库与密钥的人仍可整链重写。另外，本期默认不采集
租户对话内容。

### 4. 审批服务未实现

角色模型包含 `approvalPolicy` / `approverRoleId` 等字段，但当前**没有**审批服务：不存在「危险操作
登记 → 阻塞 → 审批人批准 → 放行」的流程，也没有批准凭证与超时模型。危险操作目前只能靠角色能力
模板和 dsh 自身的 sandbox 约束，不能靠网关审批。

### 5. 运行时镜像升级：镜像 ID 变化会触发重建

驱动在 `ensure` 时除了按容器名 inspect，还会比对容器 `Image` 与配置镜像
（`RUNTIME_IMAGE`）当前的镜像 ID（`GET /images/<image>/json`，进程内缓存 60 秒）。
**镜像 ID 变化**——包括 tag 不变但镜像被重新构建/导入——会删除并重建该租户容器
（home 卷保留），下次访问自动完成；镜像 ID 一致则原样复用。镜像元数据读取失败时
跳过比对并只告警一次，不会因此重建全部容器，也不会让请求 5xx。

管理页的「重启」仍只是重启现有容器，**不是升级**。完整流程见
[deployment.md](deployment.md)「升级」一节，概要：

```bash
# 1) 构建/导入新镜像；2) 修改 .env 的 RUNTIME_IMAGE
docker load -i hundred-artisans-runtime-<new-tag>.tar
# 3) 让网关读取新 RUNTIME_IMAGE；租户容器按镜像 ID 差异在下次访问时自动重建
docker compose up -d gateway
```

只有需要**立即**替换所有租户容器（或镜像 ID 未变化却要强制重建）时才手工
`docker rm -f hundred-artisans-u-<username>`；命名卷 `hundred-artisans-home-*` 始终保留。

### 6. 仅支持单网关副本

当前只支持一个 `gateway` 实例。多个网关副本同时驱动租户时，重复把同一容器接入其租户网络会收到
Docker 4xx；代理与驱动都没有跨副本协调。**不要水平扩容控制面。**

### 7. dev 部署目前只验证了 arm64

plan-02 的 dev 部署（34.192，aarch64）与构建机（本机 macOS arm64）架构一致，镜像均为原生 arm64，
未做 amd64 构建与部署验证。生产/其他架构上线前需要单独构建并验证对应平台的镜像。

### 8. 已知小问题：空闲停止后的旧 Cookie 会先 404 一次

租户被空闲回收（`stopped`）后，若浏览器仍持有该租户旧的 dsh Cookie 再访问 `/t/<username>/`，
网关会先返回一次 **404**，前端随后重新加载/跳转即可正常进入 dsh UI。这是已知的轻微体验问题，
不影响数据与安全，后续可优化为直接重定向到登录/首页。

### 9. 启动令牌只从日志末尾读取：极长/极吵的租户可能需要手工恢复

网关从容器日志（`tail=200`，带时间戳、只接受 `StartedAt` 之后的行）里找 dsh 启动时打印的
`dsh web: <url>?token=…`。令牌本身绝不落库、不入审计、不出现在浏览器响应里。

若某个租户的日志在启动后很快超过 200 行（持续输出大量日志），令牌行会被挤出窗口；网关重启后
内存缓存清空、又无法从日志里再读到它，该租户的 `/t/` 会一直停在 503 启动页（「正在启动你的
工作区，请稍候…」），直到容器重新打印一次令牌。当前**不**自动重启容器来补发令牌：那会中断
租户正在进行的工作，且把一个罕见的运维问题变成隐式副作用。需要时手工恢复（home 卷保留，
数据不丢）：

```bash
# 1) 先试 restart：重新执行 entrypoint，dsh 会打印新令牌（容器与 home 卷保留）
sudo docker restart hundred-artisans-u-<username>
# 2) 若日志仍立刻被冲掉、新令牌读不到，按镜像升级同样方式重建容器（卷保留）
sudo docker rm -f hundred-artisans-u-<username>
```

恢复后用户下次访问 `/t/<username>/` 会按需拉起/接管。若该现象反复出现，优先排查租户日志量
（这是租户工作负载问题，不是网关额度问题），再考虑调大读取窗口。

## 10. 角色能力与 skill 分发不是安全边界

角色决定进入工作区时默认同步哪些 skill，以及沙箱/工具的默认值。它服务于「让每个人拿到合适的
入口」，**不能当作权限控制**：

- 运行时镜像内置**全部** 5 个 skill（`/opt/hundred-artisans/skills`）与 toolkit 脚本子集
  （`/opt/hundred-artisans/toolkit`），不按角色裁剪镜像内容。租户 rootfs 只读，但 home 卷可写，
  用户可以在自己的工作区内复制、读取或自行安装任何目录；有 `bash` 的角色也能直接访问这些路径。
- skill 同步只按 `HA_SKILLS` 安装，并记录托管清单 `$DSH_HOME/skills/.hundred-artisans-managed`。
  清理**只删除清单内的目录**，用户自己放的 skill 与仓库不动；清单损坏时按「无法判定」处理
  （本次重装全部允许项，不删除未知目录）。因此旧角色遗留的托管目录会随清单变化被删除，但
  用户手工复制出来的副本不会被追踪。
- toolkit 清单同理：只替换/删除 allowlist 内的脚本条目（`jump-deploy*`、`jump-fe`、`jump-logs`、
  `enterprise-ops`、`lib/`、`tools/{oag,merge-request,jenkins,jump-run,ctr-deploy,dbq,db-account,rediscmd.py}`
  等），用户在 `scripts/deploy` 下自建的文件不会被清理。
- 角色变更不是实时推送：网关在下次进入工作区时比对容器标签 `hundred-artisans.skills` 与
  `hundred-artisans.capabilities`，任一不一致才删除并重建容器（home 卷保留）。容器已运行时，不会中途
  改变已挂载的 skill 或工具面。
- 「禁止用户自装 skill」与 skill 内容完整性校验属于**计划 03（tenant-guard）**，本期不做。

## 11. 个人凭据的边界

个人凭据（GitLab PAT/SSH、OAG PAT、企业授权码、部署配置）在网关侧用 AEAD 加密存进 SQLite，
解密后以文件形式写入该用户的 home 卷。边界如下：

- **宿主 root 可读**：凭据文件写入用户卷，Docker archive/卷内容对宿主 root 可见，与用户自己的
  工作区数据同一级别。不要对外宣称比「宿主可信」更强。
- **租户内同容器进程可读**：凭据是文件（`~/.git-credentials`、`~/.oag-token` 等），容器内任何
  以该用户身份运行的进程（包括 dsh 及其子进程、用户自己执行的命令）都能读取。这是 skill 使用
  凭据的前提，不是隔离缺陷。
- **主密钥在宿主环境**：`HA_SECRETS_KEY` 存在网关环境变量与远端 `.env`/本机 600 文件里；
  能读宿主 root 或网关容器环境的人可以解密全部凭据。主密钥缺失时凭据接口 fail closed（503），
  不做明文降级。
- **没有轮换/过期界面**：本期只支持重新填写覆盖；主密钥没有在线轮换流程，轮换会让所有已保存
  凭据无法解密，需要用户重新录入。
- **没有凭据审计导出**：凭据的保存/清除不提供外部审计报表，管理台也不展示他人凭据内容。
- 用户删除后其 home 卷（含凭据文件）不会自动清理，需按 deployment.md 的「删除用户」步骤手工删卷。

## 12. MCP：`enterprise-gitlab` / `enterprise-oag` / `enterprise-ops` 供给

网关的 server 目录（`apps/gateway/src/runtime/role-patch.ts` 的 `SUPPORTED_MCP_SERVERS`）目前登记三个。
角色模板里写这几个名字才会生成 host 顶层 `@deepseek-ai/dsh-mcp-client` 行（固定顺序
`enterprise-gitlab` → `enterprise-oag` → `enterprise-ops`、去重）；其余名字忽略，网关只写一条固定告警（不打印名字）。
三个 server 都以 `failOnStartupError: false` 挂载：单个 server 不可达/无凭据时不拖垮 dsh 启动，
此时每次工具调用都返回 `isError` 的错误文本，没有明文降级或匿名访问（fail closed）。

- **`enterprise-gitlab`**：镜像内 `/opt/hundred-artisans/mcp/enterprise-gitlab.mjs`，由角色 patch 以 stdio 挂载；
  只读工具 `list_projects` / `list_branches` / `read_file` / `list_commits`。PAT 来自个人
  `~/.git-credentials`（host 精确匹配，与 GitLab 登录同一凭据），不经 patch 下发，也不写进日志/工具结果。
  TLS **始终严格校验**；内网自签 GitLab 需给容器环境 `GITLAB_CA_FILE`（PEM），或构建镜像时用
  `EXTRA_CA_B64` 进系统信任库。没有跳过校验的开关。
- **`enterprise-oag`**：镜像内 `/opt/hundred-artisans/toolkit/mcp/oag_mcp.py`；凭据来自个人 OAG PAT
  （网关写入 `~/.oag-token`，`OAG_TOKEN_FILE` 指向它），附件根 `OAG_ATTACH_ROOT=~/workspace`。
  写工具默认关闭（patch 不设 `ENTERPRISE_ALLOW_WRITE`，写操作明确拒绝）；当前不支持按角色放开。
- **`enterprise-ops`**：镜像内 `/opt/hundred-artisans/toolkit/mcp/enterprise_ops_mcp.py`；凭据来自个人 dev 运维配置
  （`~/.enterprise-deploy.env`，网关写入）。租户内固定只读模式：`ENTERPRISE_MCP_READONLY=1`（写工具不暴露）、
  `ENTERPRISE_SVC_ALLOW_TARGETS=0`（只接受内置探活清单）、`ENTERPRISE_KB_INDEX` 指向镜像内知识库索引、
  `ENTERPRISE_LOGQ_URL` 指向宿主日志查询地址。要让某角色具备写能力需另行设计（当前不支持）。
- **未登记的 server 仍不供给**：例如 `enterprise-mail` 等在 `mcpServers` 里声明了也不会生效，等运行时
  供给落地后再加入网关的 server 目录。

## 13. 共享项目知识库：单副本、只读、由宿主同步

- **所有租户看到同一份内容**：`/home/artisan/knowledge` 是宿主目录的只读绑定挂载，
  不分角色、不分用户；一份内容的更新对所有租户同时生效。
- **只读是挂载层面的**：租户容器内写不进去。宿主上该目录若被其他账号可写，属于宿主权限问题，
  hundred-artisans 不做保护；同步脚本以 `a+rX` 开放读权限供容器内非 root 用户访问。
- **数据不在网关/备份范围内**：知识库是外部数据副本，`hundred-artisans-data` 卷和 home 卷都不包含它；
  重建后靠重新挂载即可，无需迁移。
- **同步需要宿主侧凭据**：宿主只通 `git.example.com:443` 且自身没有 git 凭据，
  必须在 `/etc/hundred-artisans/git-credentials` 放只读 deploy token（0600）才能同步；
  仓库约 26G，磁盘不足时同步脚本直接失败退出，不会写满宿主。
- **仅 dev 验证**：plan-02 上该挂载默认关闭，启用需在 `.env` 同时配置代理与网关两项并重建租户。

## 14. 项目与企业集成不改变运行时

多项目与企业集成的完整说明见 [projects-and-integrations.md](projects-and-integrations.md)。边界如下：

- **项目只是管理面分组**：项目成员关系与集成配置不注入租户容器，不改变容器命名、home 卷、
  密钥 AAD、模型 key 或知识库挂载；每个用户仍然只有一个 workspace。项目 owner/member 只是
  项目内角色，不影响全局角色、能力模板或容器权限。
- **集成配置只是非敏感元数据**：不用于调用外部系统，也不作为环境变量下发；token/secret/password
  不能成为项目配置字段。凭据仍只存在 `user_secrets`，按用户归属、不按项目共享；网关只读
  元数据，不解密、不返回值。
- **四层状态不是健康检查**：项目配置、我的凭据、团队凭据覆盖（owner/admin 仅见聚合人数）与
  端点探测分别展示，不合并成「健康」。探测只在 owner/admin 显式点击时执行，URL 固定或来自
  部署 env，1.5s 超时、60s 缓存，GET/页面加载绝不自动外呼；未探测时固定 `not_checked`。
- **团队凭据覆盖是聚合视图，不是凭据审计**：owner/admin 只能看到「已配置 X / Y 名 active
  成员」，看不到名单或具体是谁；但 owner 可以通过反复添加/移除成员观察聚合值变化，间接推断
  单个成员是否配置了某类凭据（credential-presence oracle）。成员增删全程审计，owner 本身由
  管理员指定；若组织不接受这一信息面，应把项目成员管理收紧到管理员，或后续把团队覆盖改为仅
  全局管理员可见。
- **能力就绪不是 MCP 健康检查**：概览只读 SQLite、不访问 Docker；显式检查只比对容器标签
  `hundred-artisans.skills` / `hundred-artisans.capabilities`，30s 缓存、并发 4、最多 100 名 active 成员，
  超限时 `truncated=true`。未接租户运行时（`tenantsAvailable=false`）时检查返回
  `unknown` + `tenants_unavailable`，不代表 MCP 不可用。
- **供给检查会读取项目成员的容器标签**：owner/admin 显式触发时，网关以只读方式 inspect 项目
  成员的租户容器，只返回 `supplied` / `stale` / `not_running` / `unknown`，不返回 containerId、
  IP 或标签原值，也不停止/重建容器；但 owner 能看到成员级的供给四态。这不是跨用户数据读取，
  仍应在项目负责人可信的前提下使用。
- **项目删除不清理运行时**：删除项目只删项目、成员关系与集成配置，不删用户、workspace、容器
  或卷；删除用户仍按 §11 与 [deployment.md](deployment.md) 手工清理 home 卷。
- **腾讯文档不判断个人授权**：`tencent-docs` 的凭据模式是租户内 OAuth（`tenant_oauth`），
  网关不接触 OAuth 凭据，因此只能显示该模式，不能显示「已授权/未授权」。

## 租户内 MCP 的限制

- **知识库索引是构建期快照**：`enterprise-ops` 的 `kb_*` 工具读镜像内 `kb_index.json`（打包时从
  工作区 `temp/opsagent/` 复制）；知识库更新后必须重建 runtime 镜像才生效。
- **源码检索依赖个人工作区**：`enterprise_code_grep`/`enterprise_code_read` 读 `~/workspace/enterprise/<repo>`，
  用户没跑 `enterprise-workspace-init` 时返回空结果/提示，不会去共享目录翻。
- **只读模式是默认值**：`enterprise-ops` 固定 `ENTERPRISE_MCP_READONLY=1`，写工具不暴露；`enterprise-oag` 不设
  `ENTERPRISE_ALLOW_WRITE`，写操作明确拒绝。要让某角色具备写能力需另行设计（当前不支持按角色放开）。
- **探活不能用自定义目标**：租户内 `ENTERPRISE_SVC_ALLOW_TARGETS=0`，`enterprise_svc_status` 只接受内置清单，
  避免把任意 `host:port` 探测（内网端口扫描原语）交给租户；共享实例保持可指定。传了 `targets`
  会被拒绝并提示不传再试，预置目标可用 `enterprise_env_map` 查看。
- **`enterprise-ops doctor` 只面向开发者宿主机**：租户容器内调用会直接说明并跳过宿主检查
  （依赖命令、`~/.enterprise-deploy.env`、跳板机连通、JDK/Maven 都属于宿主机），也不会读取或打印 OTP。
- **`dbq` / `enterprise_db_schema` 在租户内不可用（缺 JDK）**：runtime 镜像只带 Node/Python，
  `tools/dbq` 需要 JDK 17 执行 `DbQ.java`，镜像内调用会直接提示「runtime 镜像不含 JDK」。
  只读查库请在宿主机（Mac 工作区）跑 `dbq`；把 JDK/预编译 DbQ 打进镜像或改用纯 Python/Node
  驱动需要单独评估（镜像体积与依赖面）。
- **`web_fetch` 受宿主机出网限制**：dev 宿主机（34.192）没有外网，租户内 `web_fetch` 访问公网
  URL 会报 `TypeError: fetch failed`；只能访问内网可达地址。
- **日志可见面**：任何能调用 `enterprise_log_tid` 的租户都能检索 dev 全量日志（与共享实例口径一致，
  不是按用户隔离的视图）；`deploy-env` 里的库/跳板机凭据也是个人配置、权限由该账号决定。

## 15. 团队只读 DB 口令全员共享，且不是隔离边界

配置 `HA_DBQ_PASS` 后，网关把它以 `DBQ_PASS` 注入**每个**租户容器，供 `dbq` /
`enterprise_db_schema` 只读取证（见 deployment.md §6；注意租户镜像不含 JDK，这两个命令当前在租户内
不可用，见「租户内 MCP 的限制」）。边界如下：

- **一个口令，所有租户**：没有按用户签发或按角色区分的 DB 凭据；任何租户都能读到该口令
  （容器环境变量/`/proc/1/environ`），并可在容器内用它直连数据库。只能放**团队只读账号**的
  口令，绝不放写账号或个人账号凭据；数据库侧的行级/库级权限是唯一实质控制。
- **宿主可读**：口令存在网关 `.env` 与容器创建时的 Env 里，宿主 root 可见（与其它团队配置同级）。
- **改口令需重建容器**：环境变量只在 create 时注入；轮换口令后要重建全部租户容器才全部生效。
- **不注入时不降级**：留空则容器里没有 `DBQ_PASS`，`dbq` 按用户自己的 `~/.dbq.env` / 个人配置
  工作（网关不管理个人 DB 凭据）。

## 16. seccomp 与工作区沙箱的取舍

Docker 默认 seccomp 会拦截 `bwrap` 需要的用户命名空间系统调用，dsh 默认沙箱 `workspace-write`
在默认 profile 下不可用（bash 一启动即失败）。`TENANT_SECCOMP=unconfined` 可修掉 **seccomp 这一层**，
但不足以让 `workspace-write` 在所有宿主上可用：dsh 的 bwrap 探测带 `--unshare-pid --proc /proc`，
在 dev 的 4.19 内核（无 Landlock）上会以 `Can't mount proc on /newroot/proc: Operation not permitted`
失败（2026-12-10 实测；再加 `--cap-add SYS_ADMIN` 仍失败，仅 `--privileged` 通过）。因此验证时必须
运行该完整探测命令，而不是只检查 `bwrap` 是否存在——「bwrap=present」不等于沙箱可用（2026-12-10
复盘修正了 12-09 的误判）。这类宿主上应升级到支持 Landlock 的内核（≥5.13），或经安全评审后调整
容器/沙箱方案；在此之前 `workspace-write` 角色的 bash 会失败，可改用 MCP 只读工具，或由用户按角色
允许的范围显式切换权限档。
`unconfined` 的取舍不变：它放弃 seccomp 这层内核攻击面收敛（容器仍非 root、无 docker socket、
只挂自身 home 卷），因此只应在受控的团队租户宿主上使用；应把「租户容器内代码」视为与宿主
同信任域的团队代码，而不是不可信代码。
未设该配置（`default`）时，应把角色默认沙箱降到更宽松模式或接受沙箱不可用（见 deployment.md §7）。

## 17. 分层上下文的边界

- **唯一注入点是 `AGENTS.md` 托管块**：网关只维护 `/home/artisan/.agents/AGENTS.md` 里
  `hundred-artisans:context:begin/end` 之间的内容；块内手改每次容器启动都会被覆盖，块外内容保留。
  `~/.dsh/AGENTS.md` 不被触碰。
- **只影响新会话**：dsh 在会话首个 `agent/pre-step` 读取指令基线一次（无文件 watcher）。改笔记
  不会热更新在聊会话；下次访问/重建容器后新会话生效。
- **链接不扩大可见范围**：合成只纳入该用户有权访问的笔记；指向无权/不存在笔记的链接在合成结果
  里降级为纯文本并计入 lint。导出全量快照仅 admin 可用。
- **预算按整条省略**：放不下的笔记整条省略（不截断正文），被省略的 id 列在 Markdown 末尾。
  系统层长期超预算时 lint 报 `system_over_budget`，应合并/精简而不是加大预算。
- **自动进化有硬边界**：夜间只能写 `system` / `role`（单条 ≤1200 字符），`user` / `project`
  只能生成待确认提议；`system/safety` 人工专属，CLI 拒绝自动写入。
- **管理台无 Markdown 渲染**：笔记预览是等宽纯文本，`[[id]]` 只在本应用内跳转；不解析 HTML、
  不打开外部地址。导出到 Obsidian 才有完整的链接体验。
- **上下文对模型可见**：不得写入凭据、对话原文或他人个人信息；审计只记长度不记正文，
  但容器内的智能体与能读 home 卷的宿主管理员可见全文。
- **一个用户只有一个上下文**：项目笔记按成员关系叠加，不存在「切项目换上下文」的隔离；
  workspace 与容器仍按用户唯一。
- **托管块损坏 fail closed**：标记缺失/重复/乱序时容器启动失败，需进入 home 卷修复或删除标记块
  （步骤见 [context.md](context.md) §11）。
- **导出只写不删**：快照导出不会清理导出目录里的其它文件；已归档/改名笔记的旧 `.md` 需人工删除。

## 运维层面的限制

以下沿用 [deployment.md](deployment.md) 的说明，部署时应知晓：

- **宿主级容器枚举残留**：受限代理无法裁剪 Docker `GET /containers/json` 的响应，该接口仍会列出
  宿主机上的全部容器。应假设该机器只运行 hundred-artisans 自身负载。
- **删除用户只清理账号与容器**：管理端仅允许删除**已停用、非管理员**的账号（后端还拒绝删除自己）。
  删除时会先尽力停止并删除其租户容器（失败只告警、不阻断账号删除），但 **home 卷保留**，
  需按 deployment.md 的「删除用户」步骤手工 `docker volume rm hundred-artisans-home-<userId>`。
- **异常状态不自动回收**：空闲回收只处理 `running` 且无活跃 WebSocket 的容器；`starting`/`error`
  需要管理员手动处理。
- **租户不发布宿主端口**：外部只能经网关 `/t/<username>/` 反代访问。
- **网络接入缓存**：网关对「已接入的租户网络」按进程生命周期缓存；手工删除/重建租户网络后，
  持有 dsh Cookie 的浏览器不会走修复路径，需重启网关容器或等待租户容器重建。

## 18. 两步验证与会话管理的边界

实现与运维见 [authentication.md](authentication.md)。

- **只有 TOTP**：没有 WebAuthn/硬件密钥、短信/邮件验证码；SSO（OIDC）是**替代**登录路径而不是
  第二因子——已绑定 TOTP 的账号拒绝 SSO 登录（见 §22）。验证器丢失
  且恢复码用完时，只能由管理员 CLI 破窗重置。
- **强制策略只作用于登录**：`HA_MFA_REQUIRED` 收紧后，已登录会话仍可继续使用到过期或
  退出；没有「立即踢出所有未绑定用户」的批量动作。
- **挑战绑定 IP**：登录挑战与发起密码校验时的客户端 IP 绑定；出口/NAT 切换地址或反向代理未
  正确传递客户端地址时第二步会失败（重新登录即可）。部署侧须保持 `TRUST_PROXY` 与实际拓扑一致。
- **无 MFA 覆盖率视图**：管理台只展示本人的因素状态，管理员不能列出「谁启用了 MFA」或导出
  合规覆盖率；需要时直接查 SQLite，未提供界面。
- **依赖主密钥且无轮换**：`HA_SECRETS_KEY` 轮换/丢失会让全部 TOTP 密钥无法解密，
  只能逐个用户 `mfa reset`；密钥没有版本化或在线轮换流程。
- **恢复码不可重发**：只在绑定确认时展示一次，离开后无法再次查看；生成新的一组只能停用后重绑。
- **审计不含因子内容，也不外送告警**：只记事件与结果，不记录验证码/恢复码/密钥；MFA 失败
  告警需要基于审计或日志自行实现，没有内置通知渠道。
- **破窗只能进容器执行**：没有管理台「重置他人 MFA」按钮（避免管理员代绑/越权），CLI 也没有
  远程接口或双人审批。

## 19. 对外 Open API（API Key）的边界

实现与接口矩阵见 [open-api.md](open-api.md)。

- **只面向服务端**：不配置 CORS，浏览器页面不要持有 key；会话 Cookie 对 `/api/open/v1` 无效。
- **写面很窄**：目前只有项目集成的非敏感配置（PUT，天然幂等）；通用 `Idempotency-Key` 存储未实现，
  项目/成员/凭据均不可通过 Open API 修改。
- **用量只读未提供**：等 P1 用量账本（`usage_events`）落地后再开 `/usage`；当前没有按 key 的
  历史用量报表，只有 `last_used_at` 与限流计数（进程内）。
- **不暴露密钥**：没有凭据读写接口；个人凭据只在管理台「我的密钥」。
- **不可按组织收窄**：`api_keys.org_id` 已预留但未生效，多组织隔离落地前 key 跟随所有者全局可见范围。
- **轮换需手工两步**：新建 → 切换 → 撤销；没有原子轮换或双 key 宽限期。
- **限流是单副本内存计数**：多网关副本部署时各副本独立计数；与 known-limits 的单副本前提一致。
- **审计只覆盖生命周期**：Open API 请求本身不逐条写审计（避免刷爆链），只有集成写入会留
  `project.integration.update`（带 `via: "api_key"`、`keyId`、`keyPrefix`）。

## 20. Webhook 事件订阅的边界

实现与接口矩阵见 [webhooks.md](webhooks.md)。

- **至少一次语义**：同一事件可能重复投递（进程中断后重新入队）；接收方必须按
  `X-Hundred Artisans-Delivery` 幂等。`webhook.test` 不走重试，只同步尝试一次。
- **不做事件回放**：订阅创建前发生的事件不补发；`dead` 投递只保留记录，不提供重放接口。
- **投递器是单副本内存扫描**：后台 ticker 与订阅/投递同在主库；多网关副本各自扫表会重复投递，
  与「仅支持单网关副本」的前提一致。生产起多副本前必须先做投递器选主或共享锁。
- **出站目标受限**：默认仅 https、拒绝解析到私网/回环/保留地址、不跟随重定向；
  `HA_WEBHOOK_ALLOW_HTTP/ALLOW_PRIVATE` 仅供联调，生产不要打开。
  DNS 校验与连接使用同一次解析结果（防 rebinding），但不防御目标服务器自身行为。
- **不保存响应正文与目标地址**：投递记录只留状态码与固定错误码，排障不能回看对端响应；
  接收方问题需在接收侧日志定位。
- **关键配置是进程级**：超时、尝试上限、扫描间隔通过环境变量调整，改后要重启网关；
  已入队的投递按新配置继续处理。
- **依赖主密钥**：`HA_SECRETS_KEY` 缺失时创建/轮换失败（503），已有订阅的投递暂停在
  pending 并记 `secrets_key_missing`；主密钥轮换/丢失会让全部订阅密钥无法解密，只能逐个轮换。
- **覆盖范围有限**：只发布项目、成员、集成与 API Key 生命周期事件；登录、租户启停、审计链
  等运行时事件不对外，也没有按事件类型的频控（接收方自行限流/熔断）。
- **载荷上限 16KB**：超限事件丢弃并记固定告警（不影响业务主流程）；大对象应只发 id 让接收方回查。

## 21. 公共知识库的边界

实现与接口矩阵见 [knowledge-base.md](knowledge-base.md)。

- **范围与归属创建后不可改**：文章不会在范围之间移动；要换可见范围只能新建 + 归档旧文。
  导入器重导入也保持首次导入时的 scope/归属，避免资料被悄悄搬进别的可见域。
- **群组可见性依赖组织路径与任职有效期**：组织树移动、成员离岗会即时改变可见性
  （群组文章按当前树与当前任职计算，不缓存）；没有组织挂靠的用户看不到群组文章。
- **只归档不硬删除**：本期不提供硬删除接口；归档文章仍占库，需要物理清理走运维。
- **版本保留最近 50 版**：更早版本自动清理，不能恢复；回滚是「以旧内容写新版本」。
- **导入器只导人读 Markdown**：`.md`/`.markdown`、单文件 ≤256KB、frontmatter 只认
  title/summary/tags；不解析相对链接、不迁移图片附件；归档文章不会被重导入复活，
  敏感信息扫中即整篇拒写且报告不打印命中值。没有 `--allow-sensitive` 逃生开关，
  来源必须先人工清理。
- **搜索未定制分词器**：FTS5 trigram 对中文按 3 字子串命中，1–2 字回退 LIKE；
  1 字查询在大库上较慢，生产不保证毫秒级。
- **正文 HTML 只来自服务端渲染**：管理台只对 `bodyHtml` 使用 `v-html`（markdown-it 禁 raw HTML
  + sanitize-html 白名单）；不允许在其它字段或页面引入 `v-html`。
- **不进入智能体上下文**：人读知识库与 `/home/artisan/knowledge` 相互独立，本期不做导出给
  租户挂载、也不加 MCP 只读工具；需要时另立计划。

## 22. 单点登录（SSO / OIDC + LDAP·AD）的边界

实现与接口矩阵见 [sso.md](sso.md)。

- **OIDC 只有授权码流程；LDAP 只有 simple bind（服务账号 + 用户 DN）**：SAML、企微/钉钉/飞书、
  SCIM/HR 同步都不支持；STARTTLS、SASL/GSSAPI/Kerberos、referral、分页、组 → 角色映射也未实现，
  自动建号只能落在身份源配置的单一默认角色上。LDAP 的 TLS 方式只有 `ldaps://`（直连 636）
  加可选 CA PEM，没有 STARTTLS 升级。
- **不做账号自动关联**：已存在的本地账号不会按邮箱/用户名被 SSO 或 LDAP 接管；未开启自动建号且
  没有 `(provider, subject)` 绑定的一律拒绝。绑定目前只由自动建号或运维直接写库产生，
  没有「登录后自助绑定/解绑」界面。
- **OIDC 不是第二因子；LDAP 可以叠加本地 TOTP**：已绑定 TOTP 的账号走 OIDC 会被拒绝
  （`sso_mfa_required`）；LDAP 密码通过后会返回一次性挑战，必须在 `/login/ldap/<slug>` 输入
  验证码或恢复码。两种入口的挑战不可互兑。
- **自动建号的密码不可知**：写入随机 argon2 哈希，账号只能走 SSO / LDAP 登录；身份源删除/停用后
  需管理员重置密码才能本地登录（有绑定时删除会被 409 拒绝，可停用）。对 LDAP 自动建号账号做本地
  密码重置会把它推入 `/change-password` 强制改密流程，不建议用它做「本地兜底」。
- **state 依赖浏览器 cookie**：回调必须回到同一浏览器且 10 分钟内完成；多标签页同时发起会
  以后发者覆盖先发者（旧 state 仍在库里，直到过期被动清理），属预期。
- **出站不封禁私网**：企业内网 IdP 是常态，因此 issuer 允许解析到私网；只强制 https（dev 开关
  例外）、无 userinfo、超时与响应体上限。SSRF 面收敛依赖管理员只能配置 issuer，不能配任意 URL。
- **discovery 缓存 1 小时**：IdP 更换端点后，网关可能继续用旧 metadata 直到缓存过期或
  管理员在编辑保存（issuer/clientId 变化会主动失效缓存）；没有手动「刷新 discovery」按钮。
- **单副本前提不变**：state 行与限流计数都在单网关进程/主库内，多副本部署需先解决共享
  状态（与 known-limits 的单副本前提一致）。
- **审计不外送**：SSO 登录与管理操作只进本地审计链，没有失败告警或 SIEM 推送。

LDAP 专项：

- **目录地址允许内网/私网**：与 issuer 一样不封禁私网（企业目录本就在内网），只强制
  `ldaps://` + 证书校验或 CA PEM；SSRF 面收敛依赖「地址只能由管理员在管理台配置」。
- **明文 `ldap://` 默认关闭**：只有 `HA_LDAP_ALLOW_PLAINTEXT=1` 时管理 API 才接受；
  生产必须关闭。没有「跳过证书校验」开关。
- **反向代理会合并来源 IP**：admin-ui 的 nginx 覆盖 `X-Forwarded-For`；若部署拓扑让多个用户
  共享同一来源 IP，按 IP 的键（30 次/5 分钟）会退化为共享额度，按「provider+用户名」的键
  （5 次/15 分钟）仍独立生效。目录侧锁定阈值应不低于后者。
- **服务账号只需读 + 搜索**：网关用 `sizeLimit 2` 的子树搜索，0 条或 ≥2 条都 fail closed；
  不需要任何写权限，也不做密码回写。
- **目录诊断不落日志**：LDAP resultCode / diagnosticMessage / DN / 过滤值只映射固定错误码；
  排障需要目录侧日志时，请用同一过滤器和 Base DN 在目录工具里复现。
- **回滚有顺序**：旧版网关只认识 `type='oidc'`，回退镜像前必须先停用并删除 LDAP 身份源；
  恢复迁移前快照会丢掉迁移后新建的 OIDC 身份源与登录绑定（见 sso.md「回滚」）。
- **迁移 014 重建了 `identity_providers`**：未来任何重建该表的迁移都必须先暂存所有引用它的子表
  （`user_identities`、`sso_login_states`），否则 SQLite 的 `ON DELETE CASCADE` 会在删父表时
  静默清空子表（见 migrations.md）。

## 23. 用量账本（v1 网关口径）的边界

- **只记录网关可观测维度**：分钟级 HTTP 聚合（路由分类、状态类、耗时、会话用户、Open API
  Key）与租户容器运行区间；token 数、模型、工具调用、成本只在租户 home 卷的 dsh 会话文件里，
  由离线脚本读取，不在账本内。
- **崩溃最多丢一个刷盘窗口**（默认 30 秒）；进程正常关闭会最终冲刷。
- **运行时长为网关观测口径**：容器自愈、网关停机期间的启停由启动对账近似，`reconcile`
  区间的时间边界是估算值；WebSocket 升级不计入请求数。
- **项目/组织归属按当前关系回算**：历史窗口内的成员变更、主岗调整不会还原；API 的
  `approximation` 字段与管理台提示会明示。
- **无逐请求明细**：没有 IP、UA、查询串、requestId；排障仍用结构化请求日志。
- **单网关副本前提不变**：分钟桶与区间在本地 SQLite，多副本部署会共同写同一库。
- **Open API `/usage` 端点延后**：账本数据已具备，端点与管理台属下一增量。
  详见 [usage.md](usage.md)。

## 24. 用户首页与上手引导的边界

实现与接口矩阵见 [user-home.md](user-home.md)。

- **会话导出/分享未做**：`/home` 只提供进入工作区、凭据自检与起步样例提示词；把 dsh 会话
  结论导出、分享或沉淀到上下文/知识库需要租户 home 卷访问设计，留作后续增量。
- **样例目录是静态代码**：起步样例写死在 `apps/gateway/src/starter/catalog.ts`，按角色有效
  能力（`skills` / `mcpServers`）做纯函数过滤；没有管理台编辑样例题面/顺序的界面。管理员改
  角色能力即可改变用户可见样例（下一次 `GET /api/me/home` 立即生效），但容器内 skill / MCP
  供给仍按 §10 在下次进入工作区时同步/重建，首页显示可能先于容器生效。目录截断为最多 6 条，
  能力较多的角色只能看到靠前类别的样例。
- **工作区状态是 `tenant_state` 的只读近似**：`GET /api/me/home` 只调用
  `TenantService.statusFor` 读库/内存，不 inspect Docker、不启动/重建/停止容器、不写
  `tenant_state`；状态可能滞后于容器真实状态（例如手工 `docker rm` 或启停过渡中）。`workspace`
  为 `null` 表示本部署未接入租户运行时（`deps.tenants` 缺失 / `DOCKER_PROXY_URL` 未配置）或
  状态读取失败，不代表工作区异常。
- **启动页 503 仍是轮询刷新**：`/t/` 未就绪时返回 503 HTML，浏览器靠
  `<meta http-equiv="refresh" content="2">` 每 2 秒重载轮询，没有 SSE/WebSocket 推送；令牌行
  被日志挤出或网关重启等场景会一直停在启动页（见 §9）。启动页只提供状态文案与「返回我的首页」
  链接，不提供自助重试/重启按钮。
- **用户自助动作未包含**：不提供用户自助重启/停止工作区、「我的用量」页、个人资料/SSO 自助
  绑定；首页的「我的密钥」「我的上下文」「安全」等仍链接既有页面。
- **无新增用户行为埋点**：不记录样例点击/复制等前端事件；进入 `/home` 产生的
  `GET /api/me/home` 与 `GET /api/me/secrets` 按既有用量账本计入 `api` 请求，`/home` 页面
  本身由 admin-ui nginx 托管（见 [usage.md](usage.md)）。
- **凭据自检只读元数据**：`/home` 通过 `GET /api/me/secrets` 只显示已配置/未配置，不读取或
  展示任何凭据值；主密钥未配置时该接口 503，首页降级显示「凭据功能暂不可用」但其余区块正常
  （见 §11）。
