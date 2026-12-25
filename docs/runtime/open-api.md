# 对外 Open API（API Key）

面向外部系统（CI、发布流水线、报表、监控）的只读接口与少量非敏感写入。实现位于
`apps/gateway/src/openapi/` 与 `apps/gateway/src/http/routes.open.ts`，管理入口在管理台
「API 密钥」页（仅全局管理员）。

## 1. 入口与契约

- 基址：`/api/open/v1`
- OpenAPI 3.1 契约：`GET /api/open/v1/openapi.json`（**无需密钥**，不含敏感信息）
- 认证：`Authorization: Bearer ha.<prefix>.<secret>`
- 会话 Cookie 对 Open API **无效**：浏览器登录态不能调用这些接口，必须显式出示 key。

## 2. 密钥格式与存储

- 令牌格式 `ha.<prefix>.<secret>`：
  - `prefix`：9 字节随机数的 base64url（12 字符），用于 O(1) 定位；
  - `secret`：32 字节随机数的 base64url（43 字符），256 位熵。
- 数据库 `api_keys` 只保存 `prefix` 与 `sha256(secret)`，**永不保存明文**；比较使用常量时间。
- 明文只在创建响应（`POST /api/admin/api-keys`）中出现一次，管理台用一次性弹窗展示。
  关闭后无法再次查看；遗失只能新建一把并撤销旧 key。
- `expires_at` 为 null 表示不过期；`revoked_at` 非空表示已撤销。撤销保留行以便审计追溯。
- `last_used_at` 最多每 60 秒写一次，避免每个请求都写 WAL。
- `org_id` 列已预留（当前单组织部署恒为 null），供后续多组织隔离使用。

## 3. scope 与端点矩阵

Key 的可用动作 = **创建者的既有权限** ∩ **key 的 scope**。创建者被停用/删除后 key 立即失效。

| 方法 | 路径 | scope | 权限前提 |
|---|---|---|---|
| GET | `/whoami` | 任意有效 key | 无 |
| GET | `/projects` | `project:read` | 与 `/api/projects` 相同的可见范围 |
| GET | `/projects/:projectId` | `project:read` | 项目成员 / 全局管理员；非成员 404 |
| GET | `/projects/:projectId/members` | `project:read` | 同上 |
| GET | `/projects/:projectId/integrations` | `integration:read` | 项目成员 |
| PUT | `/projects/:projectId/integrations/:systemKey` | `integration:write` | 项目 owner / 全局管理员 |
| GET | `/projects/:projectId/readiness` | `readiness:read` | 项目成员 |
| GET | `/audit` | `audit:read` | `self`；`project` 需指定项目成员身份；`org` 按负责人子树 |

scope 目录（`packages/shared/src/api-keys.ts`）：

- `project:read` 项目与成员只读
- `integration:read` 集成配置只读
- `integration:write` 集成配置写入（仅非敏感字段）
- `readiness:read` 能力就绪只读
- `audit:read` 审计事件只读

`integration:write` 只接受集成目录声明的字段，**凭据永远不经过 Open API**；写入与管理台
走同一个实现（`integrations/update.ts`），审计事件带 `via: "api_key"`、`keyId` 与
`keyPrefix`，可与人工操作区分。

### 审计范围语义

- `scope=self`（默认）：只看 key 所有者本人的事件。
- `scope=project&projectId=N`：先校验主体是项目 N 的成员，再只返回**项目 N 成员**产生的事件；
  不会带出主体所在其它项目的事件。
- `scope=org`：与 `/api/me/audit?scope=org` 相同，按负责人子树过滤；普通成员自然退回本人。

## 4. 限流与错误码

- 每把 key 默认 **120 次/分钟**（滑动窗口，单网关内存实现）；超限返回
  `429 { "error": "rate_limited" }` + `Retry-After`。不同 key 独立计数。
- 匿名 IP 限流（300 次/分钟）仍会先作用于所有请求；两层是叠加关系。
- 错误统一为 `{ "error": "<code>" }`：

