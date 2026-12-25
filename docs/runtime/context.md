# 分层上下文与每日进化（Context Notes）

hundred-artisans 的**受管上下文**：按系统 / 角色 / 项目 / 用户四层维护原子笔记，用 `[[id]]` 双向链接
互相引用，按用户合成后注入租户容器的 `AGENTS.md` 托管块；夜间复盘每天做一次增量进化。

目标是把「工具契约、工作区知识、角色经验」这类短事实从 skills（按需加载）和文档里
带到智能体的**起始上下文**里，同时保持精简、可审计、可回滚。

## 1. 笔记模型

| 作用域 | 谁可见 | 谁可写 | 备注 |
|---|---|---|---|
| `system` | 所有登录用户 | 全局 admin | 迁移 seed 三条：`workspace` / `tool-contracts` / `safety` |
| `role` | 该角色及继承链上的用户 | 全局 admin | 从根到叶逐级叠加 |
| `project` | 项目成员 | 项目 owner / admin | 成员只读 |
| `user` | 本人 | 本人 / admin | 只影响本人 |

- 稳定 id：`system/<slug>`、`role/<roleId>/<slug>`、`project/<projectId>/<slug>`、
  `user/<userId>/<slug>`；`slug` 为 `^[a-z0-9][a-z0-9-]{0,63}$`，同一作用域内唯一。
- 字段：title（≤120）、body（≤4000 字符）、source（`manual` / `nightly` / `seed`）、
  version、status（`active` / `archived`）、时间戳。
- **版本历史**：每次修改把上一版写入 `context_note_revisions`；回滚 = 以旧内容写一个新版本，
  历史不丢。
- **提议**：`context_proposals` 只用于用户/项目层。夜间任务只生成 `pending` 提议，本人或
  项目负责人采纳后才写入笔记；拒绝保留记录。
- **`system/safety` 是人工专属**：CLI 的 nightly 写入会直接拒绝该 slug；`safety` 也是保留
  slug，非 system 作用域（role/project/user）写入与提议都会以 `invalid_slug` 拒绝，合成时
  系统层同名笔记也绝不会被更具体层覆盖（兜住历史数据）。

## 2. 双向链接

- 语法：`[[<完整 id>]]` 或 `[[<完整 id>|显示名]]`；不引入跨层同名简写，避免歧义。
- 合成时保留 `[[...]]` 原文（模型能理解引用关系）；导出到 Obsidian 即为可点击链接。
- **链接不扩大可见范围**：合成只纳入该用户有权访问的笔记；指向无权/不存在笔记的链接
  按「显示名 → 目标标题 → id」降级为纯文本，并计入 lint。
- 管理台笔记预览是等宽纯文本（不使用 `v-html`）：只有合法且当前已加载的 id 渲染为按钮，
  点击后切到对应作用域并选中该笔记；其余 `[[...]]` 原样显示。

## 3. 分层合成（Composer）

按用户合成，后者覆盖前者**同 slug** 的笔记：

1. `system` 全部 active 笔记（按 slug 排序）；
2. 角色继承链：根 → 叶，逐级纳入 role 笔记；
3. 用户所属全部 active 项目（按项目 id 升序）；
4. `user` 笔记。

- 覆盖键 = `slug`：更具体层覆盖上层，被覆盖的笔记不重复出现在最终上下文。
- 输出带生成时间、用户名与层标题；每层内按 slug 排序。
- **总预算** `CONTEXT_MAX_CHARS`（默认 12000 字符）：按合成顺序整条纳入，放不下的整条省略，
  并在 Markdown 末尾列出被省略的 id；lint 报 `system_over_budget`。
- **指纹**：只对内容段（不含生成时间头）做 sha256。这样反复 ensure 不会因为时间戳变化而
  重建容器；没有可纳入笔记时指纹为空串。

## 4. 运行时注入

目标文件是 dsh 指令链里的 `/home/artisan/.agents/AGENTS.md`（`$DSH_AGENTS_HOME/AGENTS.md`），
`~/.dsh/AGENTS.md` 留给租户本人。网关不直接写租户卷，而是走容器创建参数：

