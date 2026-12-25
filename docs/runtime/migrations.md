# 迁移安全（checksum、迁移前备份与升级回滚）

网关的 SQLite schema 由 `apps/gateway/src/migrations/*.sql` 前进式迁移。本页说明 2026-12 起
的迁移安全机制：**已发布迁移不可修改、应用新迁移前自动快照、启动失败由部署脚本自动回滚镜像与数据**。

相关文档：[deployment.md](deployment.md)（升级与备份总览）、[backup-restore.md](backup-restore.md)
（日常备份/恢复脚本）、[known-limits.md](known-limits.md)（边界）。

## 1. 运行机制

网关、`bootstrap-admin`、`audit`、`mfa` 等 CLI 启动时都会调用同一个 `migrate()`：

1. 读取 `schema_migrations`（`version` 主键 + `applied_at` + `checksum`）。
2. **校验**已应用迁移：文件必须存在；文件 sha256 必须与记录的 `checksum` 一致（老库首次升级时
   自动加列并回填）。删除、改名、编辑任何已发布迁移都会 **fail closed**（启动失败），避免不同实例
   对 schema 的认知分叉。
3. **乱序检查**：新增迁移只能排在当前最大版本之后；补写历史版本同样 fail closed。
4. 有已应用迁移、且存在待应用迁移时，先做**迁移前自动快照**（见 §3），快照不可信则中止。
5. 每个迁移文件在独立 `BEGIN IMMEDIATE` 事务里执行并记录；拿写锁后二次确认未应用，网关与 CLI
   并发迁移时只有一个会真正执行。任一迁移失败：该文件整体回滚、不记账、进程非 0 退出。
6. 全部应用后：补列/回填 checksum、核对所有文件都已记账、`PRAGMA quick_check` 必须为 `ok`。

启动日志会打印本次应用的迁移与快照路径（stderr）：

```text
gateway: applied migrations 009-example.sql; pre-migration backup /data/migration-backups/pre-migrate-20261209-170000-from-008-to-009.db
```

## 2. 迁移纪律：只做 expand / contract

一个发布版本内的迁移**只能 expand**：

| 允许（expand） | 禁止，留到后续版本（contract） |
|---|---|
| `CREATE TABLE` / `CREATE INDEX` | `DROP TABLE` / `DROP COLUMN` |
| `ALTER TABLE ... ADD COLUMN`（可空或带默认值） | 收紧 `NOT NULL` / 改主键 / 改约束 |
| 新建表用于双写、影子字段 | 重命名列、改列语义 |
| 分批回填新列（代码里做，别在启动迁移里扫全表） | 在迁移里长时间锁库的大批量 `UPDATE` |

原因：升级失败时旧镜像要能直接在新库上继续跑（回滚镜像不换数据也能起）；破坏性变更必须等到
旧版本不再可能运行、回滚窗口过去之后，再单独发一个 contract 版本。

### SQLite 重建表的例外（013 → 014）

SQLite 改不了 CHECK 约束，`014-identity-providers-ldap.sql` 要把 `identity_providers` 从
OIDC-only 改成 OIDC/LDAP 判别联合，只能在**同一事务内重建**。为了不丢数据、不触发外键
级联，顺序是固定的：

1. 建最终 schema 的 `identity_providers_new`，从旧表拷贝 OIDC 列（显式列名，不用 `*`）；
2. 把引用它的子表（`user_identities`、`sso_login_states`）暂存到主 schema 的 `_014_*` 表；
3. **先删子表，再删父表**：SQLite 在 `foreign_keys=ON` 时直接 `DROP` 父表会经
   `ON DELETE CASCADE` 静默删除子表行（`foreign_key_check` 事后为空，数据却已丢）；
4. 父表改名，按 013 的原 DDL 重建子表与索引，回灌暂存数据，最后删暂存表；
5. 重建显式索引（`identity_providers_enabled_idx` 等）要在旧表删掉之后。

