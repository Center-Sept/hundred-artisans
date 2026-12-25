#!/usr/bin/env bash
# upgrade-rollback-drill.sh — 升级失败自动回滚演练（dev 34.192）
#
# 做法：以当前 hundred-artisans-gateway:local 为基底，现场构建一个「坏镜像」：多出两个迁移，
# 009 成功建表、010 语法错误。用 deploy-gateway.sh 把网关指向坏镜像部署：
#   1. 坏镜像启动时自动写 pre-migrate-*-from-008-to-010.db 快照，应用 009 后卡在 010；
#   2. compose up --wait 失败 → 部署脚本自动回滚镜像与数据；
#   3. 本脚本断言：镜像 ID 回到演练前、schema 头回到演练前、drill 表不存在、/healthz 200。
#
# 用法：
#   scripts/dev/upgrade-rollback-drill.sh
#
# 环境变量：TD_HOST（默认 198.51.100.10）、SUBDIR（默认 hundred-artisans）、DEPLOY_TOOLS_DIR。
# 演练会让 dev 网关经历一次“失败启动→回滚”，约 2–4 分钟；结束后跑既有 E2E 复核业务。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HOST="${TD_HOST:-198.51.100.10}"
SUBDIR="${SUBDIR:-hundred-artisans}"

DEPLOY_TOOLS_DIR="${DEPLOY_TOOLS_DIR:-$ROOT/../scripts/deploy}"
JUMP_RUN_BIN="${JUMP_RUN_BIN:-$DEPLOY_TOOLS_DIR/tools/jump-run}"
[ -x "$JUMP_RUN_BIN" ] || { echo "找不到 jump-run：$JUMP_RUN_BIN" >&2; exit 2; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fail() {
  echo "DRILL_FAIL: $*" >&2
  exit 1
}

remote_run() { # 远程脚本从 stdin 读入；以 root 执行
  "$JUMP_RUN_BIN" "$HOST" --sudo -
}

# prelude 把本机可覆盖的常量带进远端脚本（jump-run 不转发环境）。
prelude() {
  printf 'export DRILL_DIR=%q\n' "/tmp/td-rollback-drill"
  printf 'export VOLUME=%q\n' "hundred-artisans-plan02_hundred-artisans-data"
  printf 'export GATEWAY_PORT=%q\n' "18100"
  printf 'export COMPOSE_DIR=%q\n' "/home/deploy/hundred-artisans-plan02"
}

MIG_JS='const D=require("better-sqlite3");const db=new D("/data/hundred-artisans.db",{readonly:true});const head=db.prepare("select max(version) v from schema_migrations").get().v;const drill=!!db.prepare("select name from sqlite_master where type=? and name=?").get("table","drill_marker");const bad=!!db.prepare("select name from sqlite_master where type=? and name=?").get("table","drill_should_not_exist");const checksums=db.prepare("select count(*) c from schema_migrations where checksum is not null").get().c;console.log(JSON.stringify({head,drill,bad,checksums}));db.close()'

echo "== A. 记录基线并构建坏镜像 =="
{
  prelude
  cat <<'SCRIPT'
set -euo pipefail
mkdir -p "$DRILL_DIR"
cd "$DRILL_DIR"
comp() { docker compose -f "$COMPOSE_DIR/docker-compose.yml" -f "$COMPOSE_DIR/docker-compose.dev.yml" "$@"; }
GW_CID="$(comp ps -aq gateway | head -n 1)"
[ -n "$GW_CID" ] || { echo "DRILL_NO_GATEWAY_CONTAINER"; exit 1; }
docker inspect -f '{{.Image}}' "$GW_CID" > pre-image-id
ADMIN_CID="$(comp ps -aq admin-ui | head -n 1)"
[ -z "$ADMIN_CID" ] || docker inspect -f '{{.Image}}' "$ADMIN_CID" > pre-admin-image-id
comp exec -T gateway \
  node -e 'const D=require("better-sqlite3");const db=new D("/data/hundred-artisans.db",{readonly:true});const r=db.prepare("select max(version) v from schema_migrations").get();console.log(r&&r.v?r.v:"")' \
  > pre-head 2>/dev/null || true
cat > 009-drill-ok.sql <<'SQL'
create table drill_marker (id integer primary key);
SQL
cat > 010-drill-fail.sql <<'SQL'
create table drill_should_not_exist (id integer primary key;
SQL
cat > Dockerfile <<'DOCKER'
FROM hundred-artisans-gateway:local
COPY 009-drill-ok.sql /app/dist/migrations/009-drill-ok.sql
COPY 010-drill-fail.sql /app/dist/migrations/010-drill-fail.sql
DOCKER
docker build -q -t hundred-artisans-gateway:drill-fail . >/dev/null
curl -fsS "http://127.0.0.1:$GATEWAY_PORT/healthz" >/dev/null
echo "DRILL_IMAGE_BUILT $(docker inspect -f '{{.Id}}' hundred-artisans-gateway:drill-fail)"
echo "PRE_IMAGE=$(cat pre-image-id)"
echo "PRE_HEAD=$(cat pre-head)"
SCRIPT
} | remote_run | tee "$WORK/phase-a.out"
grep -q 'DRILL_IMAGE_BUILT' "$WORK/phase-a.out" || fail "坏镜像构建失败"
grep -q 'PRE_HEAD=008-mfa.sql' "$WORK/phase-a.out" || fail "演练前 schema 头不是 008-mfa.sql（先完成正常升级再来演练）"

echo "== B. 用坏镜像部署，期望失败并自动回滚 =="
DEPLOY_OUT="$WORK/deploy.out"
WITH_NGINX=0 WITH_FIREWALL=0 HA_GATEWAY_IMAGE=hundred-artisans-gateway:drill-fail \
  "$ROOT/scripts/dev/deploy-gateway.sh" >"$DEPLOY_OUT" 2>&1
deploy_rc=$?
echo "deploy rc=${deploy_rc}（期望非 0）"
grep -E 'PREV_GATEWAY_IMAGE|MIGRATIONS_BEFORE|ROLLBACK_START|ROLLBACK_DATA_RESTORED|ROLLBACK_IMAGE|ROLLBACK_OK|ROLLBACK_FAILED' "$DEPLOY_OUT" || true
if [ "$deploy_rc" = "0" ]; then
  tail -n 80 "$DEPLOY_OUT" >&2
  fail "坏镜像竟然部署成功（应为失败并回滚）"
fi
grep -q 'ROLLBACK_OK' "$DEPLOY_OUT" || {
  tail -n 100 "$DEPLOY_OUT" >&2
  fail "部署输出里没有 ROLLBACK_OK"
}
grep -q 'ROLLBACK_DATA_RESTORED=' "$DEPLOY_OUT" || {
  tail -n 100 "$DEPLOY_OUT" >&2
  fail "部署输出里没有 ROLLBACK_DATA_RESTORED"
}
grep -q '^DEPLOY_OK$' "$DEPLOY_OUT" && fail "部署输出同时出现 DEPLOY_OK"

echo "== C. 校验回滚后的镜像 / 数据 / 健康状态 =="
{
  prelude
  cat <<SCRIPT
set -euo pipefail
PRE_IMAGE="\$(cat "\$DRILL_DIR/pre-image-id")"
PRE_HEAD="\$(cat "\$DRILL_DIR/pre-head")"
comp() { docker compose -f "\$COMPOSE_DIR/docker-compose.yml" -f "\$COMPOSE_DIR/docker-compose.dev.yml" "\$@"; }
CUR_CID="\$(comp ps -aq gateway | head -n 1)"
CUR_IMAGE="\$(docker inspect -f '{{.Image}}' "\$CUR_CID")"
if [ "\$PRE_IMAGE" = "\$CUR_IMAGE" ]; then echo "DRILL_IMAGE_ROLLED_BACK_OK"; else echo "DRILL_IMAGE_MISMATCH pre=\$PRE_IMAGE cur=\$CUR_IMAGE"; fi
curl -fsS "http://127.0.0.1:\$GATEWAY_PORT/healthz" >/dev/null && echo DRILL_HEALTH_OK
ready=\$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:\$GATEWAY_PORT/readyz")
echo "DRILL_READYZ=\$ready"
STATE="\$(docker run --rm --user 1000:1000 --entrypoint node -v "\$VOLUME:/data" hundred-artisans-gateway:local -e '$MIG_JS')"
echo "DRILL_DB_STATE=\$STATE"
case "\$STATE" in
  *"\"head\":\"\$PRE_HEAD\""*"\"drill\":false"*"\"bad\":false"*) echo DRILL_DATA_ROLLED_BACK_OK ;;
  *) echo "DRILL_DATA_MISMATCH expected head=\$PRE_HEAD drill=false bad=false" ;;
esac
if grep -q "ROLLBACK" /home/deploy/hundred-artisans-plan02/upgrade-history.log 2>/dev/null; then echo DRILL_HISTORY_OK; fi
SCRIPT
} | remote_run | tee "$WORK/phase-c.out"

