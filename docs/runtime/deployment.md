# 租户运行时部署与运维

本文件说明如何用 `docker-compose.yml` 在一台共享服务器上部署 hundred-artisans：控制面（`gateway` + `admin-ui`）
与租户运行时驱动（`docker-proxy`）。每用户的 dsh 容器由网关在运行时创建，不在 compose 里静态声明。

## 组件与网络

| 服务 | 作用 | 宿主端口 |
|------|------|----------|
| `admin-ui` | 管理页（nginx），`/api` 反代 `gateway:8080` | `${HA_ADMIN_UI_PORT:-8081}:80` |
| `gateway` | 登录网关、租户驱动、`/t/` 反代，容器名固定 `hundred-artisans-gateway` | `127.0.0.1:${HA_GATEWAY_PORT:-8080}:8080` |
| `docker-proxy` | 受限 Docker API 代理，只放行租户容器所需的接口 | **不发布端口**，仅在 `control` 网络内可达 |

网络按用途拆成两个：

- `control`（`internal: true`，子网 `172.30.0.0/24`）：只有 `gateway` 与 `docker-proxy`。该网络不连外网。
- `front`（子网 `172.31.0.0/24`）：只有 `gateway` 与 `admin-ui`。

`docker-proxy` 不接入 `front`，除网关外没有任何服务能访问它；`TRUST_PROXY` 因此指向 `front` 子网
`172.31.0.0/24`（admin-ui 的 nginx 从这里访问网关）。

- `docker-proxy` 通过只读挂载 `/var/run/docker.sock` 访问 Docker，真正的能力收窄在
  `apps/docker-proxy/src/allowlist.ts`；`:ro` 不限制通过 socket 的 API 写操作。
- 容器内以 `node` 用户运行，而 socket 通常是 `root:<docker gid> 0660`，因此必须把宿主机 socket 的 gid
  加到 `group_add`（`DOCKER_SOCK_GID`），否则代理连不上 Docker，网关侧表现为租户接口 502。
- 网关**不挂载** Docker socket，只能经 `DOCKER_PROXY_URL=http://docker-proxy:23750` 访问代理。
- 代理只允许容器名等于 `DOCKER_PROXY_GATEWAY_CONTAINER` 的网关接入租户网络，这个值必须和
  `gateway` 的 `container_name` 逐字一致（两者都是 `hundred-artisans-gateway`）。

## 首次部署

### 1. 准备环境变量

复制模板并按注释填写；**令牌只写进 `.env`（已被 `.gitignore` 忽略），不要提交、不要打进镜像**：

```bash
cp .env.example .env
# 生成共享令牌（gateway 与 docker-proxy 两侧用同一个值）
printf 'DOCKER_PROXY_TOKEN=%s\n' "$(openssl rand -hex 32)"
# 取宿主机 docker socket 的 gid（通常是 999 或 998）
stat -c %g /var/run/docker.sock
```

把上面两条命令的输出分别填到 `.env` 的 `DOCKER_PROXY_TOKEN` 与 `DOCKER_SOCK_GID`；再设置
`TENANT_PUBLIC_BASE_URL` 为网关对外可达的绝对 http(s) 地址（例如 `https://dsh.example`）。

`docker compose` 会在上述变量缺失时直接报错退出（fail closed），不会用空令牌、错误分组或
空基址启动。网关在 `NODE_ENV=production` 下还会拒绝 `localhost` / `127.0.0.1` / `::1` 这类回环基址：
租户容器广告出去的地址必须能从浏览器访问。仅本机冒烟时，也请填宿主可达的地址（如
`http://192.0.2.10:8080`），并在 `TENANT_TRUSTED_HOSTS` 里按需补上 `localhost:8080` 等实际访问的 authority。

数据全部用命名卷：SQLite 在 `hundred-artisans-data`，每用户 home 在网关运行时创建的
`hundred-artisans-home-<uid>`；不使用宿主绑定目录。

用量账本（迁移 016）默认即可工作；如需调刷盘间隔或明细保留天数，在 `.env` 设置
`HA_USAGE_FLUSH_MS`（默认 30000）与 `HA_USAGE_RETENTION_DAYS`（默认 120，必须 ≥ 92），
详见 [usage.md](usage.md)。

### 2. 导入镜像（离线/内网，不拉外网）

本仓库的部署环境不访问外网镜像仓库。三种镜像（`hundred-artisans-gateway`、`hundred-artisans-admin-ui`、
`hundred-artisans-docker-proxy`）以及租户运行时镜像
`${RUNTIME_IMAGE:-hundred-artisans-runtime:0.2.2-rc.5}` 都需要预先 `docker load`：

```bash
docker load -i hundred-artisans-images.tar          # 控制面 + docker-proxy
docker load -i hundred-artisans-runtime-0.2.2-rc.5.tar
docker images | grep hundred-artisans-
```

租户容器由驱动按镜像名直接 `create`，代理白名单里**没有**镜像拉取接口，因此运行时镜像缺失时
租户启动会失败，而不会自动 pull。

> 在本机构建镜像时（开发机）可以 `docker compose build`；生产环境只导入 tar 包。

### 3. 启动

```bash
docker compose up -d
docker compose ps
curl -fsS http://127.0.0.1:8080/healthz      # {"status":"ok"}
curl -fsS http://127.0.0.1:8080/readyz       # 依赖就绪：db/secrets/docker，任一 failed 返回 503
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8081/   # 200
```

创建初始管理员（密码从 stdin 读入）：

```bash
printf '%s\n' '<your-strong-password>' \
  | docker compose exec -T gateway node dist/cli/bootstrap-admin.js --username admin --password-stdin
```

### 4. 对外入口

- 生产环境在前置反向代理（nginx/TLS）终止 HTTPS，并把 `COOKIE_SECURE` 设为 `true`。
  compose 里该值是 `${COOKIE_SECURE:-false}`，可以直接在 `.env` 覆盖；`TENANT_PUBLIC_BASE_URL`
  为 `https://…` 时，回传浏览器的 dsh 租户 Cookie 会自动带 `Secure`（两者独立）。
- 管理页与租户入口建议从同一个外部域名暴露：`/api/`、`/t/` 走 `gateway:8080`，其余走 `admin-ui`。
  `TENANT_PUBLIC_BASE_URL` 填外部可达基址（例如 `https://dsh.example`），它决定租户容器的
  `HA_PUBLIC_URL`；`TENANT_TRUSTED_HOSTS` 留空时自动取该 URL 的 host。
- **当前 wiring 限制**：`admin-ui` 的 nginx 只反代 `/api/`，不反代 `/t/`。租户入口必须由外层 nginx
  把 `/t/` 直接转给网关端口（dev 的 36.241:18084 即此接线），或直连
  `http://127.0.0.1:${HA_GATEWAY_PORT:-8080}/t/<username>/`；不能经由管理页端口访问。
  管理页端口本身只是管理入口，不是唯一对外入口。
- **来源 IP / 登录限流**：外层 nginx 现在会追加 `X-Forwarded-For`，但 `admin-ui` 自带的 nginx 用
  `$remote_addr` 覆盖 XFF。因此经管理页到达网关的请求，网关看到的客户端是 admin-ui 容器（或外层代理）
  地址，按 IP 的登录限流键落在代理 IP 上。需要按真实客户端限流时应让 admin-ui 透传 XFF 或改为直连网关。
- **退出登录**：dsh 租户界面自身没有退出入口，网关在其根页面（`/t/<username>/` 的 HTML）里注入
  一个「退出登录」表单按钮，提交到网关的 `/logout`（GET/POST）。外层 nginx 必须显式把
  `location = /logout` 转给网关，**不能**落到 admin-ui 静态站（POST 会 405）：
  ```nginx
  location = /logout {
      proxy_pass http://<gateway>/logout;
      proxy_set_header Host $http_host;
  }
  ```
  管理台自己的退出走 `/api/auth/logout`（经 admin-ui 的 `/api/` 反代），不依赖这条规则。
- `HA_GATEWAY_PORT` 默认只绑定 `127.0.0.1`，不要改成对外监听。

### 5. 模型配置（可选）

不配置时租户 dsh 能登录但**没有可选模型**（空下拉）。配置两个 `.env` 键即可：

- `TENANT_MODEL_PATCH_B64`：单行 base64 的 dsh `--patch` YAML，通常包含 `llm-pi-ai` 的
  provider 列表和 `agent-default-model`。示例内容见 `docs/runtime/known-limits.md` §2。
- `TENANT_MODEL_API_KEY`：patch 里 provider 的 `apiKeyEnv: NAME` 这一项引用的实际 key；
  入口脚本会把它导出成 `NAME` 再启动 dsh。`apiKeyEnv` 只支持第一个。

**图片输入（贴图）开关**：dsh 按模型声明的输入模态决定是否允许贴图。模型条目没写 `input`、
provider 也没写 `defaultInput`、且模型不在 pi-ai 内置 catalog 里时，默认按 `[text]` 处理——UI 会
提示「当前模型不支持图片，请切换支持图片的模型」。公司网关的自定义模型需在 provider 上声明
`defaultInput: [text, image]`（或逐模型写 `input: [text, image]`）：

```yaml
      enterprise-gateway:
        # ...
        baseURL: http://198.51.100.30:13000/v1
        defaultInput: [text, image]
        models:
          - id: glm-5.2
            # ...
```