1. 网关把合成后的 Markdown 放进 `TenantSpec.context`；`docker-runtime` 序列化为
   `HA_CONTEXT_B64` 环境变量，并在容器标签写 `hundred-artisans.context=<fingerprint>`；
2. 容器 entrypoint 在 `exec dsh` 前把 base64 解码到 tmpfs，调用
   `hundred-artisans-sync-context` 写入托管块：

   ```markdown
   <!-- hundred-artisans:context:begin -->
   …合成后的上下文…
   <!-- hundred-artisans:context:end -->
   ```

3. `hundred-artisans-sync-context` 只替换托管块，**块外内容原样保留**；标记缺失/重复/乱序视为损坏，
   fail closed（容器退出），避免启动一个没有安全基线约束的实例。

生效时机：指令基线在 dsh 会话的首个 `agent/pre-step` 读取一次（无文件 watcher），
所以改动在**新会话**生效；容器重建则所有新会话都拿到新上下文。运行时不会主动重启活跃容器——
指纹变化在下一次 `ensure`（用户访问/重启）时才触发重建。

两处指纹判定都会比较 context：`TenantService` 的 fast-path 与 `DockerRuntime.doEnsure` 的
标签比较；缺失标签按空指纹处理，所以升级前创建、且没有上下文的老容器不会因为升级被批量重建
（一旦用户有可纳入笔记，下一次访问会按新指纹重建一次）。

## 5. 权限、CSRF 与审计

- 写方法一律要求双提交 CSRF：`/api/admin/**` 由全局守卫覆盖；`/api/me/**` 与
  `/api/projects/**` 显式挂 `csrfPreHandler`。
- 非项目成员访问项目作用域一律 **404**（反枚举），成员不足权限才 **403**。
- 审计 kind：`context.note.create/update/delete/revert`、`context.note.upsert`（CLI）、
  `context.proposal.apply/reject`、`context.export`。detail 只记 scope/scopeId/slug/版本/正文长度，
  **不记正文**。

## 6. 管理台

- `/context`（admin）：系统 / 角色 / 项目 / 用户 / 提议五个页签；顶部「运行检查」（lint）与
  「导出快照」；笔记支持新建、编辑、归档、版本历史与回滚；提议可采纳/拒绝。
- `/my-context`（登录用户）：生效上下文预览、预算占用、反向链接、我的笔记（可编辑）、
  待确认提议（可采纳/拒绝）。
- 项目详情页新增「上下文」页签：成员只读，owner/admin 可编辑并审批提议。
- 页面不做 Markdown 渲染，也不引入外部地址或 `javascript:` 链接。

## 7. CLI 与夜间进化

夜间任务在网关容器内执行（**不要直接写租户 home 卷**）：

```bash
# jump-run 只接受脚本文件或 `-`（stdin），命令行参数不会被转发
scripts/deploy/tools/jump-run 198.51.100.10 --sudo - <<'SH'
docker exec hundred-artisans-plan02-gateway node /app/dist/cli/context.js <子命令> …
SH
```

| 子命令 | 用途 |
|---|---|
| `list [--scope S --scope-id N] [--include-archived]` | 列出笔记（不打印正文） |
| `get <id>` / `revisions <id>` | 查看正文 / 历史版本；`<id>` 可以是 `list` 输出的数字 id，也可以是稳定 id（`system/<slug>` / `<scope>/<scopeId>/<slug>`） |
| `upsert --scope S --scope-id N --slug X --title T (--body TEXT \| --body-file PATH) [--source nightly]` | 创建或按 slug 更新 |
| `archive <id> [--source nightly]` / `revert <id> --version N [--source nightly]` | 归档 / 回滚（`<id>` 同上，两种写法都接受） |
| `propose --scope user\|project --scope-id N --slug X --title T (--body …) [--rationale R] [--evidence-json J]` | 生成待确认提议 |
| `apply <proposalId>` / `reject <proposalId>` | 人工审批提议（`--reviewer USER_ID` 必须是现有用户；nightly 模式一律拒绝） |
| `export [--dir DIR]` | 导出 Markdown 快照 |
| `lint` | 断链/非法链接/孤儿/超长/系统层超预算 |

夜间边界（代码层兜底）：

