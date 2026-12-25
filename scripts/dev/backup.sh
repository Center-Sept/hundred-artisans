#!/usr/bin/env bash
# backup.sh —— hundred-artisans plan-02 备份（SQLite 在线备份 + 用户 home 卷打包 + 保留策略 + 演练）
#
# 在 dev 宿主机（198.51.100.10）上以 root 运行；从 Mac 直接执行时脚本会经跳板机
# 把自己推到宿主机上跑（与 usage-report.sh 相同的分发方式）。
#
# 用法：
#   scripts/dev/backup.sh                     # 手动备份（DB；2 天内的快照都保留）
#   scripts/dev/backup.sh --with-homes        # 连同 hundred-artisans-home-* 卷一起打包（较慢）
#   scripts/dev/backup.sh --scheduled         # systemd timer 调用：静默模式、失败即非 0
#   scripts/dev/backup.sh --check             # 最近一次成功是否在允许时限内（watchdog/告警用）
#   scripts/dev/backup.sh --drill             # 恢复演练：校验最新快照完整性 + 表计数 + 耗时
#   scripts/dev/backup.sh --list              # 列出快照与元数据摘要
#   scripts/dev/backup.sh --prune             # 只执行保留策略清理
#
# 环境变量：
#   TD_BACKUP_DIR       备份根目录（默认 /var/backups/hundred-artisans-plan02，0700 root）
#   TD_GATEWAY_CONTAINER 网关容器名（默认 hundred-artisans-plan02-gateway）
#   TD_DB_PATH          容器内 SQLite 路径（默认 /data/hundred-artisans.db）
#   TD_RESTORE_IMAGE    用于校验/恢复的镜像（默认取网关容器的镜像）
#   TD_BACKUP_MAX_AGE_HOURS --check 的时限（默认 5：4 小时节奏 + 1 小时宽限）
#   TD_LOCAL=1           在宿主机上直接执行，不经跳板机
#
# 备份内容与口径：
# - SQLite 用 better-sqlite3 的在线备份 API（源库仍在服务），备份文件在容器 /tmp 生成、
#   当场 PRAGMA integrity_check 校验后 docker cp 出来；不需要停网关。
# - home 卷用 tar.gz 逐卷打包（在卷的 Mountpoint 上直接 tar，不依赖额外镜像）。
#   默认不打包 home（体积大）；--with-homes 或每日 03:42 的 timer 才做。
# - context-export 等派生数据不进备份：它们可由 context export 重新生成。
# - 审计归档 /data/audit-archive 不可再生（归档后热库行已删除），有内容时随每个快照
#   打包为 audit-archive.tgz，并在 meta.json 记 bytes/sha256。
# - 一个快照 = 一个目录 <YYYYMMDD-HHMMSS>/：hundred-artisans.db + meta.json（+ homes/*.tgz）。
# - 保留策略：保留最近 2 天全部；再保留 30 天内每天最早一份、12 周内每周最早一份。
# - 任何一步失败都以非 0 退出；last-success.json 只在完整成功后原子更新。
set -uo pipefail

# ---------- 从 Mac 分发到宿主机（与 usage-report.sh 同一模式） ----------
if [ "${TD_LOCAL:-}" != "1" ] && [ "$(uname -s)" != "Linux" ]; then
  ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  JUMP_RUN="${JUMP_RUN_BIN:-$ROOT/../scripts/deploy/tools/jump-run}"
  if [ ! -x "$JUMP_RUN" ]; then
    echo "本机不是 Linux，也找不到 jump-run（$JUMP_RUN）；请在 dev 宿主机上执行。" >&2
    exit 2
  fi
  HOST="${TD_HOST:-198.51.100.10}"
  prelude() {
    printf 'export TD_LOCAL=1\n'
    for v in TD_BACKUP_DIR TD_GATEWAY_CONTAINER TD_DB_PATH TD_RESTORE_IMAGE TD_BACKUP_MAX_AGE_HOURS; do
      eval "val=\${$v:-}"
      [ -z "$val" ] || printf 'export %s=%q\n' "$v" "$val"
    done
    # jump-run 不转发命令行参数：在脚本正文前恢复 "$@"，让远端按原参数执行。
    printf 'set --'
    for a in "$@"; do printf ' %q' "$a"; done
    printf '\n'
    cat "${BASH_SOURCE[0]}"
  }
  prelude "$@" | "$JUMP_RUN" "$HOST" --sudo -
  exit $?
fi

