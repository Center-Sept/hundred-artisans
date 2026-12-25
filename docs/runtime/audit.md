# 审计日志 2.0：哈希链、请求上下文、前后快照与归档

> 2026-12-09 起审计日志具备防篡改能力（企业化改造方案 P0「审计防篡改」）：每行审计串在
> 一条哈希链上，可整体校验；记录请求级上下文（IP / User-Agent / request id）与配置变更的
> 变更前/后快照；热库可按保留期归档为可独立校验的 JSONL.gz，归档后剩余链仍可验证。

## 数据模型（006 迁移）

`006-audit-chain.sql` 纯增量修改，旧网关可继续在同一个库上运行：

- `audit_events` 新增列：`ip`、`user_agent`、`request_id`、`before_json`、`after_json`、
  `prev_hash`、`hash`、`key_id`。历史行为 NULL（pre-chain），不参与校验。
- `audit_chain_state`（单行，`id = 1`）保存链游标：`chain_start_id`（启用链时已有行的最大 id，
  之前的行为 pre-chain）、`last_id` / `last_hash`（链头）、`archived_until_id` /
  `archived_until_hash`（归档前缀游标）、`key_id`、`state_mac`（007 迁移：有密钥时对上述
  游标字段的 HMAC，防止只有库写权限的人改写/回滚游标）。

## 链的计算

每行哈希覆盖该行的全部审计字段，串上上一行的哈希：

```text
payload = "v1\n" + prevHash + "\n" + JSON.stringify([
  id, kind, actorId, target, detailJson, ip, userAgent, requestId,
  beforeJson, afterJson, createdAt
])
hash = HMAC-SHA256(key, payload)  或  SHA-256(payload)
```

- `key_id = hmac-sha256`：`HA_AUDIT_HMAC_KEY`（单行 ≥16 字符，做一次 sha256 归一）；
- `key_id = sha256`：无密钥的普通哈希链，能发现误改与单行篡改，但不防“拿全库重算”；
- 未设置 `HA_AUDIT_HMAC_KEY` 时先尝试从 `HA_SECRETS_KEY`（64 位 hex 主密钥）
  派生（`sha256("hundred-artisans-audit-chain-v1:" + key)`），两者都没有才退回 `sha256`。
  生产建议显式配置独立审计密钥。
- **有密钥时的算法钉定**：配置了 `HA_AUDIT_HMAC_KEY` 后，校验器不再让每行自报的
  `key_id` 选择算法——启用密钥前写入的 SHA-256 行只能作为“旧前缀”；一旦出现第一条
  HMAC 行，之后任何 `sha256` 行都判 `algorithm_downgrade`，整条链没有任何 HMAC 行则判
  `no_keyed_rows`。这样只有库写权限、没有密钥的人无法把行改标 `sha256` 后整链重算来
  冒充通过。
- **链游标认证（state MAC）**：有密钥时，写入路径在同一个事务里把
  `HMAC(key, state-v1 ‖ [chainStartId, lastId, lastHash, archivedUntilId, archivedUntilHash])`
  写进 `audit_chain_state.state_mac`。校验时先按行验证，再核对 state MAC——游标被改写
  （伪造归档前缀、把链头回滚到更早的行、清空 MAC）分别报 `state_mac_mismatch` /
  `state_mac_missing`。**写路径先验后写**：有密钥的追加在事务内先核对已存 MAC，不一致
  直接抛错——绝不给伪造游标“重新签名”；MAC 为空只允许在全新空库上隐式播种，已有链的
  库首次启用密钥需一次性执行
  `node /app/dist/cli/audit.js state-mac init --adopt-existing-chain --yes-really`
  （会记一条 `audit.state_mac.init`，`state-mac status` 只读查看）。无密钥的写入在 MAC
  已播种后会被拒绝（防止把锚点降级为空）。
- 写入与链头推进在同一个 `BEGIN IMMEDIATE` 事务里完成，网关与 CLI 并发写也严格串行；
  哈希链因此不存在并发分叉。
- 校验覆盖 `id > chain_start_id` 的全部行：逐行重算哈希、核对 `prev_hash` 链接，
  最后核对链头与 `audit_chain_state.last_id / last_hash` 一致。

## 记录内容

- **请求上下文**：Fastify `onRequest` 钩子把 `requestId`（回声为响应头 `x-request-id`，
  非法头部值会被替换为 UUID）、客户端 IP、User-Agent 放进 `AsyncLocalStorage`；
  约 50 处既有 `audit.record()` 调用点无需改签名即自动带上。
- **变更前/后快照**：用户、角色（含能力）、项目、项目成员、项目集成的写操作记录
  `before` / `after`（字段白名单，项目集成只记录 `{enabled}`，避免团队凭据进审计）。
