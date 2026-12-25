# 公共知识库（人读 Knowledge Base）

hundred-artisans 的**人读知识库**：分类 + Markdown 文章 + 中文全文搜索，按**租户 / 项目 / 群组 / 用户**
四层范围控制可见性，带版本历史、归档与幂等导入。数据存 `hundred-artisans-data` 里的 SQLite
（迁移 `012-knowledge-base.sql`），随现有 `backup.sh` 一起备份。

它和智能体的知识库是**两个独立数据源**：`/home/artisan/knowledge` 的只读挂载由宿主同步脚本维护，
本期不动；人读知识库只供人在管理台阅读与维护（后续如需进入智能体上下文另立计划）。

## 1. 四层范围

每篇文章恰好属于一个范围，归属键由数据库 CHECK 约束保证「有且只有一个」：

| 范围 | 归属键 | 谁能读 | 谁能写（建/改/发布/归档/恢复/回滚） |
|---|---|---|---|
| `tenant` 租户 | — | 所有登录用户 | 全局管理员 |
| `project` 项目 | `project_id` | 项目成员 + 全局管理员 | 项目 owner / admin + 全局管理员 |
| `group` 群组 | `org_unit_id` | 该单元及**全部下级单元**的在职成员 + 祖先单元 manager（向下覆盖）+ 全局管理员 | 本单元或**祖先单元**的 manager + 全局管理员 |
| `user` 用户 | `owner_user_id` | 本人 + 全局管理员 | 本人 + 全局管理员 |

- 群组可见性走 `org_units.path` 物化路径前缀判定（`mu.path like target.path || '%'`），
  任职有效期之外的成员关系不算数。
- 权限语义：完全无关的资源一律 **404**（不暴露存在性）；「能读但不能管」的写请求返回 **403**。
  项目范围另有一条：`includeAllStatuses=1`（看草稿/归档）只对项目 owner/admin 或单元 manager
  开放，且必须带上 `projectId` 或 `orgUnitId`，否则 400。
- 草稿与归档文章不出现在普通列表/搜索结果里；管理员和管理视图可见全部状态。

## 2. 数据与接口

### 2.1 表

- `kb_categories`：slug（`^[a-z0-9][a-z0-9-]{0,63}$`）、名称、描述、排序；slug 唯一。
- `kb_articles`：`scope` + 归属键、标题（≤120）、摘要（≤300）、正文 Markdown（≤100000 字符）、
  标签（≤10 个 × 每个 ≤20 字符）、分类、状态（`draft` / `published` / `archived`）、
  version、`published_at`、`import_source` / `import_path` / `content_hash`（导入幂等键，
  唯一索引）、创建/更新人。
- `kb_article_revisions`：每次内容更新把上一版写入版本表，保留最近 50 版；
  回滚 = 以旧内容写一个新版本，历史不丢。