- `--source nightly` 只能写 / 归档 / 回滚 `system` / `role`；`user` / `project` 只能 `propose`；
- 夜间单条正文 ≤1200 字符（回滚的旧版本同样受此限制）；`system/safety` 不可写、不可归档、
  不可回滚；`apply` / `reject` 是人工动作，nightly 模式直接拒绝；
- CLI 通过 `docker exec`（宿主机 root）执行，守卫是**策略约束而非权限边界**：审计只记录
  `source` 与 `reviewer` 作为归因，真正的授权边界在 HTTP 路由层（登录 + CSRF + 角色）；
- 触发门槛：**≥3 次且跨 ≥2 个会话**，或用户明确要求记住；优先工具误用 → 工作区/路径知识 →
  角色经验 → 用户稳定偏好；
- 写入后跑 `lint`，超预算先合并/精简；报告记「上下文变更」，台账可追踪（source=nightly，
  可按版本回滚）。

## 8. Markdown 快照导出

`POST /api/admin/context/export` 与 CLI `export` 写同一个目录（`CONTEXT_EXPORT_DIR`，默认
`/data/context-export`）：

- 每条笔记一个 `.md`（frontmatter：id/scope/scopeId/slug/title/version/source/updated_at）；
- `_backlinks.md`：反向链接清单；`_graph.json`：id → links/backlinks；
- 导出是**全量快照**（admin），只写不删，目录里其它文件原样保留。

dev 宿主机路径：
`/home/deploy/docker/data/volumes/hundred-artisans-plan02_hundred-artisans-data/_data/context-export/`
（可直接用 Obsidian 打开该目录；`[[...]]` 会解析为链接）。

## 9. 配置项

| 变量 | 默认 | 说明 |
|---|---|---|
| `CONTEXT_MAX_CHARS` | `12000` | 每用户生效上下文总预算（字符） |
| `CONTEXT_EXPORT_DIR` | `/data/context-export` | 快照导出目录（容器内路径） |

运行时代码见 `apps/gateway/src/context/`；迁移见 `apps/gateway/src/migrations/005-context.sql`。

## 10. 部署与升级

- **控制面**（迁移 + API + 管理台）：

  ```bash
  IMAGES="gateway admin-ui" scripts/dev/ship-images.sh
  scripts/dev/deploy-gateway.sh
  ```

  迁移 005 在网关启动时自动执行（纯增量），无需手工 SQL。

- **运行时**（托管块注入）：需要重新构建并发布 `runtime` 镜像：

  ```bash
  IMAGES="gateway admin-ui runtime" scripts/dev/ship-images.sh
  scripts/dev/deploy-gateway.sh
  ```

  旧 runtime 镜像不认识 `HA_CONTEXT_B64`，不会写托管块；升级到新镜像后，用户在下次
  访问时按需重建，新会话即生效。

- **验收**：
  1. `sqlite3 /data/hundred-artisans.db "select scope,slug from context_notes"` 应看到三条 seed；
  2. 登录管理台 `/context`，系统页签能看到三条笔记；
  3. 访问一个测试用户 `/t/<username>/` 触发重建，然后
     `docker exec dsh-<username> grep -A3 'hundred-artisans:context:begin' /home/artisan/.agents/AGENTS.md`；
  4. 块外原有内容仍在；改动一条用户笔记后，下一轮新会话能看到新内容。

## 11. 排障

| 现象 | 处理 |
|---|---|
| 容器启动即退出，日志提示托管块标记损坏 | 进入 home 卷，把 `AGENTS.md` 里的 `hundred-artisans:context:begin/end` 标记补全（成对、顺序正确）或整段删除后重启容器 |
| 改了笔记但会话里没变化 | 指令基线在会话开始时读取；开新会话，或重启容器（`/api/admin/tenants/:id/restart`） |
| `system_over_budget` | 合并/精简系统层笔记，或调大 `CONTEXT_MAX_CHARS`（不建议无限加大） |
| 笔记里的 `[[...]]` 没变成链接 | 目标 id 不是完整 id、已被归档，或不在当前用户可见范围；lint 会报断链/非法链接 |
| 管理台看不到用户笔记正文 | 只有 admin 能在 `/context` 的用户页签查看；普通用户在 `/my-context` 只看自己的 |

更多能力边界见 [known-limits.md](known-limits.md) §17。
