# 用量账本与报表（v1 网关口径）

> 迁移 `016-usage-ledger.sql`。采集**网关可直接观测**的 HTTP 请求与租户容器运行区间，
> 提供管理 API 与管理台 `/usage` 报表。token/模型/工具调用等只在租户 home 卷里的数据
> 不在本账本内（见 §8 与 [known-limits.md](known-limits.md)）。

相关文档：[limits.md](limits.md)（`report` 并发闸门）、[observability.md](observability.md)
（指标与日志）、[open-api.md](open-api.md)（Open API `/usage` 端点延后）、
[deployment.md](deployment.md)（部署与环境变量）、[known-limits.md](known-limits.md)。

## 1. 口径与边界

v1 只记录网关进程能直接看到的事实：

| 记录 | 不记录 |
|---|---|
| 每个 HTTP 请求的路由分类、状态类、耗时、会话用户、Open API Key | 真实 token 数、模型、工具调用、成本 |
| 租户容器的运行区间（start / stop / idle_stop / restart / error / remove） | 容器内 CPU/内存、dsh 会话数 |
| Open API Key 身份（`request.apiKey`） | WebSocket 升级流量（不计入） |
| 按会话用户的去重用户数 | 逐请求明细、来源 IP、UA、查询串 |
| 匿名请求（未登录）与 Open API 调用 | 租户内 MCP 工具调用次数 |

dsh 会话文件里的 token/模型/工具用量由离线脚本读取（`scripts/dev/usage-report.sh`），
与本账本相互独立；两者口径不要混用。

## 2. 数据模型（迁移 `016-usage-ledger.sql`）

### `usage_http_minute`

分钟桶 × 用户 × API Key × 路由分类 × 状态类的累计表：

- `bucket_minute`：UTC epoch 分钟（`floor(epoch_ms / 60000)`）。
- `user_id` / `api_key_id`：`0` 哨兵表示匿名 / 非 Open API。SQLite 唯一约束里 `NULL`
  互不相等，所以不能用 `NULL` 表达「无」。
- `route_class`：`health` / `metrics` / `tenant` / `open_api` / `admin` / `auth` / `api` / `other`。
- `status_class`：`2xx` / `3xx` / `4xx` / `5xx` / `other`（请求未完成记 `other`）。
- 只存增量：`request_count`、`duration_ms_sum`、`duration_ms_max`。

主键 `(bucket_minute, user_id, api_key_id, route_class, status_class)`；写路径按批
`insert ... on conflict do update` 累加。另建 `(user_id, bucket_minute)` 索引供按用户查询。

### `tenant_sessions`

每次租户容器运行一段区间：

- `user_id` + `username` 快照（用户删除后仍可读）、`started_at`、`ended_at`、`end_reason`。
- `end_reason`：`stop` / `idle_stop` / `restart` / `error` / `remove` / `reconcile`。
- 部分唯一索引 `(user_id) where ended_at is null`：每个用户最多一个未结束区间，
  重复开区间会被数据库拒绝（应用层先查后插，索引兜底）。

约定：纯增量、不设外键（历史用量要保留）；迁移器包事务，迁移文件不写 `BEGIN/COMMIT`。

## 3. 采集链路

```
最早 onRequest ── classifyRouteClass(rawUrl) 快照路由分类（/t/* 之后 raw.url 会被改写）
   │
onResponse ── UsageCollector.record(...)  ── 内存 Map 五元组聚合
   │                                           │ 默认 30s 批量 upsert
   │                                           ▼
   │                                        SQLite（usage_http_minute）
TenantService ensure/stop/restart/remove/error ── TenantSessionRecorder ── 同上（单行写）
```

- **永不抛错**：`record()` 在请求的 `onResponse` 里同步执行，整段 try/catch；采集、刷盘、
  清理任何失败只告警，不影响请求主链路。
- **缓冲**：内存按五元组聚合；缓冲键上限 10000，触顶先尝试刷盘，仍失败则丢弃该事件并
  只告警一次。
- **刷盘**：`setInterval` 默认 30000ms（`HA_USAGE_FLUSH_MS`）；进程关闭
  （`onClose`）做最终冲刷。**崩溃最多丢一个刷盘窗口（默认 30 秒）**。
- **租户生命周期**：`TenantService` 在 ensure 成功、stop（区分 idle）、restart、remove、
  启动失败（`tenant.error`）处记录；记录失败不影响容器操作。