2026-12-14 用四象限颜色测试图实测 dev 网关四个模型均可正确读图：`glm-5.2`（实际由
`glm-5.3-flash` 服务）、`deepseek-v4.1-flash`、Kimi K2.6（实际由 `deepseek-v4.1-flash` 服务）、
`qwen3.8-27b-fp8`；其中 `glm-5.2` 读较大图片偶发超时（>150s），图片任务建议走 `auto` /
`deepseek-v4.1-flash`。dev 的 `.env` 中 `TENANT_MODEL_PATCH_B64` 已包含该项（改后同样需重建
gateway 与租户容器才生效）。

```bash
# 在本机生成（内容含 key，不要提交/粘贴到日志）：
base64 -i model.patch.yml | tr -d '\n'
```

改完后 `docker compose up -d --force-recreate gateway`，并**重建租户容器**（管理端重启不算重建，
环境变量只在 create 时注入）；`./scripts/dev/e2e-tenant.sh` 会自动验证整条链路。

排查：`docker exec <tenant> sh -c 'ls /tmp/team-model.patch.*; ps -eo args | grep "[d]sh web"'`
应看到 `--patch /tmp/team-model.patch.<random>`；`/proc/<dsh pid>/environ` 里应有 `apiKeyEnv`
指定的变量。容器日志出现 `unknown option '--patch'` 说明入口脚本参数顺序被改坏。

#### 5.1 模型自动路由（`model: auto`）

租户运行时内置一个零依赖的 OpenAI 兼容路由层（`apps/runtime/model-router/`），入口脚本会：

1. 从模型 patch 读出原 `baseURL`（真实公司网关），把 patch 里的 `baseURL` 改写成
   `http://127.0.0.1:${MODEL_ROUTER_PORT:-3090}/v1`；
2. 后台启动路由层并把原地址通过 `MODEL_ROUTER_UPSTREAM` 传给它；
3. 等 `/healthz` 就绪后才启动 dsh（10 秒起不来会在容器日志明确报错）。

patch 里把 `auto` 加进 provider 的 `models` 并设成 `agent-default-model`，用户默认就走自动模式；
显式选其它模型时路由层原样透传。当前策略（`apps/runtime/model-router/policy.mjs`）：

| 条件 | 模型 | reason |
|---|---|---|
| 带工具且 tool 消息 ≥ 4 / 消息 ≥ 10 / 输入 ≥ 24k tokens | `qwen3.6-35b-fp8` | `agent-loop` |
| 输入 ≥ 60k tokens | `qwen3.6-35b-fp8` | `long-context` |
| 最后一条用户消息命中写作/文档关键词且无代码关键词 | `glm-5.3-flash` | `writing` |
| 命中代码/排障关键词 | `qwen3.6-35b-fp8` | `code-question` |
| 其它（含图片；2026-12-14 实测可读图） | `deepseek-v4.1-flash` | `default` / `image-unverified` |

> 2026-12-04 实测公司网关（198.51.100.30:13000）存在渠道级模型重定向：`kimi-k2.6` 实际由
> `deepseek-v4.1-flash` 服务，`glm-5.1/5.2` 实际由 `glm-5.3-flash` 服务，`Rich-LLM-32B` 实际由
> `qwen3.6-35b-fp8` 服务。因此策略直接使用**原样服务**的模型名；网关侧若调整重定向需同步复核。

阈值可用 `MODEL_ROUTER_LONG_TOKENS` / `MODEL_ROUTER_CODE_TOKENS` 覆盖；`HA_MODEL_ROUTER=0`
可整体关闭（baseURL 保持原样，旧容器行为不变）。排障：容器日志以 `[model-router]` 开头的行会打印
每次 `auto -> <model> reason=… input≈… tools=…`，响应头 `x-model-router` 也带同样的决策。

### 6. 团队只读 DB 凭据（可选）

租户里的 `dbq` / `enterprise_db_schema`（`enterprise-ops` MCP）需要数据库口令才能只读取证。配置
`HA_DBQ_PASS`（`.env`，单行）后，网关把它以 `DBQ_PASS` 注入**每个**租户容器的环境变量：

- **只放团队只读账号的口令**，不要放个人账号口令或生产凭据；值是全员共享的（见 known-limits §15）。
- **口令不是充分条件**：`tools/dbq` 还需要 JDK 17 执行 `DbQ.java`，而 runtime 镜像只带 Node/Python；
  当前租户内 `dbq` / `enterprise_db_schema` 会直接提示「不含 JDK」。只读取证请在宿主机跑 `dbq`。
- 留空 = 不注入。此时容器内 `dbq` 仍按原有回退链读 `~/.dbq.env` / `ENTERPRISE_AI_PASS`（用户个人配置，
  网关不管理）。
- 与模型配置一样：环境变量只在容器 **create** 时注入，改完需重建租户容器才生效。
- 值为单行；含换行会被网关拒绝启动（避免容器 Env 写坏）。启动日志与审计只记录「是否配置」，
  绝不打印值。

```bash
# .env
HA_DBQ_PASS=<团队只读账号口令>
```

### 7. 租户容器 seccomp（`TENANT_SECCOMP`）

dsh 工作区默认沙箱 `workspace-write` 依赖 `bwrap` 创建**用户命名空间**（`unshare`/`clone`
带 `CLONE_NEWUSER`）。Docker 的默认 seccomp profile 会拦截这些系统调用，表现为容器内 bash 一启动
就报 `bwrap: No permissions to creating new namespace`，沙箱下的读写全部失败。

`TENANT_SECCOMP` 控制租户容器的 seccomp：

| 值 | 行为 |
|---|---|
| `default`（缺省） | 只加 `no-new-privileges:true`，与旧版一致；`workspace-write` 沙箱不可用 |
| `unconfined` | 额外加 `seccomp=unconfined`，`bwrap` 可用，`workspace-write` 正常工作 |

```bash
# .env（dev 当前采用）
TENANT_SECCOMP=unconfined
```

**验证必须跑 dsh 真正使用的探测命令**，不能只看 `bwrap --version` 或 `command -v bwrap`：

```bash
docker exec hundred-artisans-u-<username> \
  bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent -- true
# 期望：无输出、退出码 0
# 失败示例（dev 34.192，内核 4.19）：bwrap: Can't mount proc on /newroot/proc: Operation not permitted
```

`--unshare-pid` 之后挂载 `/proc` 需要内核允许在嵌套 PID 命名空间里挂载 procfs；dev 宿主内核
4.19（无 Landlock）上，即使 `seccomp=unconfined`（实测再加 `--cap-add SYS_ADMIN`）也会 EPERM，
只有 `--privileged` 能通过。因此 `unconfined` 只是必要不充分条件：这类宿主上 `workspace-write`
仍不可用，需要升级到支持 Landlock 的内核（≥5.13）或经安全评审后调整容器/沙箱方案（见
[known-limits.md](known-limits.md) §16）。

取舍：`unconfined` 放宽的是**容器内**的系统调用面，容器仍以非 root 运行、没有 docker socket、
只挂自己的 home 卷，但它不再是额外的内核攻击面收敛层，因此只应在受控的团队租户宿主上使用。
代理侧（`apps/docker-proxy`）的 `HostConfig.SecurityOpt` 白名单只放行
`no-new-privileges[:true]` 与 `seccomp=unconfined`，其它值（例如自定义 profile 路径）一律拒绝。
修改后需重建租户容器才生效（`HostConfig` 只在 create 时下发）。

## 日常运维

### 空闲回收

- 每个租户容器在 `IDLE_STOP_MINUTES`（默认 30 分钟）无活动且没有活跃 WebSocket 时被自动停止，
  审计事件为 `tenant.idle_stop`。只扫描 `running` 状态的容器，`starting`/`error` 不参与回收。
- 用户下次访问 `/t/<username>/` 时按需重建/启动容器（冷启动需要等待）。
- 空闲回收只停止容器，**不删除**容器和卷；`docker compose restart gateway` 不影响已运行的租户容器。

### 重启与停止

```bash
docker compose restart gateway          # 只重启控制面
docker compose stop docker-proxy        # 停代理后租户接口不可用（控制面登录不受影响）
docker compose down                     # 停止并删除容器/网络，保留命名卷
docker compose down -v                  # 只删除 compose 声明过的卷（SQLite hundred-artisans-data）
```

- `docker compose down -v` **不会**删除租户 home 卷 `hundred-artisans-home-<uid>`：这些卷由网关在
  运行时创建，没有写进 compose 的 `volumes:`。确需删除时用 `docker volume rm <卷名>`。
- 管理页「停止」只停现有容器；「重启」会走完整 ensure——镜像 ID 变化时按新镜像重建容器，
  否则只重启现有容器（2026-12-04 实测：同 tag 导入新镜像后重启，容器已换成新镜像）。

### 日志位置

```bash
docker logs -f hundred-artisans-gateway          # 网关（含租户驱动与空闲回收）
docker logs -f hundred-artisans-docker-proxy     # 代理（只记录错误码，不记录令牌）
docker logs -f hundred-artisans-u-<username>     # 单个租户的 dsh 容器
docker compose logs -f admin-ui
```

代理与网关都不会把令牌写进日志。

### 指标与就绪

- `/readyz`（公开）：DB 可写、secrets 主密钥、docker-proxy 连通三项依赖；`failed` 返回 503，
  `disabled`（未配置主密钥 / 未启用租户入口）不算失败。
