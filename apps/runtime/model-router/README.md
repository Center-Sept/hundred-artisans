# model-router

租户运行时内置的模型自动路由层：OpenAI Chat Completions 兼容，零依赖，只监听容器内
`127.0.0.1`。入口脚本会把 dsh 模型 patch 的 `baseURL` 改到本服务，并把原地址通过
`MODEL_ROUTER_UPSTREAM` 传进来；请求里 `model: auto` 时按 `policy.mjs` 的规则换成具体模型，
显式指定模型则原样透传。

| 文件 | 作用 |
|---|---|
| `policy.mjs` | 纯函数策略：`chooseModel()` / `estimateInputTokens()` |
| `policy.spec.mjs` | 策略单测（`npx vitest run apps/runtime/model-router/policy.spec.mjs`） |
| `server.mjs` | HTTP 服务：解析请求、改写 model、转发上游、流式回传；`GET /v1/models` 会补一个 `auto` |

环境变量：

- `MODEL_ROUTER_UPSTREAM`（必填）真实网关 baseURL（含 `/v1`）。
- `MODEL_ROUTER_PORT` 默认 `3090`；`MODEL_ROUTER_HOST` 默认 `127.0.0.1`。
- `MODEL_ROUTER_LONG_TOKENS` / `MODEL_ROUTER_CODE_TOKENS` 策略阈值。
- `HA_MODEL_ROUTER=0` 由入口脚本处理：不启动路由层、不改写 baseURL。

路由规则与排障方式见 `docs/runtime/deployment.md` §5.1。
