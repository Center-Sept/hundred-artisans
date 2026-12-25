# 可观测性：指标、就绪检查与结构化日志

> 2026-12-09 起网关提供 `/metrics`、`/readyz` 与结构化 JSON 日志，对应企业化改造方案
> P0「可观测性（Metrics/Logs）」的第一批；OpenTelemetry traces 仍为 P2。

## 端点

| 路径 | 鉴权 | 用途 |
|---|---|---|
| `/healthz` | 公开 | 进程存活（固定 `{"status":"ok"}`，不查依赖） |
| `/readyz` | 公开 | 依赖就绪：DB 可写、secrets 主密钥、docker-proxy 连通；任一必需检查失败返回 503 |
| `/metrics` | 管理员会话或 `HA_METRICS_TOKEN` Bearer | Prometheus 文本格式（0.0.4） |

- `/metrics` 未配置令牌时要求管理员（`roles.kind = admin`）会话；配置 `HA_METRICS_TOKEN`
  后只接受 `Authorization: Bearer <token>`，便于内网 Prometheus 抓取。生产必须配置令牌，
  或只在受控内网暴露端口。
- `/readyz` 的 `checks.secrets` 在未配置 `HA_SECRETS_KEY` 时是 `disabled`：凭据接口会
  fail closed（503），但登录/项目/租户等核心请求仍可用，因此不让整体就绪失败。
  `checks.docker` 在未启用租户入口时同样是 `disabled`。
- 两个端点都返回 `cache-control: no-store`；`/metrics` 不经过会话 Cookie 时可无状态抓取。

## 指标

| 指标 | 类型 | 标签 | 含义 |
|---|---|---|---|
| `ha_up` | gauge | — | 进程存活（构建时置 1；进程死亡后抓取失败即告警） |
| `ha_http_requests_total` | counter | `method` `route` `status` | 按路由模板与状态码计数；未匹配路由记 `route="unmatched"` |
| `ha_http_request_duration_seconds` | histogram | `method` `route` | 请求耗时；固定桶 5ms…10s |
| `ha_login_attempts_total` | counter | `result=success\|invalid\|disabled\|rate_limited` | 登录结果 |
| `ha_users` | gauge | `status` | 用户数 |
| `ha_login_sessions_active` | gauge | — | 未过期会话数 |
| `ha_db_size_bytes` | gauge | — | SQLite 主文件大小（`page_count × page_size`，不含 WAL） |
| `ha_tenants_configured` | gauge | — | 是否启用租户入口 |
| `ha_readyz_check` | gauge | `check=db\|secrets\|docker` | 最近一次就绪检查（1 通过/disabled，0 失败） |
| `ha_supply_checks_total` | counter | `project` | 显式供给检查次数 |
| `ha_supply_members` | gauge | `project` `state` | 最近一次供给检查的成员状态分布 |

`route` 使用 Fastify 路由模板（如 `/api/projects/:id`），不会把具体 ID 带进标签，避免基数爆炸。
指标注册表是网关内的轻量实现（counter / gauge / histogram，约 200 行），未引入 prom-client；
输出是标准 Prometheus text exposition format 0.0.4。

Prometheus 抓取示例：

```yaml
scrape_configs:
  - job_name: hundred-artisans
    metrics_path: /metrics
    authorization:
      credentials_file: /etc/prometheus/hundred-artisans-metrics-token
    static_configs:
      - targets: ['198.51.100.10:18100']
```

告警规则示例：

```yaml
groups:
  - name: hundred-artisans
    rules:
      - alert: HundredArtisansGatewayDown
        expr: up{job="hundred-artisans"} == 0
        for: 2m
      - alert: HundredArtisansNotReady
        expr: ha_readyz_check{check=~"db|docker"} == 0
        for: 5m
      - alert: HundredArtisansLoginFailures
        expr: increase(ha_login_attempts_total{result=~"invalid|rate_limited"}[10m]) > 20
        for: 10m
      - alert: HundredArtisansHttp5xx
        expr: |
          sum(rate(ha_http_requests_total{status=~"5.."}[5m]))
            / sum(rate(ha_http_requests_total[5m])) > 0.05
        for: 10m
```

## 结构化日志

`HA_LOG_LEVEL`（默认 `info`；可选 `fatal|error|warn|info|debug|trace|silent`）启用 JSON 日志。
每个请求结束写一行：

```json
{"level":30,"time":1765256000000,"pid":1,"hostname":"...","requestId":"req-42","method":"GET","route":"/api/projects/:id","status":200,"durationMs":12,"userId":3,"msg":"http_request"}
```

- 只记录路由模板、状态、耗时与用户 id；**不记录** URL 查询串、请求头、Cookie、请求/响应正文。
- `/healthz`、`/readyz`、`/metrics` 的请求不写日志，避免探针刷屏（仍计入指标）。
- 启动/关闭等进程事件沿用 pino 的默认字段（`msg: "shutting down"` 等）。
- 日志走容器 stdout：`docker logs -f hundred-artisans-plan02-gateway`，或由宿主机日志采集统一收集。

## 配置