- `/metrics`（管理员会话，或配置 `HA_METRICS_TOKEN` 后的 Bearer 令牌）：Prometheus
  text 0.0.4，包含 HTTP 请求计数/时延直方图、登录结果、用户与活动会话数、库大小、就绪状态
  与供给检查指标。生产建议配置令牌，只在内网暴露。
- `HA_LOG_LEVEL`（默认 `info`）启用结构化 JSON 请求日志：每个请求一行 `http_request`
  （路由模板/状态/耗时/用户 id），不记录查询串、请求头与正文；健康探针不写日志。
  查看：`docker logs -f hundred-artisans-gateway | grep http_request`。

完整指标清单、抓取与告警示例见 [observability.md](observability.md)。

### 使用观测（`scripts/dev/usage-report.sh`）

只读聚合试点使用情况，回答「谁在用、用得怎样、工具坏在哪」：

```bash
scripts/dev/usage-report.sh --days 7          # 在 Mac 上直接跑：自动经跳板机推到 34.192
scripts/dev/usage-report.sh --days 0 --errors 5   # 全部历史 + 前 5 条工具错误摘录
```

输出：登录覆盖与按天活跃（`login_sessions.last_seen_at` 近似口径）、有对话的会话与
turn/step、工具调用次数与错误率（Top 工具）、压缩与审批结果、token 用量（projcache
`tokenUsage.totals`）。隐私口径：默认只有计数与工具名，**不输出**会话标题、用户输入、
模型输出或任何凭据；`--errors N` 才打印前 N 条工具错误原文（单行、截断 120 字符，取自
tool/result 的 isError 文本；打印前对 `password/token/secret/authorization` 等模式打码）。
脚本不写任何文件、不改任何状态。

口径要点：窗口按**事件时间**（`session.v4.jsonl` 每行的 `time`）过滤，跨天续聊的会话只计
窗口内事件并标「窗口内续聊」；扫描所有 `--home-dsh-workspace*` 目录（不只 `enterprise` 之外
的默认工作区）。token 为 projcache 累计值，只有**窗口内仍有事件**的老会话才标「会话累计」
并入统计；projcache 的 mtime 会被租户启停时的缓存刷写更新，不能当作续聊判据，无事件的
历史累计值只提示数量、不计入。「最近 7 天」趋势固定按 7 天查询（`--days` 更小、更大或 0 都不改变窗口）。
零 turn 日若窗口内存在空会话（有事件但 0 turn，例如打开会话未对话或开发自测），摘要行会
给出空会话数，便于区分「无人来」与「来了但没形成对话」。

#### 每日复盘（launchd `com.hundred-artisans.hundred-artisans-usage-review`）

Mac 上每天 **19:07** 自动运行 `scripts/dev/usage-review-nightly.sh`：

1. 生成当日聚合报告 `temp/usage-review/<日期>-usage-report.txt`（`--days 1 --errors 15`）；
2. 用 headless `claude -p`（提示词 `scripts/dev/usage-review-prompt.md`）读报告、按需抽样
   会话事件流，产出 `temp/usage-review/<日期>.md`（P0/P1/P2 清单 + 今日修复 + 待授权）并维护
   `LEDGER.md` 跨天台账；
3. 允许低风险修复：hundred-artisans 与工作区 `scripts/deploy`、`.claude/skills` 内的工具链/文档/测试，
   必须有单测；发 dev 前检查近 30 分钟是否有活跃用户，有则只构建不部署；E2E 失败即回滚并记录。

约束与操作：

- agent 以 `--permission-mode auto --permission-prompts none` 运行：权限分类器拦下的动作自动拒绝，
  只能进清单「待授权」；**不会**合并/推送、碰生产、改安全姿态或读写凭据。
- 观察：`tail -f ~/Library/Logs/hundred-artisans-usage-review/$(date +%F).log`；产出在 `temp/usage-review/`
  （gitignored）。清单只含聚合口径与 ≤120 字符错误摘录，不落对话正文。
- 暂停 agent 只采集：`touch ~/.hundred-artisans-usage-review.collect-only`。
- 手动触发：`launchctl kickstart -k gui/$(id -u)/com.hundred-artisans.hundred-artisans-usage-review`。
- 只跑报告：`--collect-only`；演练（plan 模式，不改动）：`--drill`；自检 launchd 环境：`--smoke`。
- 卸载：`launchctl bootout gui/$(id -u)/com.hundred-artisans.hundred-artisans-usage-review` 后删除 plist。
- launchd 必须用 `/bin/bash` 启动脚本（用 `/bin/zsh` 会让 `BASH_SOURCE` 失效、`ROOT` 变空）。

### 数据与备份边界

> 日常备份与恢复用脚本：`scripts/dev/backup.sh`（在线备份 + 卷打包 + systemd timer）与
> `scripts/dev/restore.sh`（一键恢复），用法、保留策略与演练见
> [backup-restore.md](backup-restore.md)。下面的手工命令保留给排障与无脚本环境。

| 数据 | 位置 | 备份方式 |
|------|------|----------|
| 账号/角色/会话/审计 SQLite | 命名卷 `hundred-artisans-data`（容器内 `/data/hundred-artisans.db`，WAL 模式） | 停→拷→起，见下方命令 |
| 每用户 home | 命名卷 `hundred-artisans-home-<userId>`（挂到容器内 `/home/artisan`） | 逐卷打包，见下方命令 |
| 租户网络 | Docker 网络 `hundred-artisans-u<userId>` | 可重建，无需备份 |

SQLite（先停网关确保 WAL 已 checkpoint，拷完再启动）：

```bash
docker compose stop gateway
DATA_VOL="$(docker volume ls -q --filter name=hundred-artisans-data$)"
[ -n "$DATA_VOL" ] || { echo "data volume not found" >&2; exit 1; }
docker run --rm -v "$DATA_VOL":/data -v "$PWD":/backup alpine tar czf /backup/hundred-artisans-data.tgz /data
docker compose start gateway
```

单个用户的 home（`--filter name=...$` 是精确后缀匹配，不能用前缀 `grep`，否则 `home-3` 会命中 `home-30`）：

```bash
HOME_VOL="$(docker volume ls -q --filter name=hundred-artisans-home-3$)"
[ -n "$HOME_VOL" ] || { echo "home volume for userId 3 not found" >&2; exit 1; }
docker run --rm -v "$HOME_VOL":/home -v "$PWD":/backup alpine tar czf /backup/home-3.tgz /home
```

- 临时拷贝 SQLite 时必须同时带上 `hundred-artisans.db`、`hundred-artisans.db-wal`、`hundred-artisans.db-shm` 三个文件。
- 迁移在网关启动时自动执行，无需手工建表；迁移安全（checksum、迁移前自动快照、升级失败自动
  回滚镜像与数据）见 [migrations.md](migrations.md)。迁移前快照保存在数据卷的
  `migration-backups/` 目录，属于升级回滚点，不算日常备份。

## 登录与入口

所有人共用同一个登录页：`<TENANT_PUBLIC_BASE_URL>/login`（由 admin-ui 托管）。
登录成功后：管理员进入管理台（`redirect ?? /users`）；普通用户默认进入 `/home`，若 `redirect`
指向本人工作区（`/t/<username>` 或 `/t/<username>/…`）则整页跳转到该路径（裸 `/t/<username>`
规范为带尾斜杠的 `/t/<username>/`；网关对裸入口本身也会 308），指向他人 `/t/` 时
回到 `/home`，其它同源安全路径保留（规则见 [authentication.md](authentication.md)，OIDC/LDAP
网关响应同样适用）。匿名访问 `/t/…` 的浏览器导航（`Accept: text/html` 的 GET/HEAD）会被 302
到 `/login?redirect=…`，登录后按上述规则处理；其它请求与 WebSocket 握手保持 401。外层 nginx
需要把 `/login` 一起指到 admin-ui（与 `/` 同一条规则即可）。

## 用户与角色开通

两个脚本都走管理 HTTP API、幂等、可重复执行；管理员密码从本地 600 文件读取，不落脚本参数。

```bash
# 1) 角色树 + 能力模板（按名字匹配，只补缺、重写能力与审批关系）
python3 scripts/dev/seed-enterprise-roles.py \
    --base-url http://<入口> --admin admin --password-file ~/.hundred-artisans-plan02-admin.pw

# 2) 批量开用户：CSV 列 username,displayName,role（role 用角色名，大类/小类均可）
python3 scripts/dev/seed-enterprise-users.py \
    --base-url http://<入口> --password-file ~/.hundred-artisans-plan02-admin.pw \
    --csv <用户表>.csv --out ~/.hundred-artisans-plan02-initial-passwords.csv [--dry-run]
```

- 角色树：产品/产品经理、项目经理、开发/开发经理/后端开发/前端开发、测试/测试经理/测试工程师、
  运维/运维工程师；子角色按字段继承父级能力（数组整体替换），审批角色必须是祖先。
- 新建用户密码由脚本随机生成（16 位字母+数字），只写 `--out`（0600），**不打印**；首次登录
  `mustChangePassword=true`，必须先改密。已存在的用户名跳过，可安全重跑。
- 用户首次访问 `/t/<username>/` 时网关才创建其租户容器（冷启动），管理台可看状态列。

## 角色与 skill