约束：迁移文件里不得写 `BEGIN/COMMIT`（迁移器已在事务里）；不要 `PRAGMA foreign_keys=OFF`
或 `defer_foreign_keys`（事务内关不掉/救不了）；不要重命名旧父表（会改写子表的 REFERENCES，
同样触发 CASCADE）。**未来任何重建被引用表的迁移，都必须先暂存其全部子表。**

当前迁移头为 **016**：013 OIDC 身份源 → 014 LDAP 表重建 → 015 `mfa_challenges.method/provider_id`
（本地与 LDAP 的两步验证挑战隔离）→ 016 用量账本（`usage_http_minute` / `tenant_sessions`）。

其他硬规则：

- **已发布迁移文件不可修改**（含改注释、改空白）。要修错就追加新迁移。
- 文件名 `NNN-描述.sql`，`NNN` 递增；新文件必须排在当前队尾之后。
- 每个版本尽量小、可单独回滚；一次发布包含多个迁移时，它们共享同一份迁移前快照。
- 迁移在网关启动时同步执行：不要写会扫描大表几分钟的语句；需要回填时分批、幂等、可续跑。

## 3. 迁移前自动备份

实现：better-sqlite3 的 `VACUUM INTO`（SQLite 在线备份，WAL 下也能拿到一致副本），随后
`PRAGMA integrity_check` 校验；备份失败或校验不过就**不迁移**。

- 默认目录：`<DB_PATH 所在目录>/migration-backups`，即 `/data/migration-backups`（`hundred-artisans-data`
  命名卷内）。文件：`pre-migrate-<YYYYMMDD-HHMMSS>-from-<旧头>-to-<新头>.db`。
- 同一 `from→to` 只保留一份快照：升级失败反复重启时复用最初那份，不会刷掉回滚点。
- 保留份数默认 10；只清理 `pre-migrate-*.db`，不动其它文件。
- 全新库（没有任何已应用迁移）不做备份——没有可丢的数据。
- 环境变量（compose 已接线，留空用默认）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `HA_MIGRATION_BACKUP_DIR` | `/data/migration-backups` | 快照目录（容器内路径） |
| `HA_MIGRATION_BACKUP_KEEP` | `10` | 保留份数（≥1） |
| `HA_MIGRATION_BACKUP` | 空（开启） | `off` 关闭自动快照，仅建议一次性/测试环境 |

> 快照是**升级回滚点**，不是日常备份：日常备份用 `backup.sh`（含 home 卷与审计归档）。
> 快照在数据卷内，恢复日常备份时不会带到旧卷，属预期。

## 4. 升级与自动回滚（deploy-gateway.sh）

`scripts/dev/deploy-gateway.sh` 在原有「上传 → compose up → 健康断言」之外增加了升级保护：

1. **升级前**：把当前运行中的网关/管理端镜像按 ID 打成 `prev-<时间戳>` 标签（保留最近 5 个），
   记录当前 `max(schema_migrations.version)`，写入 `upgrade-history.log`。
2. **启动**：新网关按 §3 自动快照后应用迁移。
3. **失败**（`compose up --wait` 失败、`/healthz` 不就绪、admin-ui 非 200）：
   - 停网关；
   - 若 schema 头发生变化（说明本次启动确实应用过迁移），从数据卷的
     `migration-backups/pre-migrate-*-from-<升级前头>-to-*.db` 恢复数据（恢复前把现场库另存为
     `hundred-artisans.db.failed-upgrade-<时间戳>.bak`，并清 `-wal/-shm`）；
   - 把 `prev-*` 重新打回 `hundred-artisans-gateway:local` / `hundred-artisans-admin-ui:local`；
   - 重新 `up -d --wait` 并等待健康，输出 `ROLLBACK_OK`；脚本最终以非 0 退出（升级失败，但系统已回到旧版本）。
   - schema 头未变化（启动根本没跑到迁移）时只回滚镜像，不动数据。