- **启动对账**：网关启动时 `reconcileSessions(listRunning())`：
  - 账本里开着但容器不在运行 → 以 `reconcile` 关闭；
  - 容器在运行但账本没开区间 → 按最近一次 `tenant.start` / `tenant.restart` 审计时间
    补开（没有审计记录则用当前时间近似）。
- **保留清理**：`HA_USAGE_RETENTION_DAYS`（默认 120，必须 ≥ 报表窗口上限 92）；
  每 24 小时至多触发一次，按批（`DELETE ... limit`）清理分钟桶与**已结束**区间，
  运行中的区间不删。

### 路由分类

| 分类 | 匹配（只看路径，忽略查询串） |
|---|---|
| `health` | `/healthz`、`/readyz` |
| `metrics` | `/metrics` |
| `tenant` | `/t`、`/t/*`（租户代理入口） |
| `open_api` | `/api/open/*` |
| `admin` | `/api/admin/*` |
| `auth` | `/api/auth/*` |
| `api` | 其余 `/api/*` |
| `other` | 未匹配路径（含 404） |

分类必须在最早的 `onRequest` 做一次并快照：租户代理会把 `raw.url` 改写成上游路径。

### 状态类

`2xx` / `3xx` / `4xx` / `5xx` 按最终响应码归类；连接中断等**未完成**的请求记 `other`。

## 4. 管理 API

```text
GET /api/admin/usage/summary
GET /api/admin/usage/report
```

- 管理员会话（`roles.kind = admin`），只读，无 CSRF。
- 两个端点都经过 `report` 并发闸门（默认容量 1）：满员返回 `503 {"error":"server_overloaded"}`
  + `Retry-After: 5`，绝不排队。过载保护总开关（`HA_RATE_LIMIT=off`）关闭时闸门不启用。

### 参数

| 参数 | 语义 | 校验失败 |
|---|---|---|
| `from` / `to` | `YYYY-MM-DD`（按 `tzOffsetMinutes` 解释日界）或带时区的 ISO 时刻。两者都省略 = 截至 `now` 的最近 7 天；只给一个 → 错误；`from > to` → 错误 | `invalid_window` / `invalid_from` / `invalid_to` |
| `tzOffsetMinutes` | `-840..840`，默认 0（UTC）；用于本地日分组 | `invalid_tz_offset` |
| `groupBy` | `day`（默认）/ `user` / `route` | `invalid_group_by` |
| `projectId` / `orgUnitId` | 正整数；按**当前**项目成员 / **当前**主岗组织子树过滤（见 §6） | `invalid_project_id` / `invalid_org_unit_id` |
| `limit` / `offset` | report 分页；`limit` 夹取 1..500（默认 50），`offset ≥ 0` | — |

窗口超过 **92 天**返回 `400 {"error":"window_too_large"}`；所有错误都是 `400 { "error": "<code>" }`。

### summary 响应

窗口（`from`/`to`/`tzOffsetMinutes`）+ 请求总量：

- `requests`：`total`、`status`（五个状态类分布）、`users`（会话用户去重）、`apiKeys`
  （Open API Key 去重）、`anonymousRequests`、`durationMsSum`、`durationMsMax`。
- `runtime`：`sessions`（窗口内运行区间数）、`runtimeSeconds`（按窗口裁剪求和）、
  `activeUsers`、`openSessions`（当前未结束区间数）。
- `approximation`：有项目/组织过滤时为 `{ project: 'current_members' | null,
  org: 'current_primary_post_subtree' | null, note }`，否则 `null`。

### report 响应

`groupBy` 决定行类型（判别联合），带 `total` / `limit` / `offset` 与 `approximation`：

- `day`：**本地日**（`date(bucket_minute*60 + tz*60, 'unixepoch')`），运行秒数按窗口裁剪后
  切日；只有运行、没有请求的日补 0 行。
- `user`：按用户聚合后左连 `users` 取**当前**展示名/用户名；匿名行 `userId = 0` 排最后。
- `route`：按 `route_class` 聚合，标签用共享枚举 `USAGE_ROUTE_CLASS_LABELS`。

分页在 TS 侧合并、排序后切片，`total` 稳定（与 `limit/offset` 无关）。

## 5. 时区与日界

管理台把本地日期编码成带本地时区的 ISO 时刻：
`new Date('YYYY-MM-DDT00:00:00.000').toISOString()`（日初）与 `T23:59:59.999`（日末），
同时传 `tzOffsetMinutes = -new Date().getTimezoneOffset()`。API 直接收 `YYYY-MM-DD` 时，
按同一个 `tzOffsetMinutes` 解释日界——两种写法等价，服务端统一换算成绝对窗口。

