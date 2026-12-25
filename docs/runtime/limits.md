# 限流、降级与熔断（P0）

网关的过载保护由三层组成：**请求限流**（IP / 用户 / 路由组）、**并发闸门**
（重活同时执行数）和**集成探测熔断**（外部系统连续失败后冷却）。三者都是
单进程内存实现，与 known-limits §6「单网关副本」的前提一致；重启即清零，
多副本部署时各自计数（P2 迁 Postgres / 网关蓝绿前不适用）。

## 1. 请求限流

在会话解析之后、业务逻辑之前执行（`apps/gateway/src/http/app.ts` 的 onRequest 钩子）。
分类顺序：

| 维度 | 适用 | 默认配额 | 说明 |
|---|---|---|---|
| 路由组 `export` | `POST /api/admin/context/export` | 6 次/分钟/用户 | 全量落盘重活，先于用户维度单独计数 |
| 路由组 `heavy` | `GET /api/admin/audit/verify` | 10 次/分钟/用户 | 全链复算重活 |
| 匿名 `ip` | 未登录请求 | 300 次/分钟/IP | 挡撞库与匿名扫接口；`request.ip` 受 `TRUST_PROXY` 影响 |
| 登录 `user` | 已登录请求 | 1200 次/分钟/用户 | 管理台正常操作远低于此值 |

- 超限返回 **429** `{ "error": "rate_limited" }` + `Retry-After`（秒）。
- **不参与限流**：`/healthz`、`/readyz`、`/metrics`（探活与抓取），以及租户入口
  `/t/**`（工作区数据面：静态资源、长连接不占管理 API 配额）。
- 被拒请求不进入业务逻辑，也不再延长自己的窗口；被拒次数计入指标与状态页。
- 匿名维度是 IP 桶、登录维度是用户桶，互不影响：同一出口 IP 的匿名请求
  不会因为某个登录用户打满配额而被连带拒绝。

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `HA_RATE_LIMIT` | `on` | `off` / `false` / `0` 关闭请求限流**与并发闸门**（排障用） |
| `HA_RATE_LIMIT_IP_PER_MIN` | `300` | 每 IP 每分钟匿名请求上限 |
| `HA_RATE_LIMIT_USER_PER_MIN` | `1200` | 每用户每分钟请求上限 |

> 生产在 nginx 后面时必须设置 `TRUST_PROXY`（见 `.env.example`），否则 `request.ip`
> 是代理地址，所有匿名流量会共享一个 IP 桶。

## 2. 并发闸门

重活同时执行数到达容量后立即返回 **503** `{ "error": "server_overloaded" }` +
`Retry-After`，绝不排队等待。网关关闭过载保护时闸门整体不启用。

| 闸门 | 保护的接口 | 默认容量 | 超时 Retry-After |
|---|---|---|---|
| `export` | `POST /api/admin/context/export` | 1（`HA_EXPORT_CONCURRENCY`） | 5s |
| `heavy` | `GET /api/admin/audit/verify` | 1 | 5s |
| `supply` | `POST /api/projects/:id/capability-readiness/check` | 2 | 3s |
| `container` | `POST /api/admin/tenants/:id/restart\|stop` | 2 | 5s |
| `login` | `POST /api/auth/login`（口令校验段） | 8 | 2s |
| `report` | `GET /api/admin/usage/summary\|report`（用量报表） | 1 | 5s |

登录闸门防止大量并发 argon2 校验打满 CPU；它在「用户名+IP 失败限速」之后检查，
被锁定的重试不会占用名额。

## 3. 集成探测熔断

`ProbeService` 对每个集成键维护连续失败计数：

- 超时、不可达、HTTP 4xx（除 401/403）/5xx 都算失败；`ok` 重置计数。
- 连续失败达到 `HA_PROBE_FAILURE_THRESHOLD`（默认 3）后进入冷却
  `HA_PROBE_COOLDOWN_MS`（默认 60000）。冷却期内 `probe()` 与列表只读
  **都不发起外呼**，返回新的探测状态 `circuit_open`（管理台显示「熔断冷却中」）。
- 冷却结束自动半开：下一次探测照常外呼，成功则完全复位，失败重新累计。
- 探测结果本身仍按 60s 缓存（成功与失败都缓存），避免连续点击反复外呼。

## 4. 指标

| 指标 | 类型 | 标签 | 含义 |
|---|---|---|---|
| `ha_rate_limited_total` | counter | `scope=export\|heavy\|ip\|user` | 请求限流拒绝数 |
| `ha_overload_rejected_total` | counter | `gate` | 并发闸门拒绝数 |
| `ha_gate_active` | gauge | `gate` | 闸门当前进行中的请求数 |
| `ha_gate_capacity` | gauge | `gate` | 闸门配置容量 |
| `ha_probe_circuit_state` | gauge | `integration` | 1=熔断中，0=正常 |
| `ha_probe_circuit_open_total` | counter | `integration` | 熔断打开次数 |

## 5. 管理台「系统状态」

`/system`（仅管理员）读取 `GET /api/admin/system-status`，只读展示：

- 限流开关、四类配额、各维度跟踪键数与累计拒绝数；
- 各闸门的进行中 / 容量 / 累计拒绝；
- 各集成的熔断状态、连续失败数、剩余冷却与最近失败时间。

该接口不触发探测、不读取任何凭据。

## 6. 排查

| 现象 | 可能原因 | 处置 |
|---|---|---|
| 管理台突然全量 429 | 出口 IP 共享 + `TRUST_PROXY` 未开，匿名桶被打满；或有人狂刷接口 | 看 `/system` 的拒绝计数与 `/metrics` 标签定位维度；确认 `TRUST_PROXY` |
| 登录返回 429 `too_many_attempts` | 用户名+IP 失败限速（`LoginRateLimiter`，默认 5 次/15 分钟） | 等窗口结束或成功登录复位；不是本页的请求限流 |
| 登录返回 503 `server_overloaded` | 登录并发闸门满（默认 8） | 通常意味着异常并发；查来源后再考虑调容量 |
| 导出/审计校验 503 | 闸门容量为 1，上一次还没跑完 | 等 `Retry-After`；不要提高容量除非确认磁盘/CPU 余量 |
| 集成探测显示「熔断冷却中」 | 外部系统连续失败 | 冷却结束自动重试；先修复外部系统或检查 registry 里的探测 URL |
| 限流明显误伤 | 单进程窗口在阈值附近波动 | 临时 `HA_RATE_LIMIT=off` 放行，定位后再调阈值 |

## 7. 边界

- 计数只在网关进程内存中：重启清零；不做跨副本共享（单副本前提下成立）。
- API Key 维度的限流属于 Open API（P1），本次未实现。
- 请求体大小、连接数上限由 Fastify/Node 与前置 nginx 负责，不在本模块范围。
- 租户入口 `/t/**` 不做请求限流；它的滥用边界由每用户容器、空闲回收与
  WebSocket 升级逻辑控制。
