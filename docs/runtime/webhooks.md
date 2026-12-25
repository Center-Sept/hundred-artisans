# Webhook 事件订阅

外部系统通过 Webhook 接收 hundred-artisans 的业务事件。订阅以 HMAC-SHA256 签名回调，
失败自动退避重试，达到上限进入终止（DLQ），可在管理台查看每次投递的结果。

## 事件目录

| 事件 | 触发点 | 载荷要点 |
|---|---|---|
| `project.created` | 创建项目 | `projectId`、`name`、`orgUnitId` |
| `project.updated` | 修改项目名称/描述/组织单元 | `projectId`、`changed[]` |
| `project.deleted` | 删除项目 | `projectId`、`name` |
| `project.member.added` | 添加项目成员 | `projectId`、`userId`、`username`、`role` |
| `project.member.updated` | 成员角色变更 | 同上 |
| `project.member.removed` | 移除项目成员 | `projectId`、`userId`（可含 username/role） |
| `project.integration.updated` | 管理台或 Open API 更新集成配置 | `projectId`、`systemKey`、`enabled`、`changedKeys`；经 Open API 时带 `via: "api_key"` 与 `keyPrefix` |
| `api_key.created` | 创建 API Key | `keyId`、`name`、`prefix`、`scopes`、`expiresAt`（绝不含令牌） |
| `api_key.revoked` | 撤销 API Key | `keyId`、`name`、`prefix` |
| `webhook.test` | 管理台「测试」按钮 | `subscriptionId`、`message`；只能手动触发，不能订阅 |

事件只描述「发生了什么」，不承担状态同步；接收方需要完整数据时应回查 Open API 或管理 API。
事件在业务动作成功后异步入队，**网关不重放历史事件**：订阅创建前发生的事件不会补发。

## 订阅与投递模型

- 订阅（`webhook_subscriptions`）：名称、回调 URL、事件集合、可选项目范围、启用状态。
  `projectId = null` 是全局订阅，接收所有项目的事件；非空时只接收该项目的事件。
- 投递（`webhook_deliveries`）：每个 `(subscription_id, event_id)` 唯一。业务事件与
  `webhook.test` 都走同一张表；投递状态为 `pending / delivering / success / dead`。
- 网关后台每 `HA_WEBHOOK_TICK_MS`（默认 5s）扫描到期投递，单批最多 20 条；
  进程在投递中退出时，锁超过 `2×timeout + 30s` 会重新入队，`attempts` 不重置。
- 重试退避：30s、2m、10m、30m、2h、6h、24h；第 8 次失败进入 `dead`（DLQ）。
  `HA_WEBHOOK_MAX_ATTEMPTS` 可调整上限。
- 管理台可对任意订阅手动「测试」，同步尝试一次并展示 HTTP 状态/错误码。

## 请求格式

```http
POST /your/path HTTP/1.1
Content-Type: application/json
User-Agent: hundred-artisans-webhook/1
X-Hundred Artisans-Event: project.created
X-Hundred Artisans-Delivery: 42
X-Hundred Artisans-Signature: t=1765353600,v1=<hex hmac-sha256>
```

正文是事件信封：

```json
{
  "id": "0b0c…uuid",
  "kind": "project.created",
  "occurredAt": "2026-12-10T08:00:00.000Z",
  "projectId": 12,
  "actor": { "id": 3, "username": "alice" },
  "data": { "projectId": 12, "name": "Alpha", "orgUnitId": null }
}
```

- `data` 会在入队前经过统一脱敏（`maskDeep`）：命中敏感键（password/token/secret 等）
  的字段直接移除；载荷上限 16KB，超限的事件丢弃并记固定告警，不影响业务动作。
- 签名计算：`v1 = hex(HMAC-SHA256(secret, "<t>.<raw body>"))`。接收方应校验：
  1. 时间戳与当前时间相差不超过 5 分钟（防重放）；
  2. 用常量时间比较签名；
  3. 通过后再解析 JSON。
- 重试会使用新的时间戳重新签名；`X-Hundred Artisans-Delivery` 在同一次投递的重试中保持不变，
  接收方可据此做幂等。