| 变量 | 默认 | 说明 |
|---|---|---|
| `HA_LOG_LEVEL` | `info` | 结构化日志级别；`silent` 关闭请求日志（健康探针本来就不记） |
| `HA_METRICS_TOKEN` | 空 | 设置后 `/metrics` 只认 Bearer；为空时要求管理员会话。单行，含换行会拒绝启动 |

两项都已接入 `docker-compose.yml` 的 gateway `environment`（值来自 `.env`）
与 `.env.example` 模板。

## 告警送达（watchdog）

Prometheus 规则适用于已部署 Prometheus 的环境；dev 与没有 Prometheus 的小规模部署用
宿主机看门狗 `scripts/dev/monitor-dev.sh`（约 30s 一轮，只读 + 自动拉起 plan-02 控制面容器，
不碰 plan-01）。条件、告警与恢复记录写在 `/home/deploy/hundred-artisans-plan02/monitor/alerts.ndjson`。

| 条件 key | 级别 | 触发 |
|---|---|---|
| `docker-daemon` / `missing:*` / `down:*` | critical | docker 不可达、控制面容器缺失或起不来 |
| `plan02-gateway-healthz` / `plan02-public-18084` | critical | 网关 `/healthz` 或对外入口不可用 |
| `backup-stale` | critical | `last-success.json` 不存在或超过 `MONITOR_BACKUP_MAX_AGE_H`（默认 5h，与 backup.sh 的 4h 节奏 + 1h 宽限一致） |
| `audit-tenant-error` | warn/critical | 60 分钟内 `tenant.error`≥1 先 warn；≥3 次或启动失败率 ≥50% 升 critical |
| `tenant-dsh:*` / `tenant-router:*` | warn | 运行中的租户 dsh:3080 / model-router 不可达（stats 周期，约 2.5 分钟） |
| `host-disk-*` / `host-mem` / `host-load` | warn/critical | 磁盘 >85%、可用内存 <2GB、load 过高 |
| `restarted:*` / `healed:*` | info | 控制面容器/plan-01 被重启、看门狗自动拉起容器 |

**送达**：在本机执行 install 时传入 `MONITOR_ALERT_WEBHOOK` 和/或 `MONITOR_ALERT_CMD`，
脚本会写远端 `monitor.env`（600，root）并在启动看门狗前 source；不传则保留远端已有配置。

```bash
# 群机器人/自建网关：POST JSON，body = {source,ts,alerts[],text}
MONITOR_ALERT_WEBHOOK='http://192.0.2.10:9000/hundred-artisans' scripts/dev/monitor-dev.sh install
# 邮件兜底：命令从 stdin 收同一份 JSON（示例，按实际 MTA 调整）
MONITOR_ALERT_CMD='mail -s "hundred-artisans 告警" ops@example.com' scripts/dev/monitor-dev.sh install
# 验证通道（发一条 test-alert，不要求 docker）
scripts/dev/monitor-dev.sh test-alert
```

- 新告警、恢复（`info`）与重复告警（`MONITOR_REPEAT` 默认 900s）都会送达；没有新事件不发。
- 投递失败不中断监控循环：错误写入 `watchdog.log`，并在 `status.json` 的 `delivery.error`
  与 `monitor-dev.sh status` 的 `delivery_error=` 中出现。
- `monitor-dev.sh status` 增加 `backup_age=…h`；`check` 只打印游标之后的新告警。
- **未覆盖**：供给 stale 比例——readiness 的供给结果目前是网关内存缓存、未持久化，
  看门狗无法稳定读取；先把 `tenant-dsh` 不可达作为代替信号，P1 再把供给快照落库后接入。

## 验证

```bash
curl -fsS http://127.0.0.1:8080/readyz | jq .            # status=ok；docker/secrets 可为 disabled
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/metrics   # 未带令牌且未登录 => 401
curl -fsS -H "Authorization: Bearer $HA_METRICS_TOKEN" \
  http://127.0.0.1:8080/metrics | grep ha_http_requests_total | head
docker logs -f hundred-artisans-gateway | grep http_request      # 请求日志（JSON 行）
```

## 已知边界

- 用量账本（迁移 016，`usage_http_minute` / `tenant_sessions`）是**分钟聚合**的旁路口径，
  不是请求日志的替代：只保留网关可观测维度（路由分类/状态类/耗时/用户/Key），无 IP、UA、
  查询串与 requestId。口径与报表 API 见 [usage.md](usage.md)。
- 没有 OpenTelemetry traces（P2）；跨服务排查仍靠 `requestId` + 日志。
- 租户容器状态/数量尚未进入指标：网关按名字精确 inspect，不依赖 `GET /containers/json`
  （代理白名单注释明确要求）；后续如需容器状态指标，应由运行时驱动维护只读快照。
- SQLite 大小不含 WAL 文件；WAL 会在 checkpoint 后回落。
- `/readyz` 的 DB 探测会短暂申请写锁（`BEGIN IMMEDIATE` 后立即 `ROLLBACK`），
  探测期间把 `busy_timeout` 压到 500ms；高频探测不会阻塞正常写入。
- 指标是按进程内存的累计值，进程重启后 counter 归零；长期趋势由 Prometheus 自身保存。