BACKUP_DIR="${TD_BACKUP_DIR:-/var/backups/hundred-artisans-plan02}"
GW="${TD_GATEWAY_CONTAINER:-hundred-artisans-plan02-gateway}"
DB_PATH="${TD_DB_PATH:-/data/hundred-artisans.db}"
MAX_AGE_HOURS="${TD_BACKUP_MAX_AGE_HOURS:-5}"

WITH_HOMES=0
MODE="backup"
while [ $# -gt 0 ]; do
  case "$1" in
    --with-homes) WITH_HOMES=1; shift ;;
    --scheduled) shift ;;                    # timer 通行参数；行为与默认一致
    --check) MODE="check"; shift ;;
    --drill) MODE="drill"; shift ;;
    --list) MODE="list"; shift ;;
    --prune) MODE="prune"; shift ;;
    -h|--help) sed -n '2,/^set -uo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done

need_root() { [ "$(id -u)" = "0" ] || { echo "需要 root（docker + 备份目录权限）" >&2; exit 2; }; }
image_of_gateway() {
  docker inspect -f '{{.Image}}' "$GW" 2>/dev/null \
    || docker image inspect -f '{{.Id}}' hundred-artisans-gateway:local
}

# ---------- --check / --list ----------
if [ "$MODE" = "check" ]; then
  f="$BACKUP_DIR/last-success.json"
  if [ ! -f "$f" ]; then echo "FAIL: 没有成功备份记录（$f）" >&2; exit 1; fi
  age=$(( $(date +%s) - $(stat -c %Y "$f") ))
  limit=$(( MAX_AGE_HOURS * 3600 ))
  if [ "$age" -gt "$limit" ]; then
    echo "FAIL: 最近成功备份在 $(( age / 60 )) 分钟前，超过 ${MAX_AGE_HOURS}h 上限" >&2
    exit 1
  fi
  echo "OK: 最近成功备份在 $(( age / 60 )) 分钟前（上限 ${MAX_AGE_HOURS}h）"
  exit 0
fi

if [ "$MODE" = "list" ]; then
  [ -d "$BACKUP_DIR" ] || { echo "备份目录不存在：$BACKUP_DIR" >&2; exit 1; }
  echo "备份目录：$BACKUP_DIR"
  for snap in $(ls -1 "$BACKUP_DIR" | grep -E '^[0-9]{8}-[0-9]{6}$' | sort | tail -20); do
    meta="$BACKUP_DIR/$snap/meta.json"
    size=$(du -sh "$BACKUP_DIR/$snap" 2>/dev/null | awk '{print $1}')
    if [ -f "$meta" ]; then
      python3 - "$meta" "$snap" "$size" <<'PY'
import json, sys
meta = json.load(open(sys.argv[1], encoding='utf-8'))
print(f"{sys.argv[2]}  {sys.argv[3]:>7}  users={meta.get('users', '?')} "
      f"schema=v{meta.get('schemaVersion', '?')} homes={len(meta.get('homes', []))} "
      f"db={meta.get('dbBytes', 0)}B")
PY
    else
      echo "$snap  $size  (meta.json 缺失)"
    fi
  done
  exit 0
fi

need_root
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

# 串行化：timer 与手动备份不并发；拿不到锁直接退出 0（另一个实例正在备份）。
exec 9>"$BACKUP_DIR/.lock"
if ! flock -n 9; then
  echo "另一个备份实例正在运行，跳过"
  exit 0
fi

# ---------- 保留策略 ----------
prune() {
  local recent_cutoff day_cutoff week_cutoff
  recent_cutoff=$(date -d '2 days ago' +%s)
  day_cutoff=$(date -d '30 days ago' +%Y%m%d)
  week_cutoff=$(date -d '84 days ago' +%G-%V)
  declare -A kept_days=() kept_weeks=()
  local s day week ts keep
  for s in $(ls -1 "$BACKUP_DIR" 2>/dev/null | grep -E '^[0-9]{8}-[0-9]{6}$' | sort); do
    day="${s:0:8}"
    week=$(date -d "$day" +%G-%V 2>/dev/null || echo "")
    ts=$(date -d "${day} ${s:9:2}:${s:11:2}:${s:13:2}" +%s 2>/dev/null || echo 0)
    keep=0
    if [ "$ts" -ge "$recent_cutoff" ]; then
      keep=1
    elif [ -z "${kept_days[$day]:-}" ] && [ "$day" -ge "$day_cutoff" ]; then
      keep=1
    elif [ -n "$week" ] && [ -z "${kept_weeks[$week]:-}" ] && [ "$week" -ge "$week_cutoff" ]; then
      keep=1
    fi
    if [ "$keep" = "1" ]; then
      kept_days[$day]=1
      [ -z "$week" ] || kept_weeks[$week]=1
    else
      echo "prune: 删除旧快照 $s"
      rm -rf "$BACKUP_DIR/$s"
    fi
  done
  # 恢复前的安全快照保留 7 天。
  find "$BACKUP_DIR" -maxdepth 1 -type d -name 'pre-restore-*' -mtime +7 -exec rm -rf {} + 2>/dev/null || true
}