角色决定进入工作区时能看到哪些 skill。skill 包随运行时镜像分发到 `/opt/hundred-artisans/skills/`，
入口脚本按网关下发的 `HA_SKILLS`（排序后的逗号串）把它同步到容器内
`$DSH_HOME/skills/<name>` 与 `~/workspace/enterprise/.claude/skills/<name>` 两处。
角色变更后，网关在下次进入工作区时比对容器标签 `hundred-artisans.skills`，不一致就**删除并重建**
容器（home 卷与已保存凭据保留）。

所有角色额外包含 `tencent-docs`、`tencent-meeting-mcp`（腾讯文档 / 腾讯会议，使用与 Token 指引见
[tencent-skills.md](tencent-skills.md)）；下表只列 enterprise 系 skill。

| 角色 | enterprise 系 skills |
|------|--------|
| 产品、产品经理、项目经理、测试、测试工程师 | `enterprise-lifecycle` |
| 开发、后端开发、前端开发 | `enterprise-lifecycle`、`enterprise-code-scan`、`enterprise-deploy` |
| 开发经理 | 开发三项 + `enterprise-ticket`、`enterprise-launch-merge` |
| 测试经理 | `enterprise-lifecycle`、`enterprise-code-scan` |
| 运维、运维工程师 | `enterprise-deploy`、`enterprise-ticket`、`enterprise-launch-merge` |
| 管理员 | 全部 5 个 enterprise 系 + 腾讯两项 |

产品/产品经理/项目经理使用 `workspace-write` 并带 `write`/`edit`，`shell` 仍为 `false`；
测试/测试经理/测试工程师同样改为 `workspace-write` 并带 `write`/`edit`，但 `shell` 继承根节点
`测试` 的 `true`。这样 `enterprise-lifecycle` 能产出需求/测试文档、`enterprise-code-scan` 能写扫描报告。

更新种子脚本后重新 seed（幂等，按角色名匹配；管理员角色的 skills 单独补齐）：

```bash
# 先 dry-run：只登录并列出将创建/更新的角色，不写数据
python3 scripts/dev/seed-enterprise-roles.py \
    --base-url http://198.51.100.20:18084 \
    --admin admin --password-file ~/.hundred-artisans-plan02-admin.pw --dry-run

# 正式写入角色树、能力模板与管理员 skills
python3 scripts/dev/seed-enterprise-roles.py \
    --base-url http://198.51.100.20:18084 \
    --admin admin --password-file ~/.hundred-artisans-plan02-admin.pw
```

验证：

```bash
# 1) 管理页 /roles 抽查角色能力（只要看到 skills 与上表一致即可）；
# 2) 用户进入工作区后，容器内两处布局都存在且只含该角色的 skill
docker exec hundred-artisans-u-<username> sh -c \
  'ls "$DSH_HOME/skills"; ls ~/workspace/enterprise/.claude/skills'
# 3) 期望指纹（排序逗号串），角色改动后应与容器标签一致
docker inspect hundred-artisans-u-<username> \
  --format '{{ index .Config.Labels "hundred-artisans.skills" }}'
# 4) 脚本工具链可用
docker exec hundred-artisans-u-<username> sh -c 'python3 --version; ls ~/workspace/enterprise/scripts/deploy'
```

角色能力只是**使用体验上的分发**，不是安全边界；详见 [known-limits.md](known-limits.md)。

## MCP 服务（enterprise-gitlab / enterprise-oag / enterprise-ops）

角色能力里的 `mcpServers` 只认这三个名字，网关把它们渲染成 dsh 的 `@deepseek-ai/dsh-mcp-client`
行（固定顺序，改数组顺序不会触发重建）。凭据全部来自**个人密钥**，不读共享实例的 `creds/`：

| server | 工具面 | 凭据（「我的密钥」） | 容器内落点 |
|--------|--------|---------------------|------------|
| `enterprise-gitlab` | 只读 GitLab：分支/提交/对比/MR | GitLab PAT（`gitlab-pat`） | `~/.git-credentials` |
| `enterprise-oag` | OAG(Jira) 工单：读工单/搜索/预览追加；写工具默认关闭 | OAG PAT（`oag-pat`） | `~/.oag-token` |
| `enterprise-ops` | 20 个只读工具：日志/健康/Nacos/库/Redis/知识库/代码检索/发布记录 | dev 运维配置（`deploy-env`） | `~/.enterprise-deploy.env` |

`enterprise-ops` 在租户内以 `ENTERPRISE_MCP_READONLY=1` 启动，只有只读工具（写工具连 schema 都不下发）；
`enterprise-oag` 不设 `ENTERPRISE_ALLOW_WRITE`，`oag_append_block`/`oag_attach` 会明确拒绝。
网关渲染的关键环境变量：

```
ENTERPRISE_KB_INDEX=/opt/hundred-artisans/toolkit/mcp/kb_index.json   # 镜像内知识库索引（构建期快照）
ENTERPRISE_SRC_ROOT=/home/artisan/workspace/enterprise               # code_grep/code_read 的源码树
ENTERPRISE_LOGQ_URL=http://198.51.100.10:30991             # 容器内 127.0.0.1 不是宿主
```

启用方式：角色的 `mcpServers` 由 seed 脚本维护（`开发/测试/运维` 均为三项），
重新 seed 后，角色能力变化会通过能力指纹触发租户**重建**（home 卷与凭据保留）：

```bash
python3 scripts/dev/seed-enterprise-roles.py --base-url http://198.51.100.20:18084 \
    --admin admin --password-file ~/.hundred-artisans-plan02-admin.pw
```

验证（任一租户）：

```bash
CT=hundred-artisans-u-<username>
docker exec "$CT" sh -c 'printf %s "$HA_ROLE_PATCH_B64" | base64 -d' | grep -E 'mcp-enterprise-(gitlab|oag|ops)'
docker exec "$CT" sh -c 'python3 /opt/hundred-artisans/toolkit/mcp/enterprise_ops_mcp.py </dev/null'  # 仅确认能启动
```

局限：`kb_index.json` 是**构建期快照**，知识库更新后要重新构建 runtime 镜像；源码检索要用户
先在工作区跑 `enterprise-workspace-init` 克隆仓库；`enterprise_logs`/`enterprise_jenkins` 等子命令依赖
`deploy-env` 里的跳板机配置，且容器内没有 `expect`，个别脚本不可用（用 `enterprise_log_tid` 等
HTTP 工具替代）。

## 多项目与企业集成（004 迁移）

多项目、项目成员、7 个固定企业系统的非敏感集成配置与能力就绪视图随 `gateway` + `admin-ui`
一起交付，**没有新增服务、端口或必填环境变量**；设计与权限模型见
[projects-and-integrations.md](projects-and-integrations.md)。

- **迁移**：`004-projects.sql` 在网关启动时自动执行，纯增量建 `projects` / `project_members` /
  `project_integrations` 三表并回填默认项目；无需手工 SQL。数据仍在同一个 SQLite 卷
  （dev 为 `hundred-artisans-plan02_hundred-artisans-data`），随现有备份策略一起备份。
- **出包与部署**：只重发控制面两个镜像，不动租户运行时镜像，也不动 plan-01：

  ```bash
  IMAGES="gateway admin-ui" scripts/dev/ship-images.sh
  scripts/dev/deploy-gateway.sh
  ```

- **可选探测/深链环境变量**（未配置时对应系统探测为 `not_checked`、无深链，不是故障）：

  ```text
  HA_PROBE_GITLAB_URL / HA_GITLAB_WEB_URL
  HA_PROBE_JENKINS_URL / HA_JENKINS_WEB_URL
  HA_PROBE_MAIL_URL / HA_MAIL_WEB_URL
  ```

  OAG、腾讯会议、腾讯文档使用 registry 内的固定 URL；`enterprise-ops` 不探测。
- **能力就绪**：概览只读数据库，不需要 Docker；显式供给检查要求网关接入了租户运行时
  （`DOCKER_PROXY_URL`，正常部署已有）。未接入时接口仍返回 200，但 `tenantsAvailable=false`，
  检查结果为 `unknown` + `tenants_unavailable`。检查只读容器标签，不重建容器。
- **验证**：登录管理页出现「项目」入口；`GET /api/projects` 至少返回「默认项目」；项目详情
  的集成页签在未探测时显示 `not_checked`；owner/admin 可执行「检测连通性」与能力供给检查。
- **回滚**：重新部署旧版 `gateway` / `admin-ui` 镜像即可；004 为纯增量迁移，旧网关忽略新表，
  数据卷保留且无需回退数据。
- **E2E**：`scripts/dev/e2e-projects.sh`（P01–P10）。与 `e2e-user-scenarios.sh` /
  `e2e-tenant.sh` / `e2e-capability-matrix.sh` **不得并发**，请排队执行。

## 分层上下文（005 迁移）

系统 / 角色 / 项目 / 用户四层笔记、`[[id]]` 链接、提议与版本历史随 `gateway` + `admin-ui`
交付；运行时注入（`AGENTS.md` 托管块）需要新的 `runtime` 镜像。设计与权限模型见
[context.md](context.md)。

- **迁移**：`005-context.sql` 在网关启动时自动执行，纯增量建 `context_notes` /
  `context_note_revisions` / `context_proposals` 三表，并 seed 三条系统笔记
  （`system/workspace`、`system/tool-contracts`、`system/safety`）。数据仍在同一个 SQLite 卷。