### 2.2 API（摘要）

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/api/kb/categories` | 登录 | 分类及可见文章数 |
| GET | `/api/kb/articles` | 登录 | `q` / `categoryId` / `scope` / `projectId` / `orgUnitId` / `tag` / `limit` / `offset`；只返回可见且已发布（`includeAllStatuses=1` 见 §1） |
| GET | `/api/kb/mine` | 登录 | 本人用户级文章（含草稿/归档） |
| GET | `/api/kb/articles/:id` | 可见范围 | 详情：`body`（Markdown 原文）+ `bodyHtml`（服务端消毒后的 HTML）+ `canManage` |
| POST | `/api/kb/articles` | 按范围 | 创建草稿 |
| PATCH | `/api/kb/articles/:id` | 同上 | 更新内容字段 |
| POST | `/api/kb/articles/:id/publish` / `archive` / `restore` | 同上 | 状态流转 |
| GET | `/api/kb/articles/:id/revisions` | 同上 | 版本列表（不含正文） |
| POST | `/api/kb/articles/:id/revert` | 同上 | 回滚到指定版本（body `{version}`） |
| GET | `/api/admin/kb/articles` | 全局管理员 | 管理视图（全部状态、可按 scope/status 过滤） |
| POST/PATCH | `/api/admin/kb/categories` | 全局管理员 | 分类增改 |

- 错误码：`invalid_scope` / `invalid_category` / `category_exists` / `invalid_query` /
  `invalid_title` / `invalid_summary` / `invalid_body` / `invalid_tags` / `article_not_found` /
  `article_archived` / `revision_not_found` / `forbidden` / `not_found`。
- `/api/kb/**` 不在 `/api/admin/**` 的全局守卫里，写接口自行挂 CSRF；管理接口复用全局
  admin + CSRF 守卫。
- 审计：`kb.article.create/update/publish/archive/restore/revert/import`、`kb.category.*`；
  detail 只记 id / scope / 归属键 / 标题 / 正文长度 / 变更字段，**不记正文**。

### 2.3 搜索

FTS5 trigram 索引（`kb_articles_fts`）在网关启动时由 `KbStore` 建好；中文 ≥3 字走 FTS，
1–2 字或 FTS 不可用时回退 `like '%q%'`（标题/摘要/正文/标签），两路合并去重。
查询串会转义 FTS 特殊字符；结果按相关度 + 更新时间排序，列表只带服务端截取的片段。

### 2.4 Markdown 渲染

详情接口服务端渲染：`markdown-it`（禁 raw HTML）→ `sanitize-html` 白名单
（标题/段落/列表/代码/表格/引用/链接/图片 https）。链接只允许 `http(s)` 与站内相对路径，
外链加 `rel="noopener noreferrer"`，图片加 `loading="lazy"`，本期不做上传。

管理台的 `v-html` 例外**只有一处**：文章正文渲染 `bodyHtml`。列表、摘要、标题等一律纯文本插值。

## 3. 管理台

- 导航「知识库」（所有登录用户）→ `/kb`：左侧分类 + 搜索；页签
  **全部 / 租户 / 项目 / 群组 / 我的**；「我的」走 `/api/kb/mine`，含本人草稿。
- 新建时可选范围由权限推导：所有人有「我的」；管理员另有租户、全部项目、全部激活单元；
  非管理员另有自己是 owner/admin 的项目、及自己是 manager 的单元。
- 文章页 `/kb/:id`：标题/摘要/标签/范围徽标、正文渲染、发布/归档/恢复、编辑、历史与回滚；
  无权限或不存在统一显示「文章不存在，或你没有访问权限」。
- 管理员另有「管理视图」开关（全部状态文章）与分类管理。
- 项目详情页「知识库」tab：成员只读；owner/admin 可见草稿并在本页新建。

## 4. 导入器（CLI）

在网关容器内执行（也适用于宿主对镜像执行 `docker exec`）：

```bash
node /app/dist/cli/kb.js import \
  --dir <markdown 目录> --scope tenant|project|group|user \
  [--project-id N | --org-unit N | --owner-user N] \
  [--category <slug>] [--source <label>] [--publish] [--dry-run]
```

- **范围与归属键必须一一对应**：`project` 要 `--project-id`，`group` 要 `--org-unit`（必须是
  激活单元），`user` 要 `--owner-user`，`tenant` 不允许任何归属参数；多点/少点直接退出码 2。
  归属对象在开跑前校验存在性，避免批处理到一半才失败。
- **文件**：只处理 `.md` / `.markdown`（递归，跳过隐藏目录与 `node_modules`），单文件 ≤256KB。
  可选 frontmatter 只认 `title` / `summary` / `tags`（逗号分隔）；缺省标题取首个一级标题，
  再退化为文件名（去扩展名）。
- **幂等**：按 `import_source + import_path` 匹配（`--source` 缺省为 `cli:<目录名>`）。
  正文 sha256 相同 → 跳过；不同 → 版本化更新并记版本；`--publish` 会把草稿发布，
  不改正文时也可以用它把旧草稿补发布。**范围与归属保持首次导入时的决定**，重导入不会
  把文章搬进另一个项目的可见范围。
- **归档文章不复活**：目标文章已归档时重导入记 `skipped/archived`；需要恢复内容请先在
  管理台恢复该文章再导入（本期不提供 `--include-archived` / `--allow-sensitive` 开关）。
- **敏感信息扫描（默认拒绝写入）**：私钥块、`Authorization:` 头、
  `password=`/`token=`/`secret=`/`api_key=` 赋值、AWS `AKIA…`、`sk-…` 形 key。
  命中文件整篇 `blocked`，报告只列**路径 + 命中类型**，绝不打印命中值。
- **`--dry-run`**：只读。不写库、不写审计；输出与真实执行相同的 created/updated/skipped/
  blocked 预判，用于上线前核对。
- **审计**：每批次一条 `kb.article.import`（actor 为空，detail 含 source/scope/归属键/
  publish/scanned/created/updated/skipped/sensitiveBlocked），不含正文与敏感值。
- 输出一律 JSON（`files[]` 逐文件 path/action/reason/sensitive），便于夜间任务与脚本消费。

## 5. 备份与生命周期

- 文章、分类、版本都在 `hundred-artisans-data` 的 SQLite 内，现有备份/恢复流程自动覆盖，无需新卷。
- 本期只做归档不做硬删除；归档文章管理视图可见、可恢复。
- 版本保留最近 50 版；更早的版本自动清理。

## 6. 已知边界

- 无附件上传/图片上传（图片仅允许 https 外链）。
- 无跨文章移动范围（范围与归属创建后不可改，避免资料被悄悄搬进别的可见域）。
- 导入不解析 Wiki 链接或相对链接；正文里的相对链接按站内路径处理。
- 搜索是 FTS5 trigram + LIKE，未做分词器定制；超短查询（1 字）在大库上较慢。
- 人读知识库暂不进入智能体上下文（`/home/artisan/knowledge` 仍走宿主同步）。

## 7. 验证

- 单元：可见性矩阵（租户/项目/群组向下广播/祖先 manager/无关用户/管理员）、搜索两条路径、
  XSS 载荷、导入幂等与敏感扫描、审计不含正文。
- E2E：`scripts/dev/e2e-kb.sh`（K01–K06、K03b/K03c），与既有 79 条用户场景同跑。
- dev 迁移核对：`012-knowledge-base.sql` 出现在 `schema_migrations`；`/api/kb/articles`
  返回空列表不 500；FTS 表存在或日志有降级告警。