## 出站安全策略

- 默认只允许 `https://`；`HA_WEBHOOK_ALLOW_HTTP=1` 仅用于本地/内网联调。
- URL 不能包含用户名/口令；不支持非 http(s) 协议。
- 每次投递前解析 DNS 并拒绝回环/私网/链路本地/保留地址（含 IPv4-mapped IPv6），
  校验结果直接交给连接层（防 DNS rebinding）；`HA_WEBHOOK_ALLOW_PRIVATE=1`
  仅用于内网验证。
- 不跟随重定向；单次超时 `HA_WEBHOOK_TIMEOUT_MS`（默认 5s）；
  响应最多读取 4KB，2xx 视为成功。
- 错误只落固定错误码（`timeout`、`address_blocked`、`dns_empty`、`http_<status>`、
  网络错误码小写等），不保存目标地址、响应正文或任何密钥。

## 签名密钥

- 订阅创建时生成 `whsec_` + 32 字节随机数（base64url），用与个人凭据相同的主密钥
  （`HA_SECRETS_KEY`）加密落库，AAD 绑定订阅 id；轮换时旧密钥立即失效。
- 明文只在创建/轮换响应里出现一次；列表、详情、投递记录与审计都不含密钥。
- 未配置主密钥时，创建/轮换返回 `503 secrets_key_missing`；已有订阅的投递保持
  `pending` 并记录固定错误码，配置密钥后恢复。

## 管理接口

全部位于 `/api/admin/webhooks`，仅全局管理员，写操作走双提交 CSRF：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/webhooks` | 订阅列表（含最近投递/成功时间） |
| POST | `/api/admin/webhooks` | 创建，返回一次性 `secret` |
| PATCH | `/api/admin/webhooks/:id` | 改名称/URL/事件/启用状态（范围不可改） |
| POST | `/api/admin/webhooks/:id/disable` | 停用并记录原因 |
| POST | `/api/admin/webhooks/:id/rotate-secret` | 轮换，返回新的一次性 `secret` |
| POST | `/api/admin/webhooks/:id/test` | 同步测试投递 |
| GET | `/api/admin/webhooks/:id/deliveries` | 最近 50 条投递 |

审计事件：`webhook.create/update/disable/secret.rotate/test`；detail 只记订阅 id、
事件集合、URL host、变更字段与投递结果，不记完整 URL 与密钥。

## 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `HA_WEBHOOK_ALLOW_HTTP` | `0` | 允许 http（仅联调） |
| `HA_WEBHOOK_ALLOW_PRIVATE` | `0` | 允许解析到私网/回环（仅内网验证） |
| `HA_WEBHOOK_TIMEOUT_MS` | `5000` | 单次投递超时 |
| `HA_WEBHOOK_MAX_ATTEMPTS` | `8` | 最大尝试次数，超过进入 dead |
| `HA_WEBHOOK_TICK_MS` | `5000` | 投递器扫描间隔 |

## 运维与排障

- 状态总览：管理台「Webhook」页；投递记录按订阅查看。
- 数据库排查（只读）：`webhook_deliveries.status`、`attempts`、`last_error`、
  `next_attempt_at`；`dead` 记录可据此判断接收方长时间不可用。
- 修改 URL/事件后无需重建任何组件；停用订阅立即停止新事件入队，已入队的投递仍会继续。
- 删除项目会级联删除该项目的订阅与投递记录；全局订阅仍会收到 `project.deleted`。
- 备份：订阅与投递都在主库内，随 `backup.sh` 一起备份；投递记录未做单独清理，
  可在需要时按 `created_at` 归档（后续可加 CLI）。

## 边界（known limits）

- 事件是**至少一次**语义：接收方必须按 `X-Hundred Artisans-Delivery` 幂等处理。
- 订阅与投递都在网关主库；当前部署为单网关，多副本部署需统一投递器或加分布式锁。
- 不做事件回放、不做按事件类型的频率限制（接收方应自行限流/熔断）。
- `webhook.test` 不进入订阅目录；测试投递同样计入投递记录与审计。
- Webhook 只覆盖上表事件；租户运行态、登录、审计链等事件暂不对外。