- **脱敏与上限**：detail / before / after 复用既有脱敏（敏感键名删除、凭据形态值替换为
  `[redacted]`、深度与长度截断）；ip / userAgent / requestId 各自截断到 64 / 256 / 128 字符。
- 审计正文永远不包含密码哈希、令牌、Cookie、密文等值。

## 校验

三种入口，逻辑相同：

```bash
# 容器内 CLI（退出码 1 = 校验失败）
docker exec hundred-artisans-plan02-gateway node /app/dist/cli/audit.js verify --json

# 管理 API（ok:false 是“数据”，仍返回 200）
curl -b cookie.txt -s https://<网关>/api/admin/audit/verify
```

管理台「审计日志」页顶部有「校验链」按钮，成功显示检查行数与链头 id，失败弹出行号与原因
并附「已检查 N 条」。

失败原因（`error.reason`）：

| reason | 含义 |
|---|---|
| `unchained_row` | 链开始之后出现 `hash IS NULL` 的行（绕过 AuditLog 直写） |
| `archived_row_present` | 已归档区间的行重新出现在热库（回放/手工插回后未清游标） |
| `hash_mismatch` | 该行字段被改动（哈希重算不符） |
| `chain_link_mismatch` | `prev_hash` 与上一行不一致（中间行被删除/替换） |
| `head_mismatch` | 链头与 `audit_chain_state` 不一致（尾部被截断或整段替换） |
| `missing_key` | 行是 HMAC 链，但当前进程没有密钥 |
| `unknown_key_id` | 行标注了未知算法 |
| `algorithm_downgrade` | 配置了密钥，但 HMAC 行之后出现 `sha256` 行（行被改标算法重算） |
| `no_keyed_rows` | 配置了密钥，但整条链没有任何 HMAC 行（无法主张密钥完整性） |
| `state_mac_mismatch` | 链游标被改写（伪造归档前缀、链头回滚、改 chain_start），与 state MAC 不符 |
| `state_mac_missing` | 已进入密钥时代但 state MAC 被清空（或游标非初始状态却从未播种） |

## 归档与回放

热库保留 `HA_AUDIT_RETENTION_DAYS`（默认 180 天），更早的前缀归档：

```bash
# 演练（默认 dry-run，只报行数）
docker exec hundred-artisans-plan02-gateway node /app/dist/cli/audit.js archive --older-than-days 180
# 实际执行：校验整条链 → 写 audit-YYYYMM.jsonl.gz + .sha256 → 删除前缀 → 推进游标 → 记 audit.archive
docker exec hundred-artisans-plan02-gateway node /app/dist/cli/audit.js archive --older-than-days 180 --apply

# 把归档文件灌回一个检查用库（insert or ignore，显式 id；不重建链游标）
docker exec hundred-artisans-plan02-gateway node /app/dist/cli/audit.js replay --file /data/audit-archive/audit-202506.jsonl.gz
```

- 归档前会做一次全链校验：链已损坏则拒绝归档（不把损坏“洗进”归档文件）。
- 回放同样做算法钉定：带密钥回放时，HMAC 行之后出现 `sha256` 行报
  `algorithm_downgrade@<id>`；启用密钥前写入的纯 SHA-256 段仍可回放（结果中
  `hmacRows=0`，CLI 会提示“文件无 HMAC 行”），其真实性以主库 `audit.archive` 事件
  记录的文件 sha256 为准。
- 归档文件保留原始 JSON 字符串（哈希覆盖精确字节），gzip 旁有 `.sha256` 校验文件；
  文件模式 0600、目录 0700。
- 删除前缀后，剩余链以归档尾行哈希为 `prev_hash` 起点，校验照常通过；
  已归档区间由 `archived_until_id / archived_until_hash` 记录。
- `/data/audit-archive` 位于 `hundred-artisans-data` 命名卷；归档不可再生，`backup.sh` 会把
  非空归档目录一并打包为 `audit-archive.tgz`（`meta.json` 记 bytes/sha256），`restore.sh`
  随 DB 一起恢复。
- **密钥轮换**：当前单密钥模型**尚不支持轮换**——旧密钥写入的行（包括 `audit.archive`
  事件本身）用新密钥校验会 `hash_mismatch`，归档旧段也无法移除这条锚点。轮换需要多密钥
  世代方案（按行记录密钥指纹、验证时保留旧钥），列为后续工作；在此之前把审计密钥当作
  长期密钥管理。

## 外部锚定（每日）

库内 state MAC 只能发现「有库写权限、没有密钥」的游标改写；持有主密钥的宿主管理员仍可
整链重写，或把整库换成一个**更早的真实快照**。外部锚定把每日链头抄送到网关/数据库之外，
让这两类攻击在事后可被比对出来。

