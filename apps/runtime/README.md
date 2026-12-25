# 租户运行时镜像（hundred-artisans-runtime）

dsh（DeepSeek Harness）单租户运行容器。每个租户一个容器、各自一份 `DSH_HOME`，由前置反向代理以
`/t/<uid>/` 前缀暴露（代理职责见 `docs/runtime/dsh-probe-findings.md`「对计划的决定」）。

## 镜像包含什么

- **dsh**：`@deepseek-ai/dsh@0.2.2-rc.5`（顶层版本固定，全局安装）。
- **工具**：`ca-certificates`、`git`、`openssh-client`、`curl`、`jq`、`bubblewrap`、`procps`、`tini`、
  `python3`（toolkit 脚本只用标准库）。
- **非 root**：运行用户 `dsh`（uid/gid 10001），`HOME=/home/artisan`。
- **按角色 skill 与工具链**：镜像内置 `/opt/hundred-artisans/skills`（5 个白名单 skill）与
  `/opt/hundred-artisans/toolkit`（`scripts/deploy` 的白名单子集），入口按 `HA_SKILLS` 复制进租户 home。
  工具链白名单在构建期固定；已安装条目记在 `scripts/deploy/.hundred-artisans-managed`，角色不再需要时按清单撤销。
  工具链包含 `enterprise-workspace-init` 与 `workspace-repos.json`：租户需要真实仓库工作树时按角色
  （容器环境 `HA_ROLE_NAME`）浅克隆，不把源码打进镜像。
- **MCP server**：`/opt/hundred-artisans/mcp` 内置 `enterprise-gitlab.mjs`（零依赖只读 GitLab stdio MCP，
  protocol `2024-11-05`）。角色 patch 只在 `mcpServers` 声明 `enterprise-gitlab` 时挂一行
  `@deepseek-ai/dsh-mcp-client`；PAT 从租户 0600 的 `~/.git-credentials` 按 host 精确匹配读取，
  不经 patch/env 下发。TLS 始终严格校验，内网自签 GitLab 需在容器环境给 `GITLAB_CA_FILE`
  指向 PEM（镜像构建期也可用 `EXTRA_CA_B64` 进系统信任库）。测试文件不进入镜像。
- **无编译工具链**：镜像分三段构建（base → builder → runtime），`make`/`g++` 及其依赖
  （`gcc`/`libc6-dev` 等）只存在于 builder 阶段，**不出现在运行镜像里**。
- **只读 rootfs 约定**：镜像本身不可写。启动时以 `--read-only --tmpfs /tmp` 运行，并把命名卷挂到
  `/home/artisan`（dsh 首次启动要写 `DSH_HOME`，故它必须在卷内）。
- **预建目录**：`/home/artisan/workspace`、`/home/artisan/.dsh`、`/home/artisan/.agents`、`/home/artisan/.ssh`（0700），
  均归 `dsh` 所有。
- **TLS 校验保持开启**：构建期用 `EXTRA_CA_B64` 加装企业代理根证书；镜像不含任何关闭校验的选项。
- **原生件**：node-pty 的 Linux prebuild 缺 `spawn-helper`（npm 包缺陷），镜像构建时用源码现编并放入
  Linux prebuild 目录；builder 内以真实 `require` + `spawn('/bin/true')` 断言退出码为 0。
- **入口**：`tini -- /usr/local/bin/hundred-artisans-entrypoint`。无参数启动时读容器 eth0 上一个具体 IPv4
  （`hostname -I`，跳过 IPv6、`127.*`、`169.254.*`，找不到即失败退出）绑定，绝不绑 `0.0.0.0`/`::`
  （dsh 拒绝未指定地址）；带参数时直接透传执行（如 `docker run <image> dsh --version`）。