if [ "$MODE" = "prune" ]; then
  prune
  echo "PRUNE_OK"
  exit 0
fi

# ---------- --drill：用最新快照做恢复演练（不碰线上） ----------
verify_snapshot_db() { # <host-db-file> -> 打印 JSON（integrity/users/schemaVersion）
  local db="$1" img
  img="$(image_of_gateway)"
  # 挂载快照目录而不是单个文件：容器内挂载点父目录不保证存在。
  # 先拷到容器 /tmp 再以只读打开：WAL 模式的库在只读挂载上无法建 -shm，会 SQLITE_CANTOPEN。
  docker run --rm --user 0 -w /app \
    -v "$(dirname "$db"):/verify:ro" \
    "$img" node -e '
      const fs = require("fs")
      fs.copyFileSync("/verify/hundred-artisans.db", "/tmp/verify.db")
      const Database = require("better-sqlite3")
      const db = new Database("/tmp/verify.db", { readonly: true })
      const integrity = db.pragma("integrity_check", { simple: true })
      const users = db.prepare("select count(*) c from users").get().c
      const sc = db.prepare("select max(version) v from schema_migrations").get().v
      console.log(JSON.stringify({ integrity, users, schemaVersion: sc }))
      db.close()
    '
}

latest_snapshot() {
  ls -1 "$BACKUP_DIR" 2>/dev/null | grep -E '^[0-9]{8}-[0-9]{6}$' | sort | tail -1
}

if [ "$MODE" = "drill" ]; then
  snap="$(latest_snapshot)"
  [ -n "$snap" ] || { echo "FAIL: 没有可用快照" >&2; exit 1; }
  db="$BACKUP_DIR/$snap/hundred-artisans.db"
  [ -f "$db" ] || { echo "FAIL: 快照缺少 hundred-artisans.db：$snap" >&2; exit 1; }
  start=$(date +%s)
  echo "== 演练快照：$snap =="
  meta_sha=$(python3 - "$BACKUP_DIR/$snap/meta.json" <<'PY'
import json, sys
print(json.load(open(sys.argv[1], encoding='utf-8')).get('dbSha256', ''))
PY
)
  if [ -n "$meta_sha" ]; then
    actual=$(sha256sum "$db" | awk '{print $1}')
    [ "$actual" = "$meta_sha" ] || { echo "FAIL: sha256 不匹配（meta=$meta_sha actual=$actual）" >&2; exit 1; }
    echo "sha256 校验通过"
  fi
  verify_snapshot_db "$db" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(json.dumps(d, ensure_ascii=False)); sys.exit(0 if d.get("integrity")=="ok" else 1)'
  rc=$?
  [ "$rc" = "0" ] || { echo "FAIL: integrity_check 未通过" >&2; exit 1; }

  # 隔离启动验证：临时卷 + 临时容器（随机本机端口），不碰线上网关/数据卷。
  echo "== 隔离启动验证（临时容器，随机端口） =="
  img="$(image_of_gateway)"
  drill_vol="hundred-artisans-restore-drill-$$"
  drill_ct="hundred-artisans-restore-drill-$$"
  cleanup_drill() {
    docker rm -f "$drill_ct" >/dev/null 2>&1 || true
    docker volume rm "$drill_vol" >/dev/null 2>&1 || true
  }
  trap cleanup_drill EXIT INT TERM
  docker volume create "$drill_vol" >/dev/null || { echo "FAIL: 创建演练卷失败" >&2; exit 1; }
  docker run --rm --user 0 -v "$drill_vol:/data" -v "$BACKUP_DIR/$snap:/src:ro" -e OWNER=1000:1000 "$img" sh -c '
    cp /src/hundred-artisans.db /data/hundred-artisans.db && chown "$OWNER" /data /data/hundred-artisans.db
  ' || { echo "FAIL: 演练卷写入失败" >&2; exit 1; }
  docker run -d --name "$drill_ct" -p '127.0.0.1::8080' \
    -v "$drill_vol:/data" \
    -e NODE_ENV=development \
    -e DB_PATH=/data/hundred-artisans.db \
    -e COOKIE_SECURE=false \
    -e HA_LOG_LEVEL=silent \
    "$img" >/dev/null || { echo "FAIL: 演练容器启动失败" >&2; exit 1; }
  port=$(docker port "$drill_ct" 8080/tcp 2>/dev/null | sed -n 's/.*:\([0-9]*\)$/\1/p' | head -1)
  [ -n "$port" ] || { echo "FAIL: 无法解析演练容器端口" >&2; exit 1; }
  boot_ok=0
  for _ in $(seq 1 60); do
    if curl -fsS "http://127.0.0.1:$port/readyz" >/dev/null 2>&1; then boot_ok=1; break; fi
    sleep 1
  done
  if [ "$boot_ok" != "1" ]; then
    echo "FAIL: 演练容器 60s 内未就绪" >&2
    docker logs --tail 30 "$drill_ct" >&2 || true
    exit 1
  fi
  ready_json=$(curl -fsS "http://127.0.0.1:$port/readyz")
  echo "  $ready_json"
  echo "$ready_json" | grep -q '"status":"ok"' || { echo "FAIL: 演练实例 readyz 非 ok" >&2; exit 1; }
  echo "  隔离启动 OK（快照可直接起服务）"

  elapsed=$(( $(date +%s) - start ))
  cleanup_drill
  trap - EXIT INT TERM
  echo "DRILL_OK elapsed=${elapsed}s（RTO 目标：从零恢复到登录可用 ≤1h；本次演练验证了备份可启动）"
  exit 0