- **可选环境变量**：

  ```text
  CONTEXT_MAX_CHARS=12000                    # 每用户生效上下文总预算（字符）
  CONTEXT_EXPORT_DIR=/data/context-export    # Markdown 快照导出目录（容器内）
  ```

- **出包与部署**（完整能力需要运行时镜像）：

  ```bash
  IMAGES="gateway admin-ui runtime" scripts/dev/ship-images.sh
  scripts/dev/deploy-gateway.sh
  ```

  只发控制面（`IMAGES="gateway admin-ui"`）也能用管理台和 API，但旧 runtime 镜像不会把上下文
  写进容器；不设置 `RUNTIME_IMAGE` 指向新镜像时用户不会感知变化。
- **生效方式**：上下文在容器创建时经 `HA_CONTEXT_B64` 下发，entrypoint 写入
  `/home/artisan/.agents/AGENTS.md` 托管块。改笔记不会主动重启在用容器；下次访问/重启重建时，
  新指纹触发一次重建，新会话即生效（在聊会话不打断）。升级后首次访问会让有笔记的用户重建容器。
- **验证**：`/context` 页可见三条系统笔记；测试用户访问 `/t/<username>/` 后，
  `docker exec dsh-<username> grep -A3 'hundred-artisans:context:begin' /home/artisan/.agents/AGENTS.md`；
  `POST /api/admin/context/export` 后宿主机导出目录可见 `.md`、`_backlinks.md`、`_graph.json`。
- **回滚**：重新部署旧 `gateway` / `admin-ui` 镜像即可；005 为纯增量迁移，旧网关忽略新表。
  `runtime` 回滚到旧镜像后不再维护托管块，已写入的块会被 dsh 当作普通指令读入——如不希望保留，
  在回滚前手动清空该块。

## 公共知识库（012 迁移）

分类、Markdown 文章、全文搜索与四层范围随 `gateway` + `admin-ui` 交付；导入器在网关镜像内
（`/app/dist/cli/kb.js`）。设计与权限模型见 [knowledge-base.md](knowledge-base.md)。

- **迁移**：`012-knowledge-base.sql` 在网关启动时自动执行，纯增量建 `kb_categories` /
  `kb_articles` / `kb_article_revisions` 三表与导入幂等唯一索引；FTS5 trigram 索引由
  `KbStore` 启动时创建，不可用时自动降级 LIKE 并记告警。数据仍在同一个 SQLite 卷，
  随现有 `backup.sh` 备份。
- **升级注意**：升级前镜像会以 `prev-<时间戳>` 保留；网关启动时按既有迁移安全流程先做
  `migration-backups/pre-migrate-<时间戳>-from-011-to-012.db` 快照，失败自动回滚。
- **验证**：管理页出现「知识库」入口；`GET /api/kb/articles` 返回 200；`schema_migrations`
  含 `012-knowledge-base.sql`；容器内 `node /app/dist/cli/kb.js --help` 正常。
- **E2E**：`scripts/dev/e2e-kb.sh`（K00–K06，102 条断言，四层可见性 + 搜索/归档 + 渲染消毒 +
  导入器 dry-run/敏感拦截/幂等）。与其它 E2E 套件同样**不得并发**。
- **导入试点**：
  `docker exec <gateway> node /app/dist/cli/kb.js import --dir <容器内目录> --scope tenant --dry-run`，
  确认 created/skipped/blocked 预判后再去掉 `--dry-run`；敏感文件只报命中类型，不打印值。
- **回滚**：重新部署旧 `gateway` / `admin-ui` 即可；012 为纯增量迁移，旧网关忽略新表，
  数据卷保留。归档文章不会被重导入复活，回滚期间不要在旧版本上继续导入。

## 审计 2.0（006 + 007 迁移）

审计哈希链、请求上下文（IP / UA / request id）、配置变更前后快照与归档回放随
`gateway` + `admin-ui` 交付；机制细节见 [audit.md](audit.md)。

- **迁移**：`006-audit-chain.sql` 在网关启动时自动执行，纯增量给 `audit_events` 加 8 列，
  新建 `audit_chain_state` 单行表，并把迁移时刻已有行的最大 id 记为 `chain_start_id`
  （之前的历史行不参与链校验）。`007-audit-state-mac.sql` 给 `audit_chain_state` 加
  `state_mac` 列（链游标 HMAC；有密钥时的第一条写入播种，见 audit.md）。
- **可选环境变量**：

  ```text
  HA_AUDIT_HMAC_KEY=          # 链 HMAC 密钥（单行 ≥16 字符）；空则从 HA_SECRETS_KEY 派生
  HA_AUDIT_RETENTION_DAYS=180 # audit archive 默认截止天数
  HA_AUDIT_ARCHIVE_DIR=/data/audit-archive
  ```

- **在已有链的库上首次启用密钥**：写路径会拒绝为未播种的游标追加（fail closed）。先跑
  `audit verify` 审阅现状，再执行一次
  `node /app/dist/cli/audit.js state-mac init --adopt-existing-chain --yes-really`
  （会记录 `audit.state_mac.init` 事件）。全新库直接配置密钥即可，第一条写入自动播种。
  密钥轮换当前不受支持（单密钥模型），见 audit.md。
- **部署后验证**：

  ```bash
  docker exec hundred-artisans-plan02-gateway node /app/dist/cli/audit.js verify --json
  # 期望 {"ok":true,...}；管理台审计页「校验链」同结果
  ```

  注意：dev 现状不配置 `HA_AUDIT_HMAC_KEY` 而以 sha256 模式起步也能通过校验；
  生产建议配置独立密钥（见 audit.md「配置」）。
- **归档**：`node /app/dist/cli/audit.js archive --older-than-days 180 --apply`。
  归档目录位于 `hundred-artisans-data` 卷，`backup.sh` 已随快照打包（`audit-archive.tgz`），
  `restore.sh` 会一并恢复。
- **回滚**：重新部署旧 `gateway` / `admin-ui` 镜像即可；006/007 为纯增量迁移，旧网关忽略新列与新表。

## 共享项目知识库

所有租户容器共享**同一份只读**项目资料（来源 `enterprise/public_document`，公司内部 GitLab），
挂在容器内 `/home/artisan/knowledge`。宿主机上只保留一份副本，由运维同步；租户不能写入。

涉及三个配置，必须两两一致，否则网关创建租户会被代理 403 拒绝：

```bash
# .env（或 docker-compose 环境）
DOCKER_PROXY_KNOWLEDGE_MOUNT=/opt/hundred-artisans/knowledge:/home/artisan/knowledge:ro
HA_KNOWLEDGE_DIR=/opt/hundred-artisans/knowledge
```

- 代理只放行**这一条**宿主路径挂载（目标固定 `/home/artisan/knowledge`、必须 `:ro`）；
  未配置时代理拒绝任何宿主路径挂载，行为与之前一致。
- 网关把该目录拼成绑定挂载下发，并在容器标签 `hundred-artisans.knowledge`（绑定串的 sha256 前 16 位）
  里记下指纹。启用、停用或改路径后，租户在下次进入工作区时**删除并重建**（home 卷保留）。

### 数据同步（宿主执行）

`scripts/dev/knowledge-sync.sh` 在宿主把仓库同步到 `/opt/hundred-artisans/knowledge`：

```bash
# 首次克隆（约 26G，先确认可用空间；脚本不足 32G 会直接退出）
sudo scripts/dev/knowledge-sync.sh

# 日常增量更新 / 只看现状
sudo scripts/dev/knowledge-sync.sh
sudo scripts/dev/knowledge-sync.sh --status
```

- **凭据**：只读 deploy token 放 `/etc/hundred-artisans/git-credentials`（0600，内容
  `https://<user>:<token>@git.example.com`）；自签证书的 CA 放 `/etc/hundred-artisans/gitlab-ca.pem`。
  34.192 上的 CA 已于 2026-12-03 从服务端取回装好（`/etc/hundred-artisans/` 目录已建），
  验证方式：带该 CA 的 `git ls-remote` 会停在「要用户名」而不是证书错误——剩下的只差 token。
  脚本不打印凭据；宿主只能走 `git.example.com:443`（22 端口不通）。
- 同步后在知识库根部写 `KNOWLEDGE-README.md`（未纳入版本控制），说明来源与更新时间。

### 验证

```bash
# 容器内读到内容且只读
docker exec hundred-artisans-u-<username> sh -c 'ls /home/artisan/knowledge | head; touch /home/artisan/knowledge/x'
# 指纹应等于网关配置的绑定串摘要
docker inspect hundred-artisans-u-<username> --format '{{ index .Config.Labels "hundred-artisans.knowledge" }}'
```

## 租户工作区初始化

租户容器默认只有空的 `~/workspace/enterprise`（skill/工具链按角色同步），**没有** enterprise 各 GitLab
仓库的工作树。需要跑代码扫描、构建或部署时，在租户内执行 `scripts/deploy/enterprise-workspace-init`：
它按角色把所需仓库以浅克隆（默认 `--depth 1`）拉到 `$ENTERPRISE_WS`（缺省 `~/workspace/enterprise`），
仓库目录与工作区约定一致（`<root>/<repo>`）。`ENTERPRISE_Cmail_boot` 全历史约 8.1G，浅克隆是必需的。

