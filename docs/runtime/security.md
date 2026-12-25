# 安全基线响应头与导出水印（P0）

数据安全加固分两块：**浏览器侧安全基线**（响应头）和**审计导出可追溯**（CSV 水印）。
两者都与 [authorization.md](authorization.md) 的字段脱敏共用 `@hundred-artisans/shared/masking`，
保证「页面看到的、接口返回的、导出落盘的」是同一套打码规则。

## 1. 安全响应头

### 网关 API（`/api/**`）

在 `apps/gateway/src/http/app.ts` 的 `onSend` 钩子里统一追加，覆盖包括错误响应
（401/403/429）在内的所有 API 响应：

| 响应头 | 值 | 作用 |
|---|---|---|
| `X-Content-Type-Options` | `nosniff` | 禁止浏览器嗅探 MIME，防把 JSON 当脚本执行 |
| `Referrer-Policy` | `no-referrer` | 不外带来源页 URL（含 query 里的筛选条件） |
| `X-Frame-Options` | `DENY` | 禁止被任意页面 iframe 嵌入 |
| `Content-Security-Policy` | `default-src 'none'; frame-ancestors 'none'` | API 不加载任何资源，也不允许被嵌入 |
| `Strict-Transport-Security` | `max-age=31536000` | **仅当请求协议为 https** 时下发 |

- HSTS 判定用 `request.protocol`；网关在 nginx 后面时需要设置 `TRUST_PROXY`
  （见 [known-limits.md](known-limits.md)），否则取到的是 http，HSTS 不会下发。
- `/healthz`、`/readyz`、`/metrics` 与租户数据面 `/t/**` 不加这组头：探活/抓取
  接口给监控用，租户入口是 dsh 自己的页面（安全头由镜像入口负责）。

### 管理台（admin-ui / nginx）

`apps/admin-ui/nginx.conf` 在 **server 级**（`always`，错误页也带）配置：

| 响应头 | 值 |
|---|---|
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `no-referrer` |
| `X-Frame-Options` | `DENY` |
| `Strict-Transport-Security` | `max-age=31536000` |
| `Content-Security-Policy` | `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'` |

- CSP 必须保留 `style-src 'unsafe-inline'`（Element Plus 运行时写内联样式），
  `img-src`/`font-src` 允许 `data:`（图标字体与内联 SVG）；不引入任何外部 CDN。
- `script-src 'self'`：Vite 生产构建产物不依赖 `eval`/内联脚本；若后续引入需要
  `eval` 的依赖，必须改 CSP 而不是放开 `'unsafe-eval'`。
- 外层 nginx 终止 TLS 时，这些响应头会原样透传，因此生产域名访问自动带 HSTS；
  直接在容器 80 端口访问时，浏览器按 HTTP 处理（HSTS 头被忽略，属预期）。

### 验证

```bash
# admin-ui（经 36.241 nginx 或容器端口）
curl -sI http://<host>:<port>/ | grep -iE 'content-security|x-frame|referrer|x-content|strict-transport'

# 网关 API（登录失败也应有全套头）
curl -sI http://<host>:8080/api/auth/me | grep -iE 'content-security|x-frame|referrer|x-content'
```

对应单测：`apps/gateway/test/security-headers.spec.ts`（API 头、`trustProxy` 下
HTTPS 才下发 HSTS、非 API 路由不加头）。

## 2. CSV 导出水印

审计页「导出 CSV」在文件**末尾追加一行水印**，让每个导出文件可追溯到人、时间、
用途与当时的筛选条件：

| 列 | 内容 |
|---|---|
| 时间 | 导出时刻（本地时区，与数据行格式一致） |
| 事件 | `导出水印` |
| 事件代码 | `export.watermark` |
| 操作者 | 当前登录用户的显示名 |
| 对象 | `审计核查`（用途） |
| 详情 | JSON：`{exportedBy, exportedAt, purpose, filters}`，经 `maskDeep` 脱敏 |

- 实现：`apps/admin-ui/src/pages/audit-csv.ts` 的 `buildAuditCsv(events, actorLabel, watermark)`；
  页面在开始导出时把**当时的筛选快照**传给构建器，导出过程中再改筛选也不影响文件。
- 水印行与数据行走同一个 RFC 4180 转义和公式注入中和（`= + - @` 前缀加 `'`）。
- 详情列本来就逐行 `maskDeep`，历史未脱敏数据导出后也不会出现邮箱/手机号/工号原文。
- 审计日志（服务端）与 CSV 水印是两条线：水印随文件走、用于离线核查；导出动作本身
  没有额外的服务端审计事件（P1 如需「谁导出过」在线可查，再补 `audit.export`）。

### 验证

```bash
# 单测
cd apps/admin-ui && pnpm vitest run test/audit-csv.spec.ts test/audit-page.spec.ts
```

导出文件最后一行应包含 `"导出水印","export.watermark"` 与当前用户显示名。

## 3. 边界与后续

- 这组头只覆盖 **管理面**（网关 API + admin-ui）。租户数据面 `/t/**` 的安全头
  由 dsh 运行时镜像的入口负责，不在本期范围。
- CSP 目前按「同源 + 不用外部资源」设计；引入第三方字体/图表库时要先改 CSP 并
  在 dev 走查页面无控制台报错。
- 导出水印是**可追溯性**而不是**防篡改**：有权限的人删除最后一行即可规避。
  需要强证明时配合审计哈希链（[audit.md](audit.md)）与 P1 的导出审计事件。