fi

# ---------- 正式备份 ----------
TS="$(date +%Y%m%d-%H%M%S)"
SNAP="$BACKUP_DIR/$TS"
mkdir -p "$SNAP" || { echo "FAIL: 无法创建快照目录 $SNAP" >&2; exit 1; }
chmod 700 "$SNAP"
start=$(date +%s)

echo "== 备份 $TS（$GW:$DB_PATH） =="
docker inspect "$GW" >/dev/null 2>&1 || { echo "FAIL: 网关容器不存在：$GW" >&2; exit 1; }

echo "-- SQLite 在线备份（不停止网关） --"
out=$(docker exec -i -w /app "$GW" env DB_PATH="$DB_PATH" node - <<'JS'
const fs = require('fs')
const Database = require('better-sqlite3')
const dest = '/tmp/hundred-artisans-backup.db'
try { fs.unlinkSync(dest) } catch (err) { if (err.code !== 'ENOENT') throw err }
const src = new Database(process.env.DB_PATH, { readonly: true })
;(async () => {
  await src.backup(dest)
  const check = new Database(dest, { readonly: true })
  const integrity = check.pragma('integrity_check', { simple: true })
  const users = check.prepare('select count(*) c from users').get().c
  const schemaVersion = check.prepare('select max(version) v from schema_migrations').get().v
  console.log(JSON.stringify({ integrity, users, schemaVersion }))
  check.close()
  src.close()
})().catch(() => { console.error('sqlite_backup_failed'); process.exit(1) })
JS
) || { echo "FAIL: SQLite 在线备份失败" >&2; docker exec "$GW" rm -f /tmp/hundred-artisans-backup.db 2>/dev/null || true; exit 1; }
echo "$out" | grep -q '"integrity":"ok"' || { echo "FAIL: 备份 integrity_check 未通过：$out" >&2; exit 1; }
echo "   $out"
docker cp "$GW:/tmp/hundred-artisans-backup.db" "$SNAP/hundred-artisans.db" >/dev/null || { echo "FAIL: docker cp 备份文件失败" >&2; exit 1; }
docker exec "$GW" rm -f /tmp/hundred-artisans-backup.db 2>/dev/null || true
db_bytes=$(stat -c %s "$SNAP/hundred-artisans.db")
db_sha=$(sha256sum "$SNAP/hundred-artisans.db" | awk '{print $1}')
echo "   db=$(numfmt --to=iec "$db_bytes" 2>/dev/null || echo "${db_bytes}B") sha256=${db_sha:0:12}…"

# 审计归档（/data/audit-archive）是不可再生的：apply 归档后热库里的行已删除，
# 丢了就无法从 DB 重建，所以放进每个快照（gzip JSONL，通常很小；不存在则跳过）。
echo "-- 审计归档（/data/audit-archive） --"
AUDIT_JSON="null"
if docker exec "$GW" sh -c 'test -d /data/audit-archive && [ -n "$(ls -A /data/audit-archive 2>/dev/null)" ]' 2>/dev/null; then
  docker exec "$GW" sh -c 'tar -C /data -czf /tmp/audit-archive.tgz audit-archive' \
    || { echo "FAIL: 打包审计归档失败" >&2; exit 1; }
  docker cp "$GW:/tmp/audit-archive.tgz" "$SNAP/audit-archive.tgz" >/dev/null \
    || { echo "FAIL: 导出审计归档失败" >&2; exit 1; }
  docker exec "$GW" rm -f /tmp/audit-archive.tgz 2>/dev/null || true
  aa_bytes=$(stat -c %s "$SNAP/audit-archive.tgz")
  aa_sha=$(sha256sum "$SNAP/audit-archive.tgz" | awk '{print $1}')
  AUDIT_JSON=$(python3 -c 'import json,sys; print(json.dumps({"bytes": int(sys.argv[1]), "sha256": sys.argv[2]}))' "$aa_bytes" "$aa_sha")
  echo "   audit-archive.tgz $(numfmt --to=iec "$aa_bytes" 2>/dev/null || echo "${aa_bytes}B") sha256=${aa_sha:0:12}…"