| HTTP | code | 说明 |
|---|---|---|
| 400 | `invalid_request` / `invalid_config` / `config_incomplete` | 集成写入参数问题 |
| 400 | `invalid_project_id` / `invalid_time` | 审计查询参数非法 |
| 401 | `unauthorized` | 缺少/无效/过期/已撤销的 key，或所有者已停用 |
| 403 | `insufficient_scope` | key 缺少所需 scope；响应带 `required` |
| 403 | `forbidden` | 项目权限不足（例如普通成员尝试写集成） |
| 404 | `not_found` | 项目/集成不存在，或非成员（不可枚举） |
| 429 | `rate_limited` | 超过每 key 限流 |

## 5. 示例

```bash
# 1) 管理员创建 key（会话 + CSRF；响应里的 secret 只出现一次）
curl -sS -X POST https://dsh.example/api/admin/api-keys \
  -H 'content-type: application/json' \
  -H "cookie: $SESSION_COOKIE" \
  -H "x-csrf-token: $CSRF_TOKEN" \
  -d '{"name":"发布流水线","scopes":["project:read","readiness:read"]}'

# 2) 使用 key（TOKEN 形如 ha.<prefix>.<secret>）
curl -sS https://dsh.example/api/open/v1/whoami -H "authorization: Bearer $TOKEN"
curl -sS https://dsh.example/api/open/v1/projects -H "authorization: Bearer $TOKEN"
curl -sS https://dsh.example/api/open/v1/projects/14/readiness -H "authorization: Bearer $TOKEN"

# 3) 审计（项目成员内）
curl -sS 'https://dsh.example/api/open/v1/audit?scope=project&projectId=14&limit=20' \
  -H "authorization: Bearer $TOKEN"

# 4) 集成非敏感写入（owner + integration:write）
curl -sS -X PUT https://dsh.example/api/open/v1/projects/14/integrations/gitlab \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"enabled":true,"config":{"groupPath":"enterprise/hundred-artisans"}}'
```

## 6. 生命周期（管理台 / 管理 API）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/api-keys` | 列表（只含前缀与元数据） |
| POST | `/api/admin/api-keys` | 创建；响应 `{ key, secret }`，secret 仅此一次 |
| POST | `/api/admin/api-keys/:keyId/revoke` | 撤销（幂等）；不存在返回 404 |

审计事件：`api_key.create`、`api_key.revoke`，只记 `keyId`/`prefix`/scope/过期时间，
不记令牌或摘要。管理 API 走全局管理员守卫与双提交 CSRF。

轮换 = 新建一把同 scope 的 key → 切换调用方 → 撤销旧 key。没有原地重置 secret 的接口。

## 7. 边界与延后

- **无 CORS**：面向服务端调用，不配置浏览器跨域；不要在前端页面里放 key。
- **写接口只有集成配置**（PUT 天然幂等）；通用 `Idempotency-Key` 存储尚未实现。
- **用量只读端点未提供**：用量账本 v1 已落地（迁移 016，`usage_http_minute` / `tenant_sessions`，
  网关口径，见 [usage.md](usage.md)）；开放 `/usage` 端点与管理台属下一增量，数据已具备。
- **无密钥接口**：Open API 不暴露任何凭据读写；个人凭据仍只在管理台「我的密钥」。
- **org_id 未生效**：多组织隔离（`orgs` + 行级 `org_id`）落地前，key 不按组织收窄。
- **单网关限流**：计数在进程内存，多副本部署时每副本独立计数（与 known-limits 的单副本前提一致）。

## 8. 测试与验证

- `apps/gateway/test/api-key-store.spec.ts`：令牌格式、摘要存储、撤销/过期/停用、last_used 节流。
- `apps/gateway/test/admin-api-keys.spec.ts`：管理员生命周期、非管理员 403、CSRF、输入校验、审计不含 secret。
- `apps/gateway/test/open-api.spec.ts`：匿名契约、cookie 无效、scope 矩阵、项目隔离、集成写权限、
  审计范围收窄、撤销/过期/停用、每 key 限流。
- 管理台：`apps/admin-ui/test/api-keys-page.spec.ts`（列表、一次性展示、名称校验、撤销）。