- 工具：`scripts/dev/audit-anchor.py`（从 Mac 用 `scripts/dev/audit-anchor.sh` 经跳板机执行）。
  只读打开 SQLite，读取 `audit_chain_state` 与 `audit_events` 统计，追加一行到
  `/var/backups/hundred-artisans-plan02/audit-anchors.ndjson`（0640 root，逐行 JSON + fsync）：

  ```json
  {"ts":"…","source":"hundred-artisans-audit-anchor","chainStartId":1331,"archivedUntilId":0,
   "headId":1585,"headHash":"cc69…","keyId":"sha256","stateMacSeeded":false,
   "events":1585,"lastEventAt":"…","delivery":"ok|disabled|failed: …"}
  ```

- **外送**：设置 `TD_ANCHOR_WEBHOOK`（外部日志/SIEM/告警网关的 JSON POST 入口）时同一条记录
  会 POST 出去；`delivery` 字段记录结果。没配 webhook 时只落本机文件——这挡不住宿主管理员，
  生产应把 webhook 指到外部。webhook 失败仍会写本地锚定，命令退出码 3。
- **校验**：`audit-anchor.sh --check` 读最后一条锚定与当前链头比较：
  - `no_anchor` / `stale`（超过 `TD_ANCHOR_MAX_AGE_HOURS`，默认 26h）→ 退出 1；
  - `rewound`（当前 headId < 锚定 headId，库被换成更早快照）或 `forked`（同 id 不同 hash）→ 退出 4；
  - 正常（锚定之后只追加了新事件）→ `ANCHOR_CHECK_OK`，退出 0。
  **恢复演练注意**：从旧快照恢复后 `--check` 会报 `rewound`，这是预期信号——锚定历史正好
  证明库被回退过；确认恢复结果后重新锚定一次即可。
- **定时**：`scripts/dev/install-audit-anchor-timer.sh install` 安装每日 03:52 的
  `hundred-artisans-audit-anchor.timer`（备份 03:42 之后）；`status` / `uninstall` 同理。
  该脚本与 timer 已在仓库就绪，**是否在生产/共享 dev 启用按运维授权决定**；安装时传
  `TD_ANCHOR_WEBHOOK=…` 会写 `/etc/hundred-artisans-audit-anchor.env`（600）。
- 2026-12-09 dev 已手工锚定一次并 `--check` 通过（head 与锚定一致）；同日经主人授权
  安装了每日 03:52 的 timer（未配 webhook，仅本机锚定文件），下次运行 2026-12-10 03:53。

## 配置

| 变量 | 默认 | 说明 |
|---|---|---|
| `HA_AUDIT_HMAC_KEY` | 空 | 审计链 HMAC 密钥（单行 ≥16 字符）；空则从 `HA_SECRETS_KEY` 派生，再无则 sha256 |
| `HA_AUDIT_RETENTION_DAYS` | 180 | `audit archive` 默认截止天数（严格大于此天数的前缀才归档） |
| `HA_AUDIT_ARCHIVE_DIR` | `/data/audit-archive` | CLI 归档目录（容器内） |

## 局限与边界

- 哈希链防的是“改了一行看不出来”。配置密钥后，行级 HMAC + 算法钉定 + state MAC 还能
  防住“只有库写权限、没有密钥”的整链重算与游标回滚；但能完整接触数据库**并且持密钥**
  的人仍可整链重写。真正的防篡改需要把链头哈希定期抄送外部——已提供每日外部锚定
  （见上节），未配 webhook 时锚定只在本机、防护有限。
- 把整个库删成全新状态（无任何行、游标归零）与“从未使用过”在库内无法区分；把整库换成
  一个**更早的真实快照**（行 + 游标 + MAC 都是真的）也无法在库内发现——state MAC 只发现
  单次游标改写/回滚，不提供新鲜度（防重放）。这两类由外部锚定的 `--check`（stale/rewound）
  在事后发现，前提是锚定记录没有随库一起被清掉。
- 006 迁移之前的历史审计行（`id <= chain_start_id`）无哈希，只能作为普通日志信任。
- SQLite 单文件是热库的唯一副本来源，链校验发现异常时应立即保全现场（复制数据卷）
  再排查，不要先跑 `archive --apply`。
- 回滚：重新部署旧镜像即可；006 是纯增量迁移，旧网关忽略新列与新表。

## 验证

- 单元/集成测试：`apps/gateway/test/audit-chain.spec.ts`（链写入、篡改、删行、截尾、
  pre-chain 跳过、缺密钥、算法降级（全链/尾部改标 sha256）、旧 SHA 前缀兼容、
  state MAC（回滚/清空/伪造归档游标/写路径先验后写/init 播种）、
  异步上下文、归档/回放、拒绝损坏链）、
  `test/admin-audit.spec.ts`（verify API 权限与篡改检测）。
- dev 走查：登录管理台 → 审计日志 → 修改一个用户 → 行展开可见 IP / 请求 ID / 变更前后 →
  点「校验链」通过；容器内 `node dist/cli/audit.js verify` 与 UI 结果一致。