网关把 `users.role_id` 对应的角色名写入容器环境 `HA_ROLE_NAME`，脚本据此查
`scripts/deploy/workspace-repos.json` 的 `roles` 表选择分组（显式 `--group` 优先）：

| 角色 | 分组 | 仓库 |
|------|------|------|
| 开发、后端开发、测试、测试工程师 | `backend-core` | ENTERPRISE_Cmail_boot、enterprise_cmail |
| 前端开发 | `frontend` | enterprise_mail_vue3、ENTERPRISE_Admin_vue3、ENTERPRISE_Operation_Resouece、enterprise-aiassistant-resource |
| 开发经理、测试经理 | `backend-core+frontend` | 以上两组 |
| 产品、产品经理、项目经理、运维、运维工程师 | `docs` | Docs |

```bash
# 默认按角色初始化（可重复执行，已存在的仓库跳过）
scripts/deploy/enterprise-workspace-init

# 只看计划 / 看现状 / 显式分组 / 更新已有仓库 / 指定深度
scripts/deploy/enterprise-workspace-init --dry-run
scripts/deploy/enterprise-workspace-init --status
scripts/deploy/enterprise-workspace-init --group backend
scripts/deploy/enterprise-workspace-init --update
scripts/deploy/enterprise-workspace-init --group backend-core --depth 20
```

- **凭据是前置条件**：脚本不接收口令，只使用网关写入的托管文件——`~/.ssh/hundred-artisans` +
  `~/.ssh/known_hosts`（SSH），或 `~/.git-credentials` 配合 `credential.helper store`（HTTPS）。
  两者都没有时报错并提示先在管理页「我的密钥」配置 GitLab PAT 或 SSH key。
- 幂等且不破坏性：已存在的目录一律跳过（`--update` 只做 `fetch --depth`），**从不删除**文件。
- 结果按 `OK <repo>` / `SKIP <repo>` / `FAIL <repo> <原因>` 逐行输出；任一仓库失败时退出码非 0。
  工作区所在磁盘可用空间不足 5 GiB 时只告警。

## 我的密钥

个人凭据（GitLab PAT/SSH 私钥、OAG PAT、企业授权码、部署环境配置）由用户在管理页「我的密钥」
自行填写，网关加密后写入该用户的 home 卷，保存即生效（不需要重启容器）；容器未启动时提示
「下次进入工作区生效」。用户可用 `curl` 看不到明文，管理台也没有查看/代填他人凭据的入口。

### 主密钥 `HA_SECRETS_KEY`

网关用 `HA_SECRETS_KEY`（base64 的 32 字节）加解密这些凭据：

- `scripts/dev/deploy-gateway.sh` 首次运行时执行 `openssl rand -base64 32`，生成
  `$HOME/.hundred-artisans-plan02-secrets.key`（600，单行）并打印**文件名**，**不打印值**。
- 该值只写进远端 `/home/deploy/hundred-artisans-plan02/.env`（600）。重复部署默认合并且只补缺失键；
  `RESET_ENV=1` 重写 `.env` 时也会保留远端已有的 `HA_SECRETS_KEY`。
- 传递链路：`.env` → compose 网关服务 `environment: HA_SECRETS_KEY=${HA_SECRETS_KEY:-}`
  → 网关进程环境变量。允许为空：为空时网关正常启动、其余功能可用，仅个人凭据接口 fail closed（503）。
  `scripts/dev/docker-compose.dev.yml` 只覆盖容器名/端口，`environment` 按服务与基座 map 合并，
  因此自动继承这一项。
- **不要随意轮换/删除这个文件**：主密钥一旦变化，已经保存的个人凭据将全部无法解密（页面会
  提示解密失败，用户需要重新填写）。确需轮换时，先在管理页通知用户重新录入，再更换密钥。
- 主密钥不进入镜像、仓库、日志或文档；缺失时凭据相关接口 fail closed（503），其余功能不受影响。

### GitLab 凭据：两种方式

管理页的 GitLab 卡片用两个页签区分 **PAT** 与 **SSH 私钥**，任选其一（两者同时配置时 SSH 优先，
PAT 保留但不生效）。

**方式 A：访问令牌（PAT，走 HTTPS）**

1. GitLab → 右上角头像 → **Preferences** → **Access Tokens** → 新建 token；
2. 勾选 `read_api` 与 `read_repository`（需要写仓时补 `write_repository`），设置有效期；
3. 复制生成的 token，粘贴到管理页 GitLab 卡片 → 保存；
4. 网关写入 `~/.git-credentials`（`https://oauth2:<token>@git.example.com`）与 `~/.gitconfig`
   的托管段，把 `git@git.example.com:` 改写为 HTTPS，因此 `git clone git@git.example.com:enterprise/...`
   会自动走 HTTPS。

**方式 B：SSH 私钥（走 `git@git.example.com:`）**

1. 本机生成密钥：`ssh-keygen -t ed25519 -C "hundred-artisans"`；
2. 把**公钥**（`~/.ssh/id_ed25519.pub`）添加到 GitLab → **Preferences** → **SSH Keys**；
3. 把**私钥全文**粘贴到管理页 GitLab 卡片的「SSH 私钥」页签 → 保存；
4. 网关写入 `~/.ssh/hundred-artisans`（0600）、`~/.ssh/config` 托管段（`Host git.example.com`
   指定 `IdentityFile`、`IdentitiesOnly yes`、`StrictHostKeyChecking yes`（使用 pinned
   `known_hosts`））与
   `~/.ssh/known_hosts`，直接用 `git@git.example.com:` 克隆即可。

`~/.gitconfig` / `~/.ssh/config` 只改带 `# hundred-artisans managed begin/end` 标记的段落，不覆盖
用户自己的配置。保存成功提示「已应用，新开命令即可使用」。

### OAG / 企业 / 部署凭据

- **OAG PAT**：写到容器内 `~/.oag-token`（0600），是 `enterprise-ticket` 与
  `scripts/deploy/tools/merge-request/merge-request.py` 的 REST 通道（无浏览器环境）。
- **企业邮箱授权码**：写到 `~/.config/hundred-artisans/mail.env`（0600），并生成
  `~/.claude/skills/team-report/env.local.sh`（source 前者、导出 `MAIL_AUTHCODE`）。
- **部署环境配置**：把本机 `~/.enterprise-deploy.env` 全文原样写入容器内 `~/.enterprise-deploy.env`
  （0600），供 `enterprise-deploy` 使用（跳板机别名、TOTP、Maven settings 等）。不解析、不改写。

验证：

```bash
docker exec hundred-artisans-u-<username> sh -c \
  'ls -l ~/.git-credentials ~/.oag-token ~/.enterprise-deploy.env 2>/dev/null; \
   sed -n "/hundred-artisans managed begin/,/hundred-artisans managed end/p" ~/.gitconfig'
```

以上命令只查看文件权限/托管段是否存在，不要 `cat` 出凭据值。

## 两步验证（MFA）与登录会话（008 迁移）

每用户 TOTP 两步验证、10 个单次恢复码、强制绑定策略与会话管理页随 008 迁移引入，完整说明
（流程、接口、审计、破窗）见 [authentication.md](authentication.md)。运维要点：

- `.env` 设 `HA_MFA_REQUIRED=off|admins|all`（默认 `off`），`docker compose up -d gateway`
  生效；非法值网关拒绝启动。`admins` 按 `role_kind = admin` 判定。
- 强制绑定只在登录时检查：未绑定的用户拿到受限会话（只能访问 `/api/auth/me`、logout、
  change-password、`/api/auth/mfa/*`），管理台强制跳到 `/mfa-setup`；确认绑定后立即解除。
  已经登录的会话不受策略变更影响，直到过期或退出。
- MFA 复用 `HA_SECRETS_KEY`（领域分离派生加密密钥）；未配置主密钥时 MFA 接口
  fail closed（503 `mfa_unavailable`），不做明文降级。
- 破窗（用户丢失验证器且恢复码用完）：

  ```bash
  docker exec hundred-artisans-gateway node /app/dist/cli/mfa.js status <username>        # 只读
  docker exec hundred-artisans-gateway node /app/dist/cli/mfa.js reset <username> --yes-really
  ```

  dev 部署的容器名是 `hundred-artisans-plan02-gateway`。`reset` 删除验证器与恢复码、吊销该用户
  全部会话并写审计 `auth.mfa.reset`；输出不含任何密钥或验证码。
- 备份：MFA 数据在 SQLite（`hundred-artisans-data` 卷）内随备份走；**`HA_SECRETS_KEY`
  必须单独妥善保管**——丢失主密钥时所有 TOTP 密钥无法解密，只能逐个用户 reset 重绑。

## 单点登录（SSO / OIDC + LDAP·AD，013 → 015 迁移）

