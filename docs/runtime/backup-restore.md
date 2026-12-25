# 备份与恢复

> 2026-12-09 起提供脚本化备份/恢复，对应企业化改造方案 P0「备份恢复」：SQLite 在线备份、
> 卷打包、systemd timer（每 4 小时）、保留策略与恢复演练。目标 RPO ≤4h、RTO ≤1h（单机）。

## 组件

| 脚本 | 运行位置 | 作用 |
|---|---|---|
| `scripts/dev/backup.sh` | dev 宿主机（34.192，root） | 备份；`--with-homes` / `--scheduled` / `--check` / `--drill` / `--list` / `--prune` |
| `scripts/dev/restore.sh` | dev 宿主机（root） | 一键恢复；必须显式 `--yes-really` |
| `scripts/dev/install-backup-timer.sh` | Mac（经跳板机） | 安装/查看/卸载 systemd timer |

三个脚本在 Mac 上直接执行时会自己经跳板机（`jump-run`）到 34.192 上跑，参数与环境变量会带过去；
也可以登录宿主机后设置 `TD_LOCAL=1` 直接运行。

## 备份

```bash
# 手动备份（只备份 SQLite，秒级，不停止网关）
scripts/dev/backup.sh

# 手动全量（DB + 所有 hundred-artisans-home-* 用户卷，体积大、耗时随卷而定）
scripts/dev/backup.sh --with-homes

# 查看快照 / 校验最近一次是否在时限内（watchdog 可用）
scripts/dev/backup.sh --list
scripts/dev/backup.sh --check        # 最近成功超过 5h 则非 0 退出
```

快照目录（默认 `/var/backups/hundred-artisans-plan02`，0700 root）：

```
20261209-031742/
├── hundred-artisans.db          # better-sqlite3 在线备份（源库持续服务）
├── meta.json            # createdAt / 镜像 ID / 大小 / sha256 / users / schema 版本 / homes 清单 / auditArchive
├── audit-archive.tgz    # 审计归档（/data/audit-archive 非空时；meta 记 bytes/sha256）
└── homes/
    ├── hundred-artisans-home-3.tgz
    └── ...
```

- **一致性**：SQLite 用官方备份 API（`db.backup`）在线复制，包含已提交的 WAL 内容；复制后在容器内
  立刻 `PRAGMA integrity_check`，通过才 `docker cp` 出来。不需要停网关。
- **home 卷**：直接在该卷的 `Mountpoint` 上 `tar --numeric-owner -czf`，不依赖额外镜像；恢复时按
  uid/gid 原样还原。home 默认不备份，`--with-homes` 或每日 03:42 的 timer 才做。
- **审计归档**：`/data/audit-archive` 里是已从热库删除的审计行，不可再生，非空时每个快照都打包
  （gzip 后通常很小）；`restore.sh` 检测到 `audit-archive.tgz` 会先清空再解包，与 DB 保持同一时刻状态。
- **不备份**：`context-export` 等派生数据（可由 `context export` 重建）、Docker 网络（可重建）。
- **并发**：`flock` 串行化，timer 与手动备份不会同时跑。
- **last-success.json**：只在完整成功后原子更新；`--check` 以它为准。

### 定时任务

```bash
scripts/dev/install-backup-timer.sh            # 安装并启用
scripts/dev/install-backup-timer.sh status     # timer 状态 + --check + 最近快照
scripts/dev/install-backup-timer.sh uninstall  # 卸载
```

| unit | 节奏 | 内容 |
|---|---|---|
| `hundred-artisans-backup.timer` | 每 4 小时（00/4:17，随机延迟 ≤120s） | DB 在线备份 |
| `hundred-artisans-backup-homes.timer` | 每天 03:42 | DB + home 卷 |

日志：`journalctl -u hundred-artisans-backup.service -n 50 --no-pager`。

### 保留策略

- 最近 **2 天**：全部保留（4 小时粒度）。
- 30 天内：每天保留**最早一份**（日备）。
- 12 周内：每周保留**最早一份**（周备）。
- `pre-restore-*` 安全快照保留 7 天。
- 其余自动删除，删除记录打印在备份输出里（`prune:` 行）。

### 告警（备份过期）

`backup.sh --check` 是告警入口：最近成功超过 `TD_BACKUP_MAX_AGE_HOURS`（默认 5，可按
`TD_BACKUP_MAX_AGE_HOURS` 覆盖）即非 0 退出。systemd timer 连续失败时 `systemctl status` 与
journal 可见；接入外部监控时在 watchdog 里执行该命令即可。P1 计划把
「最近成功时间」做成 `/metrics` gauge，便于直接配 Prometheus 告警。

## 恢复

```bash
# 恢复最新快照（只 DB；home 不动）
scripts/dev/restore.sh --snapshot latest --yes-really

# 指定快照；连 home 卷一起恢复（会先停租户容器）
scripts/dev/restore.sh --snapshot 20261209-031742 --yes-really --with-homes
```

执行顺序（任一步失败即停）：

1. 校验快照：`sha256` 与 `meta.json` 一致、`integrity_check = ok`；
2. 对当前库做 `pre-restore-<ts>` 安全快照（失败则中止，不改动线上）；
3. 停 `gateway` 服务（admin-ui / docker-proxy 不动）；`--with-homes` 时先停所有 `hundred-artisans-u*` 租户容器；
4. 快照 db 写回数据卷（同时删除 `-wal`/`-shm`，属主对齐卷属主）；`--with-homes` 时逐卷清空并按
   `--numeric-owner` 解包；
5. 启动网关并等 `/readyz` 200，打印恢复耗时（对照 RTO ≤1h）。

失败时网关保持停止或运行在恢复前状态，`pre-restore-*` 快照可用于回到操作前。

## 演练

```bash
scripts/dev/backup.sh --drill
```

用最新快照做**隔离**演练，不碰线上：sha256 → `integrity_check` → users / schema 版本 → 把快照写进
临时卷、用网关镜像起一个随机端口的临时容器，等 `/readyz` 返回 200（db ok、docker/secrets 为
disabled 属正常），然后自动清理容器与卷。输出总耗时（秒级）。这同时验证了「备份可直接恢复成
可服务实例」；完整 RTO（从零恢复到登录可用 ≤1h）的整机级演练按季度安排。

> 对线上库执行 `restore.sh` 属于破坏性操作，需要显式 `--yes-really`，并建议在无人使用时进行；
> 脚本会在动线上之前再做一次 `pre-restore-*` 安全快照。

## dev 环境事实

- 宿主机：198.51.100.10；网关容器 `hundred-artisans-plan02-gateway`；compose 目录 `/home/deploy/hundred-artisans-plan02`。
- 数据卷名以 `hundred-artisans-data` 结尾（compose 前缀 `hundred-artisans-plan02_`）；home 卷名为 `hundred-artisans-home-<uid>`。
- 备份目录在宿主机本地盘；生产建议把 `TD_BACKUP_DIR` 指到独立备份盘/NAS，并定期校验异机副本。
- 单机部署下备份与数据同盘，磁盘损坏会同时丢失两者；这是单机方案已知边界，高可用（Litestream /
  PostgreSQL）在改造方案 P2。
