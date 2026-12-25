#!/usr/bin/env bash
# restore.sh —— hundred-artisans plan-02 一键恢复（SQLite + 可选 home 卷）
#
# 在 dev 宿主机（198.51.100.10）上以 root 运行；从 Mac 直接执行时脚本会经跳板机
# 把自己推到宿主机上跑（与 backup.sh 相同的分发方式）。
#
# 用法：
#   scripts/dev/restore.sh --snapshot latest --yes-really
#   scripts/dev/restore.sh --snapshot 20261209-031742 --yes-really [--with-homes]
#
# 行为（严格按顺序，任一步失败即停）：
#   1. 校验目标快照：db 存在、sha256 与 meta 一致、integrity_check = ok；
#   2. 对当前库再做一次 pre-restore-<ts> 安全快照（网关在跑时；失败则中止）；
#   3. 停网关（只停 gateway 服务，不动 admin-ui / docker-proxy）；
#      --with-homes 时先停所有 hundred-artisans-u* 租户容器；
#   4. 把快照 db 写回数据卷（同时清掉 -wal/-shm），属主对齐卷属主；
#      --with-homes 时逐卷清空并解包 home（tar --numeric-owner）；
#   5. 启动网关并等 /readyz 返回 200，打印耗时（对照 RTO ≤1h）。
#
# 环境变量：
#   TD_BACKUP_DIR       备份根目录（默认 /var/backups/hundred-artisans-plan02）
#   TD_COMPOSE_DIR      plan-02 compose 目录（默认 /home/deploy/hundred-artisans-plan02）
#   TD_GATEWAY_CONTAINER 网关容器名（默认 hundred-artisans-plan02-gateway）
#   TD_DB_PATH          容器内 SQLite 路径（默认 /data/hundred-artisans.db）
#   TD_GATEWAY_PORT     网关本机端口（默认 18100）
#   TD_RESTORE_IMAGE    恢复用镜像（默认取网关容器镜像）
#   TD_LOCAL=1          在宿主机上直接执行，不经跳板机
set -uo pipefail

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
    for v in TD_BACKUP_DIR TD_COMPOSE_DIR TD_GATEWAY_CONTAINER TD_DB_PATH TD_GATEWAY_PORT TD_RESTORE_IMAGE; do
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
COMPOSE_DIR="${TD_COMPOSE_DIR:-/home/deploy/hundred-artisans-plan02}"
GW="${TD_GATEWAY_CONTAINER:-hundred-artisans-plan02-gateway}"
DB_PATH="${TD_DB_PATH:-/data/hundred-artisans.db}"
GWPORT="${TD_GATEWAY_PORT:-18100}"

SNAP_ARG=""
WITH_HOMES=0
YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --snapshot) SNAP_ARG="${2:?--snapshot 需要目录名或 latest}"; shift 2 ;;
    --with-homes) WITH_HOMES=1; shift ;;
    --yes-really) YES=1; shift ;;
    -h|--help) sed -n '2,/^set -uo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done

[ "$(id -u)" = "0" ] || { echo "需要 root" >&2; exit 2; }
[ -n "$SNAP_ARG" ] || { echo "必须指定 --snapshot <目录名|latest>；这是破坏性操作。" >&2; exit 2; }

if [ "$SNAP_ARG" = "latest" ]; then
  SNAP_ARG=$(ls -1 "$BACKUP_DIR" 2>/dev/null | grep -E '^[0-9]{8}-[0-9]{6}$' | sort | tail -1)
  [ -n "$SNAP_ARG" ] || { echo "FAIL: 没有可用快照" >&2; exit 1; }
