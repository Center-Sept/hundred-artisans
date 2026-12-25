# Hundred Artisans（百工）

> 企业级多租户 AI 研发协同工作台 —— 从单机个人 Agent 向企业多租户架构演进的完整工程实现。

**百工**取名自《考工记》：“国有六职，百工与居一焉。” 百工各守其艺、协作成器——本项目让企业里的每一位工程师拥有独立的 AI Agent 工作台，并在组织、权限与审计的统一治理下协同研发。

基于开源的 [DeepSeek Harness（dsh）](https://github.com/deepseek-ai/deepseek-harness) CLI，百工把它改造为一台共享服务器上「一人一容器」的多租户发行版：每人一套账号与角色、独立沙箱与工作区，管理员在统一的控制面管理用户、角色、项目与企业集成。

## 核心特性

1. **一人一容器沙箱隔离**：每个租户一个独立容器 + 独立 home 命名卷 + 独立 Docker 网络；控制面经双层网络（`control` internal / `front`）连接受限 `docker-proxy`，代理按 API 白名单放行最小操作集，杜绝容器逃逸与越权调用宿主机 Docker daemon；网关是唯一入口，按用户身份反代 HTTP/WebSocket 到本人容器（`/t/<username>/`）。

2. **企业级身份与权限治理**：本地密码 + TOTP 双因素，SSO 支持 OIDC（授权码 + PKCE）与 AD/LDAP（服务账号搜索 + 用户 DN 二次绑定）；树形角色按字段继承/覆盖能力（工具面、沙箱、审批策略、MCP 白名单），并动态生成租户 `--patch`；组织树（集团/公司/部门/虚拟组）支撑数据范围与审计归属。

3. **四层上下文笔记合成引擎**：Global / Org / Team（项目）/ User 四层原子笔记以 `[[id]]` 双链互引，按用户动态合成、预算内注入租户 `AGENTS.md` 托管块；管理台可编辑、回滚与审批提议，夜间复盘增量进化并导出 Obsidian 快照。

4. **四层可见性知识库与研发工具链打通**：知识库按租户/项目/群组/用户四层范围控制可见性，支持版本、归档与幂等 Markdown 导入；项目维度的企业集成目录覆盖 **7 类研发系统**（GitLab / 工单 / Jenkins / 企业邮箱 / 腾讯会议 / 腾讯文档 / 运维工具链），全部通过环境变量在部署期配置（仓库不含任何企业真实地址）。

5. **防篡改审计与开放集成**：审计日志以 HMAC-SHA256 哈希链串接、可离线校验、按保留策略归档；对外提供带 scope 的 API Key（OpenAPI 3.1 契约）与 HMAC 签名的 Webhook 事件订阅（退避重试 + 私网/回环出站防护）。

## 架构

```mermaid
flowchart LR
    subgraph client["浏览器"]
        U["研发工程师 / 管理员"]
    end

    subgraph controlplane["控制面（docker compose）"]
        NGINX["admin-ui（nginx 托管 Vue 3）"]
        GW["gateway（Fastify）<br/>会话 / RBAC / 审计 / SQLite"]
        DP["docker-proxy（受限 API 白名单）"]
    end

    subgraph runtime["租户运行时（每人一套）"]
        T1["tenant 容器 u-alice<br/>dsh CLI + skills"]
        T2["tenant 容器 u-bob<br/>dsh CLI + skills"]
    end

    U -->|"/ —— 管理页"| NGINX
    U -->|"/t/&lt;user&gt;/ —— 租户入口"| GW
    NGINX -->|"/api 反代"| GW
    GW -->|"白名单 Docker API（control 网络）"| DP
    DP -->|"create/stop/exec"| T1
    DP --> T2
    GW -.->|"HTTP/WS 按身份反代"| T1
```

- **gateway**（Fastify + SQLite）：登录会话、SSO/TOTP、角色能力继承、项目与集成、审计链、Open API、Webhook、租户生命周期管理。
- **admin-ui**（Vue 3 + Element Plus）：用户/角色/组织/项目/上下文/知识库/审计可视化管理。
- **docker-proxy**：唯一持有 Docker socket 的组件，按方法+路径白名单放行最小操作集，拒绝任何越权请求。
- **runtime 镜像**：只读 rootfs + 非 root 运行 dsh CLI，按角色同步 skills/toolkit，模型经本地 model-router 转发（上游部署期配置）。
- **shared**：前后端共享的类型与常量（能力模板、集成目录、脱敏规则）。

## 快速开始

前置条件：Docker（含 compose 插件）、Node.js ≥ 22.12、pnpm 9（`corepack enable`）。

```bash
# 0. 准备必填环境变量
cp .env.example .env
#   DOCKER_PROXY_TOKEN=$(openssl rand -hex 32)      # 网关与 docker-proxy 共享令牌
#   DOCKER_SOCK_GID=$(stat -c %g /var/run/docker.sock)
#   TENANT_PUBLIC_BASE_URL=https://ha.example.com   # 生产不能是 localhost/回环；本地冒烟填宿主可达地址

# 1. 构建并启动控制面（首次会编译镜像，耗时较长）
docker compose build
docker compose up -d

# 2. 创建初始管理员（密码从 stdin 读入，不要写进命令行）
docker compose exec -T gateway node dist/cli/bootstrap-admin.js < admins.txt

# 3. 打开管理页 http://127.0.0.1:8081，登录后创建用户与角色

# 4.（可选）构建租户运行时镜像
docker build -t hundred-artisans-runtime:0.2.2-rc.5 apps/runtime
```

### 企业环境定制

仓库不包含任何真实企业地址；所有对接点均为部署期环境变量（见 `.env.example` 注释）：

- **SSO**：管理页「身份源」维护 OIDC IdP 或 AD/LDAP 目录（`HA_SSO_ALLOW_HTTP` / `HA_LDAP_ALLOW_PLAINTEXT` 仅限联调）；
- **企业 Git**：`HA_GIT_HOST` 指向企业 GitLab/gitea，`HA_GITLAB_WEB_URL` 配置深链 origin；
- **7 类研发系统连接器**：`HA_PROBE_GITLAB_URL` / `HA_PROBE_OAG_URL` / `HA_PROBE_JENKINS_URL` / `HA_PROBE_MAIL_URL` / `HA_OAG_WEB_URL` / `HA_JENKINS_WEB_URL` / `HA_MAIL_WEB_URL` 按需配置，未配置项显示 `not_checked`；
- **模型上游**：`TENANT_MODEL_PATCH_B64` + `TENANT_MODEL_API_KEY`（base64 的 `--patch` YAML）或 `MODEL_ROUTER_UPSTREAM` 指向企业模型网关。

### 本地开发

```bash
pnpm install                # 安装 workspace 依赖
pnpm build                  # 构建所有包
pnpm test                   # shared 构建 + vitest 全量单测 + runtime MCP node:test + 全仓 typecheck
```

主要目录：

```
apps/gateway/        控制面网关（Fastify、SQLite 迁移、审计链、SSO、集成）
apps/admin-ui/       管理前端（Vue 3 + Element Plus）
apps/docker-proxy/   受限 Docker API 代理（白名单过滤）
apps/runtime/        租户运行时镜像（entrypoint、skill 同步、MCP、model-router）
packages/shared/     前后端共享类型与常量
docs/runtime/        架构、部署、安全、上下文、知识库等设计文档
docs/frontend/       前端 UI 约定
examples/enterprise/ 企业角色/用户示例（占位数据）
scripts/dev/         部署、备份、E2E 与运维脚本
```

运行时资产的 skills/toolkit 来自企业自有工作区，由 `scripts/dev/stage-runtime-assets.sh` 在构建期从外部目录拷贝（git 忽略，不入库）。

## 文档

| 主题 | 文档 |
| --- | --- |
| 总体部署与生产加固 | [docs/runtime/deployment.md](docs/runtime/deployment.md) |
| 认证与 SSO | [docs/runtime/authentication.md](docs/runtime/authentication.md) · [docs/runtime/sso.md](docs/runtime/sso.md) |
| 授权与角色能力矩阵 | [docs/runtime/authorization.md](docs/runtime/authorization.md) · [docs/runtime/capability-matrix.md](docs/runtime/capability-matrix.md) |
| 分层上下文引擎 | [docs/runtime/context.md](docs/runtime/context.md) |
| 知识库 | [docs/runtime/knowledge-base.md](docs/runtime/knowledge-base.md) |
| 项目与企业集成 | [docs/runtime/projects-and-integrations.md](docs/runtime/projects-and-integrations.md) |
| 审计链 | [docs/runtime/audit.md](docs/runtime/audit.md) |
| Open API / Webhook | [docs/runtime/open-api.md](docs/runtime/open-api.md) · [docs/runtime/webhooks.md](docs/runtime/webhooks.md) |
| 备份恢复 / 可观测性 | [docs/runtime/backup-restore.md](docs/runtime/backup-restore.md) · [docs/runtime/observability.md](docs/runtime/observability.md) |
| 已知边界 | [docs/runtime/known-limits.md](docs/runtime/known-limits.md) |

## License

[MIT](./LICENSE) © 2026 Center-Sept