OIDC 授权码登录、LDAP/AD 目录登录、身份源管理与登录页入口随 `gateway` + `admin-ui` 交付；
完整设计、接口与安全属性见 [sso.md](sso.md)，边界见
[known-limits.md §22](known-limits.md#22-单点登录sso--oidc--ldapad-的边界)。

- **迁移**：网关启动时自动执行 `013-identity-providers.sql`（OIDC 三表）→
  `014-identity-providers-ldap.sql`（重建 `identity_providers` 支持 LDAP，OIDC 列可空）→
  `015-mfa-challenge-context.sql`（MFA 挑战加 `method/provider_id`）。013→015 升级前自动快照
  `migration-backups/pre-migrate-<时间戳>-from-013-to-015.db`，失败自动回滚镜像与数据；
  014 的重建顺序与约束见 [migrations.md](migrations.md)。
- **环境变量**：

  ```text
  HA_SECRETS_KEY=              # 复用主密钥；缺失时创建/轮换 503，SSO/LDAP 登录不可用，本地登录不受影响
  HA_SSO_ALLOW_HTTP=           # 默认空/false；仅 dev 用 http mock IdP 时置 1，生产必须 https
  HA_LDAP_ALLOW_PLAINTEXT=     # 默认空/false；仅内网/dev 用 ldap:// mock 目录时置 1，生产必须 ldaps://
  ```

- **IdP / 目录侧**：OIDC 回调地址固定为 `<网关公开基址>/api/auth/sso/<slug>/callback`；
  LDAP 需要目录侧只读服务账号（或允许匿名搜索），服务地址建议 `ldaps://…:636`，自签/企业 CA
  把根证书 PEM 填进身份源。`<网关公开基址>`与 `TENANT_PUBLIC_BASE_URL` 一致时最稳。
- **启用**：管理台「身份源」→ 新建（选择 OIDC 或 LDAP / AD）→ 填字段 →「测试」确认连通
  → 保持启用。登录页出现「用 <名称> 登录」（LDAP 进入 `/login/ldap/<slug>`），匿名接口
  `GET /api/auth/sso/providers` 返回带 `type` 的条目。LDAP 首次登录按身份源配置自动建号
  （只能落非管理员角色）或要求预先绑定。
- **验证**：`schema_migrations` 头为 `015-mfa-challenge-context.sql`；`identity_providers` 有
  `type`/`ldap_url` 列、`mfa_challenges` 有 `method`/`provider_id` 列；创建后列表响应不含
  `clientSecret`/绑定密码/密文/CA PEM（只给 `caConfigured`）；审计存在且 detail 无 secret；
  OIDC 走完跳转、LDAP 用测试目录账号登录后 `/api/auth/me` 返回该用户。
- **MFA 交互**：OIDC 对已绑定 TOTP 的账号仍拒绝（`sso_mfa_required`）；LDAP 密码通过后若本地
  账号启用 TOTP，返回 `{mfaRequired:true, challengeToken}`，在 `/login/ldap/<slug>` 完成第二步；
  强制绑定策略下的 SSO 会话与密码登录一样落到 `/mfa-setup`。
- **回滚**：OIDC 部分重新部署旧镜像即可（迁移前进式，旧网关忽略新表/新列）。**有 LDAP 身份源时
  必须先停用并删除 LDAP 行再回退镜像**（旧版只认识 `type='oidc'`）；自动建号的 SSO/LDAP 用户
  没有可知密码，回滚前确认这些账号可被管理员重置/接管。细节见 sso.md「回滚」。

## 升级

**驱动会按镜像 ID 自动重建容器。** `ensure` 在容器已存在时，除了检查容器名，还会比对容器
`Image` 与 `RUNTIME_IMAGE` 当前的镜像 ID（`GET /images/<image>/json`，进程内缓存 60 秒）。
镜像 ID 变化（换 tag，或 tag 不变但镜像被重新构建/导入）时，会在下一次访问
`/t/<username>/` 时删除并重建该租户容器；镜像 ID 一致则原样复用。
管理端的「重启」同样会经过 `ensure`，因此也会在镜像 ID 变化时完成升级。
镜像元数据读取失败时网关跳过比对并只告警一次。

1. 先把新镜像 `docker load` 进来（控制面与运行时镜像都按需）。
2. 修改 `.env` 里的 `RUNTIME_IMAGE`（新标签，或同标签新构建的镜像），`docker compose up -d gateway`
   让网关读取新配置（只重建控制面容器，不动数据卷）。
3. 用户下次访问各自工作区时，驱动发现镜像 ID 不一致，自动删除并重建租户容器（名字不变，
   卷保留）。无需手工删除容器。

   ```bash
   # 仅在需要立即替换所有租户容器（或镜像 ID 未变化却要强制重建）时才手工删除：
   docker ps -a --filter 'name=hundred-artisans-u-' --format '{{.Names}}' | xargs -r docker rm -f
   ```

4. **不要删除命名卷**（`hundred-artisans-data`、`hundred-artisans-home-*`）。升级只替换镜像与容器；
   home 卷保留，用户数据不丢。
5. 控制面升级：`docker compose build` 或导入新镜像后 `docker compose up -d`，迁移自动执行。
   网关启动时会先做**迁移前在线快照**（`/data/migration-backups/`），每个迁移文件在事务里应用，
   并对已应用迁移做 sha256 校验；任何不一致都拒绝启动（详见 [migrations.md](migrations.md)）。

**用 dev 部署脚本升级**（`scripts/dev/deploy-gateway.sh`）时额外有自动回滚：升级前给旧网关/管理端
镜像打 `prev-<时间戳>` 标签并记录迁移头；`compose up --wait` 或健康断言失败时，自动恢复数据
（schema 头确实变化时用 `pre-migrate-*-from-<旧头>-to-*.db`）并把 `prev-*` 打回 `:local`，
最后输出 `ROLLBACK_OK` 并以非 0 退出。回滚演练：`scripts/dev/upgrade-rollback-drill.sh`。

回滚：把 `RUNTIME_IMAGE` 改回旧标签并 `docker compose up -d gateway`；租户容器会因镜像 ID
差异在下次访问时自动重建（卷保留）。控制面回滚用旧镜像重新 `up -d`；涉及迁移的版本按
[migrations.md](migrations.md) §4 的手工回滚步骤一并恢复 `migration-backups/` 里的快照。

## 已知限制

- **宿主级容器枚举残留**：Docker 的 `GET /containers/json` 不支持服务端过滤，代理无法裁剪响应，
  因此该接口仍会列出宿主上的全部容器（包括网关和代理自身）。部署时应假设这台机器只运行
  hundred-artisans 自己的工作负载；网关自身只按容器名精确 inspect，不依赖列表结果做安全判断。
- **单网关副本**：当前只支持一个 `gateway` 实例。多个网关副本同时驱动租户时，重复把容器接入
  同一租户网络会收到 Docker 4xx；代理与驱动都没有跨副本协调，不要水平扩容控制面。
- **删除用户不会自动清理容器**：删除用户后，其 `hundred-artisans-u-<username>` 容器与
  `hundred-artisans-home-<userId>` 卷需要手工 `docker rm -f` / `docker volume rm`；
  在清理前这些容器可能仍占用资源并保留该用户的 home 数据。
- **异常状态不自动回收**：空闲回收只处理 `running` 且无活跃连接的容器；`starting` 或 `error`
  状态的容器不会被自动停止，需要管理员在管理页手动重启/停止，或手工处理。
- **不发布租户端口**：租户容器只接入 `hundred-artisans-u<userId>` 桥接网络，创建请求体不含
  `PortBindings`/`ExposedPorts`，外部只能经网关的 `/t/<username>/` 反代访问。

## dev 测试环境（plan-02 双跑部署，2026-12-01）

开发测试机上的 plan-02 部署**与 plan-01 并存双跑**：使用新的端口、新的 compose 项目目录和新的
容器名，plan-01 的 `hundred-artisans-gateway`（18090）、`ui/server.mjs`（18091）与
`/home/deploy/hundred-artisans` **只读**，本部署不停止、不替换、不编辑它们。

| 位置 | 组成 | 端口 / 地址 |
|------|------|-------------|
| 34.192（devtest34192，aarch64） | compose 项目 `hundred-artisans-plan02`：`hundred-artisans-plan02-gateway`、`hundred-artisans-plan02-docker-proxy`、admin-ui | 网关 `0.0.0.0:18100`、管理页 `0.0.0.0:18101` |
| 36.241（vm-kylin-v10-241） | nginx include `hundred-artisans-plan02.conf` | `:18084` → 34.192:18100（`/t/`）与 18101（`/`） |

- 远端目录：`/home/deploy/hundred-artisans-plan02/`（`docker-compose.yml`、`docker-compose.dev.yml`、`.env` 600）。
- nginx：`/home/deploy/newconf/hundred-artisans-plan02.conf`；`nginx.conf` 的 http 块 include 列表追加一行；
  改前备份 `nginx.conf.bak-<日期>-plan02`。`location /t/` 必须 `proxy_set_header Host $http_host`
  （保留 `:18084`，否则破 dsh 的 Host 围栏与 Cookie 名 authority），并透传 `Upgrade/Connection`。
- iptables：18100/18101 仅放行 `198.51.100.20`。**发布端口经 Docker DNAT 走 FORWARD，不经过
  INPUT**，所以真正的限制落在 `DOCKER-USER` 链（`conntrack --ctorigdstport 18100/18101`：先 DROP，
  再对 36.241 RETURN）；INPUT 的 ACCEPT 只作一致性保留。规则写入 `/usr/local/sbin/cm-fw-ensure.sh`
  （先备份 `cm-fw-ensure.sh.bak-<日期>-plan02`，开机由 `cm-fw-ensure.service` 重放），见
  `scripts/dev/dev-firewall.sh`。
- 命名卷：compose 项目名带前缀，实际为 `hundred-artisans-plan02_hundred-artisans-data`（SQLite）与
  网关运行时创建的 `hundred-artisans-home-<userId>`。`down -v` 只删前者；home 卷照旧需手工删。
- 容器名冲突：基座 `docker-compose.yml` 的 `container_name` 是 `hundred-artisans-gateway`，与 plan-01 的同名容器
  冲突，**不能直接用基座部署**。`docker-compose.dev.yml` 把两个控制面容器改名为
  `hundred-artisans-plan02-gateway` / `hundred-artisans-plan02-docker-proxy`，并同步改写两个环境变量
  `GATEWAY_CONTAINER_NAME` 与 `DOCKER_PROXY_GATEWAY_CONTAINER`（代理只允许接入这个网关容器）。
- `.env` 关键值：`DOCKER_SOCK_GID=0`（socket root:root）、`HA_GATEWAY_PORT=18100`、
  `HA_ADMIN_UI_PORT=18101`、`RUNTIME_IMAGE=hundred-artisans-runtime:0.2.2-rc.5`、
  `TENANT_PUBLIC_BASE_URL=http://198.51.100.20:18084`、
  `TENANT_TRUSTED_HOSTS=198.51.100.20:18084,198.51.100.10:18100`、`IDLE_STOP_MINUTES=30`、
  `COOKIE_SECURE=false`（dev 是 http；生产前置 TLS 后设 true）、`HA_MFA_REQUIRED=off`
  （dev 不强制；需要走查强制绑定流程时临时改 `admins` 或 `all` 并重启网关）。
- **重复部署不改既有 `.env`**：`deploy-gateway.sh` 默认**合并**——保留远端已有键/值，只补新模板里缺失的键；
  因此运维手工改过的 `COOKIE_SECURE`、端口或空闲窗口不会被覆盖。需要整体重置时显式 `RESET_ENV=1`。

### 镜像：本机构建、离线传输

34.192 无外网（npmjs / Docker Hub / daocloud 均不可达），且与本机同为 **aarch64**：在本机原生构建，
`docker save | gzip` 后经 JumpServer 传到 34.192 `docker load`，**不在 dev 拉取任何外部镜像**。

```bash
# 本机：构建四个镜像 → 打包 → sftp → 远端 load + 首次启动验收（dsh --version / eth0 绑定 / node-pty spawn）
KEEP_COLIMA=1 scripts/dev/ship-images.sh
```

- 基础镜像：本机 Docker Hub 被墙，`docker.m.daocloud.io/library/node:24-bookworm-slim` 与
  `.../nginx:alpine` 拉取后 `docker tag` 成官方名；runtime 用
  `--build-arg NODE_IMAGE=node:24-bookworm-slim` 覆盖 Dockerfile 的 digest pin（生产仍按 digest 构建）。
- 构建机（本机）访问 Debian 明文源会被公司代理拦截（`Clearsigned file isn't valid, got 'NOSPLIT'`），
  构建需 `--build-arg APT_MIRROR=https://mirrors.aliyun.com`（脚本已默认）。
- 本机构建用 `colima start --cpu 2 --memory 3`，镜像串行构建；`ship-images.sh` 结束默认 `colima stop`。
- 2026-12-02 实跑（arm64，dev 上 `docker images` 内 ID 前缀/显示大小）：`gateway:local` `ec73b0f45dc3`
  288MB、`admin-ui:local` `ae50346b9d15` 69.9MB、`docker-proxy:0.1.0` `d3a68d360408` 250MB、
  `runtime:0.2.2-rc.5` `f99f0d1470f6` 1.37GB；gzip 后单包约 393MB。
- 远端导入（等价手工命令）：

  ```bash
  gzip -dc /tmp/hundred-artisans/hundred-artisans--plan02-images.tar.gz | sudo docker load
  sudo docker images | grep hundred-artisans-
  ```

### 部署与验收

```bash
# 34.192 compose up（含 .env 安装、健康断言、admin 引导、iptables）+ 36.241 nginx include 安装/reload
scripts/dev/deploy-gateway.sh

# 端到端：经 http://198.51.100.20:18084/ 登录→改密→建用户→租户状态列→/t/ 冷启动→跨用户 403→
# 临时 IDLE_STOP_MINUTES=1 验证空闲停止与自愈（结束后恢复 30）
scripts/dev/e2e-tenant.sh
```

- 管理员密码：本机 `~/.hundred-artisans-plan02-admin.pw`（600）。首次引导经 `--password-stdin`，
  远端 600 临时文件用后 `shred -u`。E2E 分两阶段：**仅当** `mustChangePassword=true` 时才改密，
  改密调用成功后**立即**回写本地密码文件（不等待后续步骤）；`mustChangePassword=false` 时只验证登录、
  绝不改密。密码与 docker-proxy token 均不回显、不入日志、不提交。
- 部署/验收脚本的临时秘密：先经 jump-run 在 `/tmp/hundred-artisans` 下建 **0700 暂存目录**，sftp 落盘后远端第一次读取前
  `chmod 600`；远端脚本 trap 在成功/失败路径都 `shred` 文件并删除暂存目录。镜像包在两端校验
  sha256，远端 load 后立即删除约 393MB 的 tar（失败也由 trap 删除）。
- 网关容器重建（compose recreate / 重启）会丢失对租户网络的接入，而租户容器仍是 running。驱动在
  「已运行」快路径上补一次 `ensureAttached`（按网关进程缓存），令牌交换失败时再 `force` 修复一次，
  正常情况下无需手工 `docker network connect`。修复路径按容器节流（`NO_TOKEN_RETRY_MS`，2 秒），
  窗口内重复请求直接回 503，不会反复 inspect/connect 或读日志。
- **已知限制**：`attachedNetworks` 只按网关进程生命周期缓存，不会因「有人手工删除/重建租户网络」而失效。
  已经持有 dsh Cookie 的浏览器不会走令牌交换与修复路径；若此时网络被外部重建，需要重启网关容器
  （或等租户容器再创建）来重新接入。
- docker-proxy token：本机 `~/.hundred-artisans-plan02-docker-proxy.token`（600，首次生成后固定），只写远端 `.env`（600）。
- 2026-12-02 验收（经 `http://198.51.100.20:18084/`，curl）：管理员登录 200（`mustChangePassword=true`）→
  改密 200（`false`）；`GET /api/admin/users`、`GET /api/admin/tenants` 均 200 且带运行状态；
  `/t/admin/` 首访 503（`data-tenant-state="starting"`）→ 冷启动后 200（dsh 首页）；管理员访问
  `/t/tenant2/` 403 `forbidden`；临时 `IDLE_STOP_MINUTES=1` 下 admin 租户 `running → stopped`，
  停止后再访问自愈 200，随后恢复 30。plan-01 容器与 `ui/server.mjs` 全程未动。
- 回滚/停止（只影响 plan-02）：

  ```bash
  cd /home/deploy/hundred-artisans-plan02
  sudo docker compose -f docker-compose.yml -f docker-compose.dev.yml down   # 保留数据卷
  ```

  仅删容器还不够，防火墙与 36.241 入口也要撤掉（否则端口规则残留、下次部署复用旧规则）：

  ```bash
  # 34.192：INPUT 放行 + DOCKER-USER 的 plan-02 规则（目标端口 18100/18101）
  for p in 18100 18101; do
    sudo iptables -D INPUT -s 198.51.100.20/32 -p tcp --dport "$p" -j ACCEPT 2>/dev/null || true
    while sudo iptables -C DOCKER-USER -p tcp -m conntrack --ctstate NEW --ctorigdstport "$p" -j DROP 2>/dev/null; do
      sudo iptables -D DOCKER-USER -p tcp -m conntrack --ctstate NEW --ctorigdstport "$p" -j DROP; done
    while sudo iptables -C DOCKER-USER -s 198.51.100.20/32 -p tcp -m conntrack --ctstate NEW --ctorigdstport "$p" -j RETURN 2>/dev/null; do
      sudo iptables -D DOCKER-USER -s 198.51.100.20/32 -p tcp -m conntrack --ctstate NEW --ctorigdstport "$p" -j RETURN; done
  done
  # 34.192：从持久化脚本 cm-fw-ensure.sh 删除 plan-02 注入段（MARK 起，到紧随的 “    done” 行）
  sudo awk -v mark='# plan-02 tenant-runtime published ports (18100/18101)' '
    index($0, mark) { skip=1; next }
    skip && /^    done$/ { skip=0; next }
    !skip { print }' /usr/local/sbin/cm-fw-ensure.sh > /tmp/cm-fw-ensure.new \
    && sudo install -m 755 -o root -g root /tmp/cm-fw-ensure.new /usr/local/sbin/cm-fw-ensure.sh \
    && rm -f /tmp/cm-fw-ensure.new
  ```

  ```bash
  # 36.241：删除 nginx include、撤 INPUT 18084 与 cm-fw-ensure.sh 中的 18084 行，再 reload
  sudo rm -f /home/deploy/newconf/hundred-artisans-plan02.conf
  # 从 nginx.conf 去掉 `include hundred-artisans-plan02.conf;` 后：
  sudo /home/deploy/nginx/sbin/nginx -t -c /home/deploy/newconf/nginx.conf \
    && sudo /home/deploy/nginx/sbin/nginx -s reload -c /home/deploy/newconf/nginx.conf
  sudo iptables -D INPUT -p tcp --dport 18084 -j ACCEPT 2>/dev/null || true
  sudo sed -i '/--dport 18084/d' /usr/local/sbin/cm-fw-ensure.sh
  ```