fi
case "$SNAP_ARG" in
  /*) SNAP="$SNAP_ARG" ;;
  *) SNAP="$BACKUP_DIR/$SNAP_ARG" ;;
esac
[ -d "$SNAP" ] || { echo "FAIL: 快照不存在：$SNAP" >&2; exit 1; }
[ -f "$SNAP/hundred-artisans.db" ] || { echo "FAIL: 快照缺少 hundred-artisans.db" >&2; exit 1; }

echo "== 恢复计划 =="
echo "  快照：$SNAP"
echo "  网关：$GW（compose: $COMPOSE_DIR）"
echo "  home 卷：$([ "$WITH_HOMES" = "1" ] && echo '会一并恢复（先停租户容器）' || echo '不恢复')"

if [ "$YES" != "1" ]; then
  echo "这是破坏性操作：加 --yes-really 才会执行。" >&2
  exit 2
fi

IMG="${TD_RESTORE_IMAGE:-}"
if [ -z "$IMG" ]; then
  if docker inspect "$GW" >/dev/null 2>&1; then
    IMG=$(docker inspect -f '{{.Image}}' "$GW")
  else
    IMG=$(docker image inspect -f '{{.Id}}' hundred-artisans-gateway:local)
  fi
fi

# ---------- 1. 校验快照 ----------
echo "== 1/5 校验快照 =="
meta_sha=$(python3 - "$SNAP/meta.json" <<'PY'
import json, os, sys
p = sys.argv[1]
print(json.load(open(p, encoding='utf-8')).get('dbSha256', '') if os.path.exists(p) else '')
PY
)
if [ -n "$meta_sha" ]; then
  actual=$(sha256sum "$SNAP/hundred-artisans.db" | awk '{print $1}')
  [ "$actual" = "$meta_sha" ] || { echo "FAIL: sha256 不匹配（meta=$meta_sha actual=$actual）" >&2; exit 1; }
  echo "  sha256 校验通过"
fi
verify=$(docker run --rm --user 0 -w /app -v "$SNAP:/verify:ro" "$IMG" node -e '
  const fs = require("fs")
  // WAL 模式的库在只读挂载上无法建 -shm；先拷到容器可写的 /tmp 再校验。
  fs.copyFileSync("/verify/hundred-artisans.db", "/tmp/verify.db")
  const Database = require("better-sqlite3")
  const db = new Database("/tmp/verify.db", { readonly: true })
  console.log(JSON.stringify({
    integrity: db.pragma("integrity_check", { simple: true }),
    users: db.prepare("select count(*) c from users").get().c,
    schemaVersion: db.prepare("select max(version) v from schema_migrations").get().v,
  }))
  db.close()
') || { echo "FAIL: 无法校验快照 db" >&2; exit 1; }
echo "$verify" | grep -q '"integrity":"ok"' || { echo "FAIL: integrity_check 未通过：$verify" >&2; exit 1; }
echo "  $verify"

# ---------- 2. pre-restore 安全快照 ----------
echo "== 2/5 当前库安全快照 =="
if docker inspect "$GW" >/dev/null 2>&1; then
  PRE="$BACKUP_DIR/pre-restore-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$PRE" || { echo "FAIL: 无法创建 $PRE" >&2; exit 1; }
  chmod 700 "$PRE"
  pre_out=$(docker exec -i -w /app "$GW" env DB_PATH="$DB_PATH" node - <<'JS'
const fs = require('fs')
const Database = require('better-sqlite3')
const dest = '/tmp/hundred-artisans-pre-restore.db'
try { fs.unlinkSync(dest) } catch (err) { if (err.code !== 'ENOENT') throw err }
const src = new Database(process.env.DB_PATH, { readonly: true })
;(async () => {
  await src.backup(dest)
  const check = new Database(dest, { readonly: true })
  console.log(JSON.stringify({ integrity: check.pragma('integrity_check', { simple: true }) }))
  check.close()
  src.close()
})().catch(() => { console.error('pre_restore_backup_failed'); process.exit(1) })
JS
) || { echo "FAIL: pre-restore 安全快照失败，已中止（未改动线上）" >&2; exit 1; }
  echo "$pre_out" | grep -q '"integrity":"ok"' || { echo "FAIL: pre-restore integrity_check 未通过" >&2; exit 1; }
  docker cp "$GW:/tmp/hundred-artisans-pre-restore.db" "$PRE/hundred-artisans.db" >/dev/null || { echo "FAIL: 导出 pre-restore 快照失败" >&2; exit 1; }
  docker exec "$GW" rm -f /tmp/hundred-artisans-pre-restore.db 2>/dev/null || true
  echo "  $PRE"
else
  echo "  WARN: 网关容器不存在，跳过 pre-restore 快照"
fi

# ---------- 3. 停服务 ----------
echo "== 3/5 停服务 =="
start_ts=$(date +%s)
if [ "$WITH_HOMES" = "1" ]; then
  tenants=$(docker ps -q --filter name=hundred-artisans-u 2>/dev/null || true)
  if [ -n "$tenants" ]; then
    echo "  停止租户容器：$(echo "$tenants" | wc -l) 个"
    echo "$tenants" | xargs -r docker stop >/dev/null
  fi
fi
if [ -f "$COMPOSE_DIR/docker-compose.yml" ]; then
  ( cd "$COMPOSE_DIR" && docker compose -f docker-compose.yml -f docker-compose.dev.yml stop gateway ) \
    || { echo "FAIL: 停止网关失败" >&2; exit 1; }
else
  docker stop "$GW" >/dev/null || { echo "FAIL: 停止网关容器失败" >&2; exit 1; }
fi
echo "  已停止"

# ---------- 4. 写回数据 ----------
echo "== 4/5 写回数据 =="
DATA_VOL="$(docker volume ls -q --filter name=hundred-artisans-data$ | head -1)"
[ -n "$DATA_VOL" ] || { echo "FAIL: 找不到数据卷（name 后缀 hundred-artisans-data）" >&2; exit 1; }
mp=$(docker volume inspect -f '{{.Mountpoint}}' "$DATA_VOL")
owner=$(stat -c '%u:%g' "$mp")
# 全新卷的根目录是 root:root；网关以 node(1000) 运行，从零恢复时按镜像用户落权。
[ "$owner" = "0:0" ] && owner="1000:1000"
echo "  数据卷：$DATA_VOL（owner $owner）"
docker run --rm --user 0 -v "$DATA_VOL:/data" -v "$SNAP:/src:ro" -e OWNER="$owner" "$IMG" sh -c '
  cp /src/hundred-artisans.db /data/hundred-artisans.db \
    && rm -f /data/hundred-artisans.db-wal /data/hundred-artisans.db-shm \
    && chown "$OWNER" /data /data/hundred-artisans.db
' || { echo "FAIL: 写回 db 失败（网关保持停止；用 pre-restore 快照恢复现场）" >&2; exit 1; }
echo "  db 已写回"

# 审计归档与快照 db 是同一时刻的一致快照；归档里是已从热库删除的行，
# 不恢复它会让审计链在 archived_until 边界处失去下半段证据。
if [ -f "$SNAP/audit-archive.tgz" ]; then
  docker run --rm --user 0 -v "$DATA_VOL:/data" -v "$SNAP:/src:ro" -e OWNER="$owner" "$IMG" sh -c '
    rm -rf /data/audit-archive \
      && tar xzf /src/audit-archive.tgz -C /data --numeric-owner \
      && chown -R "$OWNER" /data/audit-archive
  ' || { echo "FAIL: 恢复审计归档失败（网关保持停止；用 pre-restore 快照恢复现场）" >&2; exit 1; }
  echo "  审计归档已恢复"
else
  echo "  快照无审计归档，跳过"
fi

if [ "$WITH_HOMES" = "1" ]; then
  shopt -s nullglob
  for tgz in "$SNAP"/homes/*.tgz; do
    vol=$(basename "$tgz" .tgz)
    if ! docker volume inspect "$vol" >/dev/null 2>&1; then
      docker volume create "$vol" >/dev/null || { echo "FAIL: 创建卷 $vol 失败" >&2; exit 1; }
    fi
    mp=$(docker volume inspect -f '{{.Mountpoint}}' "$vol")
    owner=$(stat -c '%u:%g' "$mp")
    # 运行时镜像以 dsh(10001) 跑；新建卷根目录是 root:root，需要按镜像用户落权。
    [ "$owner" = "0:0" ] && owner="10001:10001"
    docker run --rm --user 0 -v "$vol:/home" -v "$SNAP/homes:/src:ro" \
      -e VOL="$vol" -e OWNER="$owner" "$IMG" sh -c '
        find /home -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true
        tar xzf "/src/$VOL.tgz" -C /home --numeric-owner
        chown -R "$OWNER" /home
      ' || { echo "FAIL: 恢复卷 $vol 失败" >&2; exit 1; }
    echo "  home 卷已恢复：$vol"
  done
  shopt -u nullglob
fi

# ---------- 5. 启动并等待就绪 ----------
echo "== 5/5 启动网关 =="
if [ -f "$COMPOSE_DIR/docker-compose.yml" ]; then
  ( cd "$COMPOSE_DIR" && docker compose -f docker-compose.yml -f docker-compose.dev.yml start gateway ) \
    || { echo "FAIL: 启动网关失败" >&2; exit 1; }
else
  docker start "$GW" >/dev/null || { echo "FAIL: 启动网关失败" >&2; exit 1; }
fi

ok=0
for _ in $(seq 1 90); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$GWPORT/readyz" 2>/dev/null || echo 000)
  if [ "$code" = "200" ]; then ok=1; break; fi
  sleep 1
done
elapsed=$(( $(date +%s) - start_ts ))
if [ "$ok" != "1" ]; then
  echo "FAIL: 网关 90s 内未就绪；docker logs --tail 50 $GW 查看原因" >&2
  exit 1
fi
echo "  /readyz 200"
echo "RESTORE_OK snapshot=$SNAP homes=$WITH_HOMES elapsed=${elapsed}s"