4. 成功时写 `UPGRADE_OK` 到 `upgrade-history.log`。

### 回滚演练

```bash
scripts/dev/upgrade-rollback-drill.sh
```

脚本现场构建一个「009 成功、010 语法错误」的坏镜像，通过 `HA_GATEWAY_IMAGE` 让部署脚本
真实执行一次失败升级，并断言：镜像 ID 回到演练前、schema 头回到演练前、drill 表不存在、
`/healthz`、`/readyz` 200、`upgrade-history.log` 有回滚记录。演练约 2–4 分钟，会让 dev 网关经历
一次短暂重启；结束后跑 `e2e-user-scenarios.sh` 复核业务。

### 手工回滚（脚本不可用时）

```bash
DIR=/home/deploy/hundred-artisans-plan02
VOL=hundred-artisans-plan02_hundred-artisans-data
MOUNT=$(docker volume inspect -f '{{.Mountpoint}}' "$VOL")

cd "$DIR"
docker compose -f docker-compose.yml -f docker-compose.dev.yml stop gateway
# 1) 数据：选升级前快照
ls -1t "$MOUNT"/migration-backups/pre-migrate-*.db | head
cp "$MOUNT/hundred-artisans.db" "$MOUNT/hundred-artisans.db.manual-rollback-$(date +%Y%m%d-%H%M%S).bak"
cp "$MOUNT"/migration-backups/pre-migrate-<按上面列表选>-from-<旧头>-to-*.db "$MOUNT/hundred-artisans.db"
rm -f "$MOUNT/hundred-artisans.db-wal" "$MOUNT/hundred-artisans.db-shm"
chown 1000:1000 "$MOUNT/hundred-artisans.db"
# 2) 镜像：prev 标签（deploy 脚本保留最近 5 个）
docker images hundred-artisans-gateway --format '{{.Tag}}' | grep '^prev-' | sort | tail
docker tag hundred-artisans-gateway:prev-<时间戳> hundred-artisans-gateway:local
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --wait
curl -fsS http://127.0.0.1:18100/readyz
```

## 5. 失败排查

| 现象（启动日志） | 含义 | 处理 |
|---|---|---|
| `migration checksum mismatch for <file>` | 已发布迁移被编辑 | 还原文件；绝不能“重新应用”改过的迁移 |
| `migration file missing for applied version <v>` | 删了/改名了已应用迁移 | 从版本库恢复该文件，或恢复迁移前快照并回退镜像 |
| `migration <file> is out of order` | 新迁移插到了队尾之前 | 改文件名排到当前头之后 |
| `pre-migration backup failed integrity verification` | 磁盘满/路径不可写/快照损坏 | 检查 `/data` 空间与目录权限；修复后重启 |
| `database quick_check failed after migration` | 迁移后库损坏（极少见） | 用 `pre-migrate-*.db` 快照恢复并回退镜像 |
| 迁移中途失败（SQL 错误） | 该文件已整体回滚，之前的迁移仍有效 | 修 SQL 追加新迁移；部署脚本会自动回滚镜像与数据 |

## 6. 边界

- 单机 SQLite：没有蓝绿/在线 DDL；破坏性 schema 变更必须两阶段发布。
- 自动回滚只覆盖**控制面镜像 + SQLite**；租户 home 卷不参与（迁移不触碰）。
- 迁移前快照在数据卷内，按份数清理；它不是审计/合规备份，不替代 `backup.sh`。
- 回滚数据的前提是 `migration-backups/` 里存在 `from-<升级前头>` 的快照；手工删除过快照时，
  部署脚本会打印 `ROLLBACK_DATA_UNAVAILABLE` 并保持网关停止，需人工处理。
- checksum 只证明“文件没变”，不证明迁移内容正确；代码评审与 expand/contract 纪律仍不可省。