镜像内 `/opt/hundred-artisans` 常驻全部 5 个 skill 与整份工具链；入口的角色门控（`HA_SKILLS`）
只决定系统把哪些装进租户 home，**不是安全边界**——镜像内的内容对所有租户可见，租户隔离由后续的
tenant-guard 负责。staged 内容不含任何凭据：`*.conf` 只引用环境变量，脚本运行时从环境取值。

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `HOME` | `/home/artisan` | 用户 home，卷内。 |
| `TENANT_PORT` | `3080` | dsh 监听端口（容器内，绑定 eth0）。 |
| `DSH_HOME` | `/home/artisan/.dsh` | dsh 的 profile / 凭据 / 存储单元落点，必须在可写卷内。 |
| `DSH_AGENTS_HOME` | `/home/artisan/.agents` | 共享 skills 与用户级 `AGENTS.md` 的落点；不单独指定会落进镜像层/共享层。 |
| `HA_PUBLIC_URL` | 空 | 设置时追加 `--public-url`（含 `/t/<uid>/` 前缀，仅供广告）。 |
| `HA_TRUSTED_HOSTS` | 空 | 逗号分隔的外部 authority，逐个转成 `--trusted-host`；浏览器可见 authority 必须列入，否则 API/WS 403。 |
| `HA_ROLE_PATCH_B64` | 空 | 角色能力生成的 dsh `--patch` YAML（base64）。入口脚本解码到 tmpfs 并作为第二个 `--patch` 传入（在模型 patch 之后加载，后写覆盖）；解码/落盘失败即退出。不设置时不加 patch。 |
| `NARB_DISABLE_NATIVE_CACHE` | `1`（镜像内置） | 关闭 dsh 的 node-addon 物化缓存，直接从镜像内加载原生二进制。只读 rootfs 下 `/tmp` 为 noexec tmpfs，物化到那里会 `failed to map segment`，故必须关闭。 |

## 本地构建与冒烟

构建（内存受限时一次只跑一个；结束后 `colima stop`）。**注意：环境变量前缀不会自动进 Dockerfile 的
`ARG`，必须用 `--build-arg`**：

```bash
docker build -t hundred-artisans-runtime:0.2.2-rc.5 apps/runtime \
  --build-arg APT_MIRROR=https://mirrors.aliyun.com \
  --build-arg EXTRA_CA_B64="$(base64 -i /tmp/sangfor-ca.pem | tr -d '\n')"
```

- `APT_MIRROR`（可选）：Debian 归档的 scheme+host，用于被代理拦截明文 HTTP apt 的场景。
- `EXTRA_CA_B64`（可选）：TLS 拦截代理根证书的 base64 PEM。
- `NPM_REGISTRY`（可选）：默认 `https://registry.npmjs.org`（权威源，本构建网络实测可直连）；
  如内网需镜像可显式覆盖 `--build-arg NPM_REGISTRY=https://registry.npmmirror.com`。

冒烟（只读 rootfs + tmpfs + home 命名卷）：

```bash
docker run --rm hundred-artisans-runtime:0.2.2-rc.5 dsh --version

docker run -d --name td-runtime-smoke \
  --read-only --tmpfs /tmp \
  -v td-runtime-smoke-home:/home/artisan \
  -e HA_TRUSTED_HOSTS=localhost \
  hundred-artisans-runtime:0.2.2-rc.5

docker logs td-runtime-smoke   # 应出现 "dsh web: http://<eth0-ip>:3080/?token=..."
docker rm -f td-runtime-smoke
docker volume rm td-runtime-smoke-home
```

启动 URL 中的地址应为容器 eth0 的 IP（不是 127.0.0.1），证明入口的 `hostname -I` 绑定被 dsh 接受。

## 供应链与运维注意

- **安装脚本先跳过、再按包 opt-in**：全局安装用 `npm install -g --ignore-scripts`；随后只对确实需要
  脚本的具名依赖执行 `npm rebuild --foreground-scripts node-pty protobufjs
  @deepseek-ai/dsh-subprocess-local`（node-pty 校验原生件、protobufjs 执行 postinstall、
  dsh-subprocess-local 恢复 spawn-helper 可执行位）。**不要**声称启用了 allowlist：npm 11 的
  `--allow-scripts`/`.npmrc` 并不构成强制白名单。`koffi` 的原生件随可选包
  `@koromix/koffi-linux-<arch>` 一并安装，其脚本会去 GitHub 拉预编译件（构建网络不可达）且非必需，
  故不执行。
- **无 lockfile（已知限制）**：全局安装不产生 lockfile；顶层 `@deepseek-ai/dsh` 版本固定，但其传递
  依赖树允许浮动，重建镜像可能引入上游补丁版本变化。需要完全可复现时应改为带 lockfile 的项目安装。
- **卷属主**：镜像内预建的 `/home/artisan` 属主（10001）**只在 Docker 命名卷首次初始化时**生效。若改用
  宿主机 bind mount（如 `hundred-artisans-data/users/<uid>`），必须由控制器先把该目录 `chown 10001:10001`，
  否则非 root 进程无法写入 `DSH_HOME`。
- **架构**：当前仅在 linux/arm64 构建与验证；linux/amd64 未验证，列为 Task 11（dev 部署）的验收项。