跨月/跨年、夏令时切换由本地日切分函数（`splitIntervalByLocalDay`）与 SQL 的
`date(..., 'unixepoch')` 同构处理，前端趋势图的零填充也用 UTC 日期算术，不会出现空档或 NaN。

## 6. 近似声明

项目/组织过滤与归属是**按当前关系回算**的，不是历史时点事实：

- `projectId`：当前 `project_members` 中的成员。
- `orgUnitId`：当前 `user_org_memberships.is_primary = 1`、在有效期内、且
  `org_units.path` 落在该单元子树内（与既有数据范围谓词同源）。

历史窗口内发生的成员变更、岗位调整不会还原。响应里的 `approximation` 字段、管理台的
常驻提示与 CSV 水印里的筛选快照都会明示这一点。

## 7. 管理台 `/usage`

- 筛选：本地日期范围（默认近 7 天，预设 7/30/90；**超过 92 天在本地直接拦截**，不发请求）、
  `groupBy`、项目下拉（`listProjects`）、组织树（`getOrgTree`）。
- 请求语义：先 `summary` 再 `report` **串行**，避免两个请求同时挤 `report` 闸门；
  切换筛选走合并调度（`nextTick`），并用单调递增序号丢弃迟到的旧响应（含组件卸载后）。
- KPI 卡：请求总数、4xx、5xx、平均/最大耗时、独立用户、运行时长、活跃用户、请求状态。
- 趋势图：仅 `day` 分组；零依赖内联 SVG 柱状图（`rect.usage-bar` + `<title>`，
  缺失日补 0，全零不出 NaN），`role="img"` + `aria-label`。
- 表格：三种分组各一套列，服务端分页（默认 50，可选 20/50/100/500）。
- CSV 导出：按 500 行/页拉取，上限 5 万行；RFC4180 引号 + 公式注入中和（前导 `'`）
  + UTF-8 BOM + 末尾水印行（导出人 / 导出时间 / 筛选 JSON，经 `maskDeep` 脱敏）；
  文件名 `用量报表_YYYYMMDD_HHmm.csv`。
- 闸门繁忙时显示「报表查询繁忙（并发闸门已满），请稍后重试」并提供重试按钮。

## 8. 运维

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `HA_USAGE_FLUSH_MS` | `30000` | 刷盘间隔（毫秒）；崩溃最多丢一个窗口 |
| `HA_USAGE_RETENTION_DAYS` | `120` | 分钟明细与已结束区间保留天数，必须 ≥ 92 |

两项都在 `docker-compose.yml` 的 gateway `environment` 白名单里（值来自 `.env`），
模板见 `.env.example`。

### 核对 SQL

```sql
-- 最近一分钟桶的时间范围与行数
select count(*) as rows, min(bucket_minute) as min_bucket, max(bucket_minute) as max_bucket
  from usage_http_minute;
-- 最近 10 个租户运行区间
select id, user_id, username, started_at, ended_at, end_reason
  from tenant_sessions order by id desc limit 10;
-- 迁移头应为 016
select version from schema_migrations order by version desc limit 1;
```

启动日志会打印本次应用的迁移与迁移前快照路径（stderr），例如
`applied migrations 016-usage-ledger.sql; pre-migration backup /data/migration-backups/...`。
管理台「系统状态」（`/api/admin/system-status`）能看到 `report` 闸门的容量与在途数。

## 9. 已知限制与下一增量

- **token / 模型 / 工具调用 / 成本**：网关不可观测，只在租户 home 卷的 dsh 会话文件里，
  需要离线解析；留给 AgentOps / 运行时下一增量。
- **WebSocket 升级**不计入请求数。
- **运行时长为网关观测口径**：容器自愈、网关停机期间的启停只能由启动对账近似；
  `reconcile` 区间的时间边界是估算值。
- **项目/组织归属**只按当前成员关系与当前主岗回算，非历史时点事实（§6）。
- **无逐请求明细**：没有 IP、UA、查询串、requestId；排障仍用结构化请求日志。
- **单网关副本**：分钟桶与区间都在本地 SQLite；多副本部署需先解决单副本前提
  （见 known-limits.md「仅支持单网关副本」）。
- **Open API `/usage` 端点**延后（数据已具备）；无异步导出/jobs，无多网关聚合。