grep -q 'DRILL_IMAGE_ROLLED_BACK_OK' "$WORK/phase-c.out" || fail "镜像没有回到演练前"
grep -q 'DRILL_HEALTH_OK' "$WORK/phase-c.out" || fail "回滚后 /healthz 不健康"
grep -q 'DRILL_READYZ=200' "$WORK/phase-c.out" || fail "回滚后 /readyz 不是 200"
grep -q 'DRILL_DATA_ROLLED_BACK_OK' "$WORK/phase-c.out" || fail "数据没有恢复到演练前（schema 头/drill 表）"
grep -q 'DRILL_HISTORY_OK' "$WORK/phase-c.out" || fail "upgrade-history.log 没有回滚记录"

echo "== D. 清理演练资产 =="
{
  prelude
  cat <<'SCRIPT'
set -euo pipefail
docker rmi hundred-artisans-gateway:drill-fail >/dev/null 2>&1 || true
rm -rf "$DRILL_DIR"
echo DRILL_CLEANED
SCRIPT
} | remote_run | tee "$WORK/phase-d.out"
grep -q 'DRILL_CLEANED' "$WORK/phase-d.out" || echo "WARN: 演练资产清理未确认（不影响结论）" >&2

echo
echo "DRILL_PASS：坏镜像启动失败后，镜像与数据已自动回滚，网关健康。"