else
  echo "   无审计归档（目录不存在或为空），跳过"
fi

HOMES_JSON="[]"
if [ "$WITH_HOMES" = "1" ]; then
  echo "-- 用户 home 卷打包 --"
  mkdir -p "$SNAP/homes"
  homes_tmp=$(mktemp)
  count=0
  for vol in $(docker volume ls -q | grep -E '^hundred-artisans-home-[0-9]+$' | sort); do
    mp=$(docker volume inspect -f '{{.Mountpoint}}' "$vol")
    [ -d "$mp" ] || { echo "FAIL: 卷 $vol 的 Mountpoint 不可访问：$mp" >&2; exit 1; }
    tar -C "$mp" --numeric-owner -czf "$SNAP/homes/$vol.tgz" . || { echo "FAIL: 打包 $vol 失败" >&2; exit 1; }
    bytes=$(stat -c %s "$SNAP/homes/$vol.tgz")
    printf '%s\t%s\n' "$vol" "$bytes" >> "$homes_tmp"
    count=$((count + 1))
    echo "   $vol -> $(numfmt --to=iec "$bytes" 2>/dev/null || echo "${bytes}B")"
  done
  if [ "$count" -gt 0 ]; then
    HOMES_JSON=$(python3 - "$homes_tmp" <<'PY'
import json, sys
rows = []
for line in open(sys.argv[1], encoding='utf-8'):
    name, size = line.rstrip('\n').split('\t')
    rows.append({"name": name, "bytes": int(size)})
print(json.dumps(rows, ensure_ascii=False, separators=(',', ':')))
PY
)
  fi
  rm -f "$homes_tmp"
  echo "   home 卷数：$count"
else
  echo "-- 跳过 home 卷（--with-homes 才打包；每日 timer 会在 03:42 打包一次） --"
fi

echo "-- 写 meta.json --"
python3 - "$SNAP" "$TS" "$out" "$db_bytes" "$db_sha" "$HOMES_JSON" "$GW" "$AUDIT_JSON" <<'PY'
import json, os, sys
snap, ts, verify, db_bytes, db_sha, homes_json, gw, audit_json = sys.argv[1:9]
verify_data = json.loads(verify.strip().splitlines()[-1])
image = os.popen(f"docker inspect -f '{{{{.Image}}}}' {gw}").read().strip()
meta = {
    "createdAt": f"{ts[0:4]}-{ts[4:6]}-{ts[6:8]}T{ts[9:11]}:{ts[11:13]}:{ts[13:15]}Z",
    "host": os.uname().nodename,
    "gatewayContainer": gw,
    "gatewayImage": image,
    "dbFile": "hundred-artisans.db",
    "dbBytes": int(db_bytes),
    "dbSha256": db_sha,
    "integrity": verify_data.get("integrity"),
    "users": verify_data.get("users"),
    "schemaVersion": verify_data.get("schemaVersion"),
    "homes": json.loads(homes_json),
    "auditArchive": json.loads(audit_json),
    "format": 1,
}
with open(os.path.join(snap, "meta.json"), "w", encoding="utf-8") as fh:
    json.dump(meta, fh, ensure_ascii=False, indent=2)
PY
[ -s "$SNAP/meta.json" ] || { echo "FAIL: meta.json 写入失败" >&2; exit 1; }

# last-success 原子更新（先写临时文件再 rename）。
printf '{"at":"%s","snapshot":"%s","dbBytes":%s,"withHomes":%s}\n' \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$TS" "$db_bytes" \
  "$([ "$WITH_HOMES" = "1" ] && echo true || echo false)" > "$BACKUP_DIR/.last-success.tmp"
mv "$BACKUP_DIR/.last-success.tmp" "$BACKUP_DIR/last-success.json"

prune

elapsed=$(( $(date +%s) - start ))
echo "BACKUP_OK snapshot=$SNAP elapsed=${elapsed}s"
