#!/usr/bin/env bash
# e2e-usage.sh — 用量账本 v1（网关口径）E2E（U01–U06）。
#
# 与 e2e-kb.sh / e2e-user-scenarios.sh 一样：本机只做编排（生成远端脚本、经
# JumpServer 上传/执行），真正的 curl 断言在 dev 机（默认 34.192）上以 sudo 运行，
# 走 36.241:18084 的真实链路。
#
# 覆盖场景：
#   U01 前置：管理员登录、summary/report 可用（迁移 016 已应用）、system-status 可见 report 闸门
#   U02 造流量：admin 2xx、未知 API 404、匿名 openapi.json、临时 Open API Key 两次 whoami、
#       /t/ 访问 403（不冷启动租户容器）
#   U03 summary：状态分布自洽、用户/Key/匿名口径、耗时与运行字段存在
#   U04 day 报表：冻结窗口（到流量分钟结束）下按日合计严格等于 summary 总请求
#   U05 user/route 报表：管理员/匿名/open_api 行、分页与 limit 夹取
#   U06 近似与校验：project/org approximation 声明、92 天与非法参数 400、非管理员 403
#   清理：撤销临时 Key、删除临时项目与用户（失败路径也 best-effort 执行）
#
# 不打印任何密码或 Key 令牌；管理员密码只存在于远端 0700 暂存目录的 600 文件，用后 shred；
# 临时 Open API Key 的令牌只进入 curl 参数（远端临时目录 0700），不落日志。
#
# 用法：
#   scripts/dev/e2e-usage.sh
#
# 可覆盖环境变量（与既有 E2E 一致）：
#   BASE_URL=http://198.51.100.20:18084   HOST=198.51.100.10
#   SUBDIR=hundred-artisans                             ADMIN_PW_FILE=~/.hundred-artisans-plan02-admin.pw
#   CONTAINER=hundred-artisans-plan02-gateway      DEPLOY_TOOLS_DIR=<enterprise>/scripts/deploy
#
# 前置：
#   - dev 已部署含迁移 016（用量账本）与 `report` 闸门的 gateway 镜像；
#   - 管理员密码文件为完成首次改密后的密码；dev 至少有种子角色（优先「开发」）；
#   - 本脚本与其它 e2e-*.sh 不得并发，请在既有套件结束后排队执行。
#
# 退出码：0 = 全部通过（额外打印 E2E_ALL_PASS）；1 = 有失败或前置不可用。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

BASE_URL="${BASE_URL:-http://198.51.100.20:18084}"
HOST="${HOST:-198.51.100.10}"
SUBDIR="${SUBDIR:-hundred-artisans}"
ADMIN_PW_FILE="${ADMIN_PW_FILE:-$HOME/.hundred-artisans-plan02-admin.pw}"
CONTAINER="${CONTAINER:-hundred-artisans-plan02-gateway}"

[ -f "$ADMIN_PW_FILE" ] || {
  echo "缺少管理员密码文件 ${ADMIN_PW_FILE}（先跑 deploy-gateway.sh）" >&2
  exit 1
}

if [ -z "${DEPLOY_TOOLS_DIR:-}" ]; then
  MAIN_ROOT="$ROOT"
  COMMON_DIR="$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  if [ -n "$COMMON_DIR" ]; then
    MAIN_ROOT="$(dirname "$COMMON_DIR")"
  fi
  DEPLOY_TOOLS_DIR="$MAIN_ROOT/../scripts/deploy"
fi
if [ -f "$DEPLOY_TOOLS_DIR/lib/common.sh" ]; then
  # shellcheck source=/dev/null
  source "$DEPLOY_TOOLS_DIR/lib/common.sh"
  JUMP_PUT_BIN="${JUMP_PUT_BIN:-$JUMP_PUT}"
  JUMP_RUN_BIN="${JUMP_RUN_BIN:-$DEPLOY_TOOLS_DIR/tools/jump-run}"
else
  JUMP_PUT_BIN="${JUMP_PUT_BIN:-$HOME/.ssh/jump-sftp-put}"
  JUMP_RUN_BIN="${JUMP_RUN_BIN:?请设置 JUMP_RUN_BIN（或 DEPLOY_TOOLS_DIR 指向 scripts/deploy）}"
fi
[ -x "$JUMP_RUN_BIN" ] || { echo "缺少可执行的 jump-run：$JUMP_RUN_BIN" >&2; exit 1; }
[ -x "$JUMP_PUT_BIN" ] || { echo "缺少可执行的 jump-sftp-put：$JUMP_PUT_BIN" >&2; exit 1; }

WORK="$(mktemp -d)"; chmod 700 "$WORK"
STAGE="e2e-usage-$(openssl rand -hex 4)"
STAGE_DIR="/tmp/$SUBDIR/$STAGE"
STAGE_REL="$SUBDIR/$STAGE"
STAGE_PENDING=0

RUN_ID="e2e-usage-$(date +%Y%m%d%H%M%S)-$(openssl rand -hex 3)"
KEY_NAME="E2E-usage-$RUN_ID"
PROJECT_NAME="E2E-USAGE-$RUN_ID"
USER_NONADMIN="e2eus$(openssl rand -hex 3)"

remote_ok() { # <ip> <sudo|plain> <script>
  local ip="$1" mode="$2" script="$3" out
  if [ "$mode" = "sudo" ]; then
    out="$("$JUMP_RUN_BIN" "$ip" --sudo "$script")"
  else
    out="$("$JUMP_RUN_BIN" "$ip" "$script")"
  fi
  printf '%s\n' "$out"
  printf '%s\n' "$out" | grep -q '^\[__RUN_END__ rc=0\]$'
}

cleanup_remote_stage() {
  [ "$STAGE_PENDING" = "1" ] || return 0
  cat > "$WORK/cleanup_stage.sh" <<EOF
#!/bin/bash
set -euo pipefail
find "$STAGE_DIR" -maxdepth 1 -type f -exec shred -u {} \; 2>/dev/null || true
rm -rf "$STAGE_DIR"
echo STAGE_CLEANED
EOF
  remote_ok "$HOST" plain "$WORK/cleanup_stage.sh" >/dev/null 2>&1 || true
}
trap 'cleanup_remote_stage; rm -rf "$WORK"' EXIT

ADMIN_PW="$WORK/admin.pw"
tr -d '\r\n' < "$ADMIN_PW_FILE" > "$ADMIN_PW"
chmod 600 "$ADMIN_PW"

cat > "$WORK/mkstage.sh" <<EOF
#!/bin/bash
set -euo pipefail
mkdir -p "$STAGE_DIR"
chmod 700 "$STAGE_DIR"
echo STAGE_OK
EOF
remote_ok "$HOST" plain "$WORK/mkstage.sh" >/dev/null || {
  echo "FAIL: 无法创建远端暂存目录（${STAGE_DIR}）" >&2
  exit 1
}
STAGE_PENDING=1
"$JUMP_PUT_BIN" "$HOST" "$STAGE_REL" "$ADMIN_PW" >/dev/null

cat > "$WORK/remote_usage.sh" <<'REMOTE'
set -uo pipefail   # 用例互相独立：单个失败不中断，最后统一汇总
ADMIN_PW_FILE="$STAGE_DIR/$ADMIN_PW_NAME"
WORK="$(mktemp -d)"; chmod 700 "$WORK"
API_BODY="$WORK/body.json"
ADMIN_JAR="$WORK/admin.jar"
USER_JAR="$WORK/nonadmin.jar"
JAR="$ADMIN_JAR"
ROLE_ID=""
USER_ID=""
PROJECT_ID=""
PROJECT_CREATED=0
KEY_ID=""
KEY_SECRET=""
USER_DELETED=0
TO_FROM=""
TO_TO=""

get_pw() { tr -d '\r\n' < "$1"; }

# 失败/中断路径的兜底清理：只操作本轮创建的 Key/项目/用户，全部 best-effort。
cleanup() {
  JAR="$ADMIN_JAR"
  [ -n "$KEY_ID" ] && api POST "/api/admin/api-keys/$KEY_ID/revoke" >/dev/null 2>&1 || true
  if [ "$PROJECT_CREATED" = "1" ] && [ -n "$PROJECT_ID" ]; then
    api DELETE "/api/projects/$PROJECT_ID" \
      "$(jq -cn --arg n "$PROJECT_NAME" '{confirm:$n}')" >/dev/null 2>&1 || true
  fi
  if [ "$USER_DELETED" != "1" ] && [ -n "$USER_ID" ]; then
    api PATCH "/api/admin/users/$USER_ID" '{"status":"disabled"}' >/dev/null 2>&1 || true
    api DELETE "/api/admin/users/$USER_ID" \
      "$(jq -cn --arg u "$USER_NONADMIN" '{confirm:$u}')" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
  shred -u "$ADMIN_PW_FILE" 2>/dev/null || true
}
trap cleanup EXIT
chmod 600 "$ADMIN_PW_FILE" 2>/dev/null || true

# 裸 curl（不带会话/CSRF）：匿名契约与 Bearer Key 调用用。
raw_code() { # <method> <url> [curl args...] -> HTTP 状态码；响应体写入 $API_BODY
  local method="$1" url="$2"
  shift 2
  curl -sS -o "$API_BODY" -w '%{http_code}' --max-time 30 -X "$method" "$url" "$@" 2>/dev/null
}

# ---- U01 前置：依赖、并发锁、管理员登录、迁移 016 与 report 闸门 -----------------
echo "== [U01] 前置检查 =="
for bin in jq python3 curl flock openssl docker; do
  command -v "$bin" >/dev/null 2>&1 || {
    echo "FAIL U01 缺少命令：$bin"
    exit 1
  }
done
if [ "$(id -u)" != "0" ]; then
  echo "FAIL U01 需要 root 权限（请经 jump-run --sudo 执行）"
  exit 1
fi

LOCK_DIR="/run/hundred-artisans-e2e-usage"
if [ -L "$LOCK_DIR" ]; then
  echo "FAIL U01 锁目录是符号链接：$LOCK_DIR"
  exit 1
fi
mkdir -p "$LOCK_DIR" || {
  echo "FAIL U01 无法创建锁目录：$LOCK_DIR"
  exit 1
}
chown root:root "$LOCK_DIR" 2>/dev/null || true
chmod 700 "$LOCK_DIR" 2>/dev/null || true
LOCK_FILE="$LOCK_DIR/usage.lock"
if [ -L "$LOCK_FILE" ] || { [ -e "$LOCK_FILE" ] && [ ! -f "$LOCK_FILE" ]; }; then
  echo "FAIL U01 锁文件不可信：$LOCK_FILE"
  exit 1
fi
exec 9>>"$LOCK_FILE" || {
  echo "FAIL U01 无法打开锁文件：$LOCK_FILE"
  exit 1
}
if ! flock -w 60 9; then
  echo "FAIL U01 等待 $LOCK_FILE 超时（另一个 e2e-usage 实例仍在运行）"
  exit 1
fi

case "$STAGE_DIR" in
  "/tmp/$SUBDIR"/e2e-usage-*) ;;
  *)
    echo "FAIL U01 暂存目录路径不符合预期：$STAGE_DIR"
    exit 1
    ;;
esac
if [ -L "$STAGE_DIR" ] || [ ! -d "$STAGE_DIR" ]; then
  echo "FAIL U01 暂存目录不存在或是符号链接：$STAGE_DIR"
  exit 1
fi
if [ -L "$ADMIN_PW_FILE" ] || [ ! -f "$ADMIN_PW_FILE" ]; then
  echo "FAIL U01 管理员密码文件不存在或是符号链接：$ADMIN_PW_FILE"
  exit 1
fi
chmod 700 "$STAGE_DIR" 2>/dev/null || true

ADMIN_PW="$(get_pw "$ADMIN_PW_FILE")"
C=$(login admin "$ADMIN_PW" "$ADMIN_JAR")
have "$C" "200" U01 "管理员登录成功"
if [ "$C" != "200" ]; then
  echo
  summary
  exit 1
fi

C=$(api GET /api/admin/system-status)
have "$C" "200" U01 "system-status 可用"
GATE_CAP=$(jq -r '[.gates[] | select(.name == "report")][0].capacity // empty' "$API_BODY" 2>/dev/null || true)
have "$GATE_CAP" "1" U01 "report 闸门已注册且容量为 1"

C=$(api GET '/api/admin/usage/summary')
have "$C" "200" U01 "summary 接口可用（迁移 016 已应用）"
BASE_TOTAL=$(json_field "$API_BODY" requests.total 0)
[ -n "$BASE_TOTAL" ] || BASE_TOTAL=0
pass U01 "基线请求总数 baseline=${BASE_TOTAL}"

C=$(api GET '/api/admin/usage/report?groupBy=day&limit=5')
have "$C" "200" U01 "report 接口可用（groupBy=day）"

# ---- U02 造流量：admin / api 404 / other 404 / open_api / tenant ------------------
echo "== [U02] 造流量 =="
TRAFFIC_MINUTE_START=$(( $(date +%s) / 60 * 60 ))

for _ in 1 2 3; do
  C=$(api GET /api/admin/roles)
  have "$C" "200" U02 "admin 路由请求（roles）"
done

C=$(api GET /api/definitely-not-a-route)
have "$C" "404" U02 "未知 API 路径返回 404（route_class=api）"

# 未匹配页面必须直连网关：公网入口的 nginx 会把非 /api 路径转给 admin-ui，
# SPA 的历史路由兜底会返回 200，请求根本到不了网关，产生不了 route_class=other。
# 无会话直连时，网关的全局鉴权 preHandler 先于 404 匹配执行，返回 401；
# 两者同属 4xx，本轮只关心 route_class=other 的落库。
GW_PORT=$(docker port "$CONTAINER" 8080/tcp 2>/dev/null | head -1 | sed 's/.*://')
if [ -n "$GW_PORT" ]; then
  C=$(raw_code GET "http://127.0.0.1:${GW_PORT}/definitely-not-a-page")
  have "$C" "401" U02 "未匹配页面直连网关被鉴权守卫拒绝（route_class=other）"
else
  fail U02 "无法解析网关端口（docker port ${CONTAINER} 8080/tcp）"
fi

C=$(raw_code GET "$BASE_URL/api/open/v1/openapi.json")
have "$C" "200" U02 "匿名拉取 Open API 契约"

C=$(api POST /api/admin/api-keys "$(jq -cn --arg n "$KEY_NAME" '{name:$n,scopes:["project:read"]}')")
have "$C" "201" U02 "创建临时 Open API Key"
KEY_ID=$(json_field "$API_BODY" key.id)
KEY_SECRET=$(json_field "$API_BODY" secret)
[ -n "$KEY_ID" ] && pass U02 "临时 Key id=${KEY_ID}" || fail U02 "创建响应缺少 key.id"
if [ -n "$KEY_SECRET" ]; then
  for _ in 1 2; do
    C=$(raw_code GET "$BASE_URL/api/open/v1/whoami" -H "Authorization: Bearer $KEY_SECRET")
    have "$C" "200" U02 "Bearer Key 调用 whoami"
  done
else
  fail U02 "创建响应缺少令牌（无法发起 Bearer 调用）"
fi

# 其他人的租户入口：管理员也 403（不触发容器冷启动），但 route_class=tenant 已记录。
C=$(raw_code GET "$BASE_URL/t/definitely-not-a-user/" -b "$ADMIN_JAR")
have "$C" "403" U02 "跨用户访问 /t/ 被拒绝（route_class=tenant）"

if [ -n "$KEY_ID" ]; then
  C=$(api POST "/api/admin/api-keys/$KEY_ID/revoke")
  have "$C" "200" U02 "撤销临时 Open API Key"
  KEY_ID=""
fi

# ---- U03 等刷盘并核对 summary 自洽 ---------------------------------------------
echo "== [U03] summary 核对 =="
MIN_NEW=10
DEADLINE=$(( $(date +%s) + 120 ))
while :; do
  C=$(api GET '/api/admin/usage/summary')
  if [ "$C" = "200" ]; then
    TOTAL=$(json_field "$API_BODY" requests.total 0)
    [ -n "$TOTAL" ] || TOTAL=0
    [ "$TOTAL" -ge $((BASE_TOTAL + MIN_NEW)) ] && break
  fi
  if [ "$(date +%s)" -ge "$DEADLINE" ]; then
    fail U03 "等待刷盘超时（total=${TOTAL:-?}，期望 ≥ $((BASE_TOTAL + MIN_NEW))）"
    break
  fi
  sleep 3
done

# 等流量分钟结束再等一个刷盘周期，冻结窗口内的数据不再变化。
WAIT_UNTIL=$((TRAFFIC_MINUTE_START + 60 + 35))
NOW=$(date +%s)
if [ "$NOW" -lt "$WAIT_UNTIL" ]; then
  sleep $((WAIT_UNTIL - NOW))
fi

TO_FROM="$(date -u -d "@$((TRAFFIC_MINUTE_START - 7200))" +%Y-%m-%dT%H:%M:%S.000Z)"
TO_TO="$(date -u -d "@$((TRAFFIC_MINUTE_START + 59))" +%Y-%m-%dT%H:%M:59.999Z)"
WINDOW="from=$TO_FROM&to=$TO_TO"

C=$(api GET "/api/admin/usage/summary?$WINDOW")
have "$C" "200" U03 "冻结窗口 summary 可用"
FROZEN_TOTAL=$(json_field "$API_BODY" requests.total 0)
STATUS_SUM=$(jq -r '.requests.status | to_entries | map(.value) | add // 0' "$API_BODY" 2>/dev/null || echo 0)
have "$STATUS_SUM" "$FROZEN_TOTAL" U03 "状态分布之和等于总请求数"
USERS_N=$(json_field "$API_BODY" requests.users 0)
APIKEYS_N=$(json_field "$API_BODY" requests.apiKeys 0)
ANON_N=$(json_field "$API_BODY" requests.anonymousRequests 0)
[ "$USERS_N" -ge 1 ] 2>/dev/null && pass U03 "去重用户数 ≥ 1（users=${USERS_N}）" || fail U03 "去重用户数为 0"
[ "$APIKEYS_N" -ge 1 ] 2>/dev/null && pass U03 "Open API Key 数 ≥ 1（keys=${APIKEYS_N}）" || fail U03 "Open API Key 数为 0"
[ "$ANON_N" -ge 1 ] 2>/dev/null && pass U03 "匿名请求数 ≥ 1（匿名=${ANON_N}）" || fail U03 "匿名请求数为 0"
FROZEN_TOTAL_GE=$([ "$FROZEN_TOTAL" -ge $((BASE_TOTAL + MIN_NEW)) ] 2>/dev/null && echo yes || echo no)
have "$FROZEN_TOTAL_GE" "yes" U03 "冻结窗口包含本轮流量（total=${FROZEN_TOTAL} ≥ 基线+${MIN_NEW}）"

# ---- U04 day 报表：按日合计严格等于 summary 总请求 -----------------------------
echo "== [U04] day 报表 =="
C=$(api GET "/api/admin/usage/report?groupBy=day&limit=500&$WINDOW")
have "$C" "200" U04 "day 报表可用"
DAY_SUM=$(jq -r '[.rows[].requests] | add // 0' "$API_BODY" 2>/dev/null || echo 0)
have "$DAY_SUM" "$FROZEN_TOTAL" U04 "按日请求合计等于窗口总请求数"
C=$(api GET "/api/admin/usage/report?groupBy=day&limit=9999&$WINDOW")
have "$(json_field "$API_BODY" limit 0)" "500" U04 "limit 超过上限时夹取到 500"

# ---- U05 user/route 报表 ------------------------------------------------------
echo "== [U05] user/route 报表 =="
C=$(api GET "/api/admin/usage/report?groupBy=user&limit=500&$WINDOW")
have "$C" "200" U05 "user 报表可用"
ADMIN_ROW=$(jq -r '[.rows[] | select(.username == "admin")][0].requests // 0' "$API_BODY" 2>/dev/null || echo 0)
[ "$ADMIN_ROW" -ge 4 ] 2>/dev/null && pass U05 "管理员行请求数 ≥ 4（admin=${ADMIN_ROW}）" || fail U05 "管理员行请求数不足（admin=${ADMIN_ROW}）"
ANON_ROW=$(jq -r '[.rows[] | select(.userId == 0)][0].requests // 0' "$API_BODY" 2>/dev/null || echo 0)
[ "$ANON_ROW" -ge 1 ] 2>/dev/null && pass U05 "匿名行存在且请求数 ≥ 1" || fail U05 "匿名行缺失"
LAST_USER=$(jq -r '.rows[-1].userId // empty' "$API_BODY" 2>/dev/null || true)
have "$LAST_USER" "0" U05 "匿名行排在最后"

C=$(api GET "/api/admin/usage/report?groupBy=route&limit=500&$WINDOW")
have "$C" "200" U05 "route 报表可用"
OPEN_ROW=$(jq -r '[.rows[] | select(.routeClass == "open_api")][0].requests // 0' "$API_BODY" 2>/dev/null || echo 0)
[ "$OPEN_ROW" -ge 3 ] 2>/dev/null && pass U05 "open_api 行请求数 ≥ 3（实际=${OPEN_ROW}）" || fail U05 "open_api 行请求数不足（实际=${OPEN_ROW}）"
ROUTE_TOTAL=$(json_field "$API_BODY" total 0)
[ "$ROUTE_TOTAL" -ge 4 ] 2>/dev/null && pass U05 "路由分类数 ≥ 4（total=${ROUTE_TOTAL}）" || fail U05 "路由分类数不足（total=${ROUTE_TOTAL}）"
C=$(api GET "/api/admin/usage/report?groupBy=route&limit=1&offset=1&$WINDOW")
have "$(json_field "$API_BODY" limit 0)" "1" U05 "分页 limit=1 生效"
have "$(json_len "$API_BODY" rows)" "1" U05 "分页 offset=1 返回一行"

# ---- U06 近似声明与参数校验 ----------------------------------------------------
echo "== [U06] 近似与校验 =="
C=$(api POST /api/projects "$(jq -cn --arg n "$PROJECT_NAME" '{name:$n}')")
have "$C" "201" U06 "创建临时项目"
PROJECT_ID=$(json_field "$API_BODY" project.id)
if [ -n "$PROJECT_ID" ]; then
  PROJECT_CREATED=1
  C=$(api GET "/api/admin/usage/summary?$WINDOW&projectId=$PROJECT_ID")
  have "$C" "200" U06 "项目过滤 summary 可用"
  have "$(json_field "$API_BODY" approximation.project '')" "current_members" U06 "项目过滤声明当前成员口径"
  C=$(api GET "/api/admin/usage/report?groupBy=day&$WINDOW&projectId=$PROJECT_ID")
  have "$(json_field "$API_BODY" approximation.project '')" "current_members" U06 "report 同样带项目近似声明"
else
  fail U06 "创建临时项目响应缺少 id"
fi

C=$(api GET /api/org/tree)
have "$C" "200" U06 "组织树可用"
ORG_ID=$(jq -r '[.tree[]?][0].id // empty' "$API_BODY" 2>/dev/null || true)
if [ -n "$ORG_ID" ]; then
  C=$(api GET "/api/admin/usage/summary?$WINDOW&orgUnitId=$ORG_ID")
  have "$C" "200" U06 "组织过滤 summary 可用"
  have "$(json_field "$API_BODY" approximation.org '')" "current_primary_post_subtree" U06 "组织过滤声明当前主岗子树口径"
else
  fail U06 "组织树为空（缺少演示组织单元）"
fi

C=$(api GET '/api/admin/usage/summary?from=2025-01-01&to=2026-12-10')
have "$C" "400" U06 "超过 92 天的窗口被拒绝"
have "$(json_field "$API_BODY" error '')" "window_too_large" U06 "错误码 window_too_large"

C=$(api GET '/api/admin/usage/summary?from=2026-12-10')
have "$C" "400" U06 "只给 from 被拒绝"
have "$(json_field "$API_BODY" error '')" "invalid_window" U06 "错误码 invalid_window"

C=$(api GET '/api/admin/usage/summary?tzOffsetMinutes=900')
have "$C" "400" U06 "非法时区偏移被拒绝"
have "$(json_field "$API_BODY" error '')" "invalid_tz_offset" U06 "错误码 invalid_tz_offset"

C=$(api GET '/api/admin/usage/report?groupBy=week')
have "$C" "400" U06 "非法分组被拒绝"
have "$(json_field "$API_BODY" error '')" "invalid_group_by" U06 "错误码 invalid_group_by"

# 非管理员：403（沿用 K00b 的临时用户流程，首登改密后登录）。
CREATED_UID=""
create_user() { # <username> <display> <jar> -> CREATED_UID / 返回值
  local username="$1" display="$2" jar="$3" init final uid
  CREATED_UID=""
  init="Pe$(openssl rand -hex 12)9"
  final="${init}x"
  C=$(api POST /api/admin/users "$(jq -cn --arg u "$username" --arg p "$init" \
    --argjson r "$ROLE_ID" --arg d "$display" \
    '{username:$u,displayName:$d,password:$p,roleId:$r}')")
  have "$C" "201" U06 "创建非管理员用户 ${username}"
  uid=$(json_field "$API_BODY" user.id)
  if [ -z "$uid" ]; then
    fail U06 "创建用户 ${username} 响应缺少 id"
    return 1
  fi
  C=$(login "$username" "$init" "$jar")
  have "$C" "200" U06 "用户 ${username} 首登成功"
  C=$(change_password "$init" "$final" "$jar")
  have "$C" "200" U06 "用户 ${username} 改密成功"
  C=$(login "$username" "$final" "$jar")
  have "$C" "200" U06 "用户 ${username} 新密码登录成功"
  CREATED_UID="$uid"
}

C=$(api GET /api/admin/roles)
have "$C" "200" U06 "角色列表可用"
ROLE_ID=$(jq -r '[.roles[] | select(.name == "开发")][0].id // empty' "$API_BODY" 2>/dev/null || true)
if [ -z "$ROLE_ID" ]; then
  ROLE_ID=$(jq -r '[.roles[] | select(.kind != "admin")][0].id // empty' "$API_BODY" 2>/dev/null || true)
  [ -n "$ROLE_ID" ] && echo "INFO [U06] 未找到「开发」角色，回退到首个非管理员角色 id=${ROLE_ID}"
fi
if [ -n "$ROLE_ID" ]; then
  create_user "$USER_NONADMIN" "E2E Usage 非管理员" "$USER_JAR" && USER_ID="$CREATED_UID"
  if [ -n "$USER_ID" ]; then
    JAR="$USER_JAR"
    C=$(api GET '/api/admin/usage/summary')
    have "$C" "403" U06 "非管理员访问 summary 被拒绝"
    C=$(api GET '/api/admin/usage/report?groupBy=day')
    have "$C" "403" U06 "非管理员访问 report 被拒绝"
    JAR="$ADMIN_JAR"
  fi
else
  fail U06 "没有可用的非管理员角色"
fi

echo
if summary; then
  echo "E2E_ALL_PASS"
else
  echo "E2E_HAS_FAILURES"
fi
REMOTE

# 生成最终远端脚本：头部用 printf %q 注入本机算好的值，正文原样拼接。
{
  printf '#!/bin/bash\n'
  printf 'BASE_URL=%q\n' "$BASE_URL"
  printf 'STAGE_DIR=%q\n' "$STAGE_DIR"
  printf 'SUBDIR=%q\n' "$SUBDIR"
  printf 'ADMIN_PW_NAME=%q\n' "$(basename "$ADMIN_PW")"
  printf 'RUN_ID=%q\n' "$RUN_ID"
  printf 'KEY_NAME=%q\n' "$KEY_NAME"
  printf 'PROJECT_NAME=%q\n' "$PROJECT_NAME"
  printf 'USER_NONADMIN=%q\n' "$USER_NONADMIN"
  printf 'CONTAINER=%q\n' "$CONTAINER"
  cat "$ROOT/scripts/dev/lib/e2e-remote-helpers.sh"
  printf '\n'
  cat "$WORK/remote_usage.sh"
} > "$WORK/e2e-usage.remote.sh"
chmod 700 "$WORK/e2e-usage.remote.sh"
bash -n "$WORK/e2e-usage.remote.sh" || {
  echo "FAIL: 生成的远端脚本语法错误" >&2
  exit 1
}
grep -q '^BASE_URL=.*http' "$WORK/e2e-usage.remote.sh" || {
  echo "FAIL: 远端脚本缺少 BASE_URL" >&2
  exit 1
}
grep -q 'E2E_ALL_PASS' "$WORK/e2e-usage.remote.sh" || {
  echo "FAIL: 远端脚本缺少成功标记" >&2
  exit 1
}

echo "== 在 $HOST 上执行用量账本 E2E（${BASE_URL}，run=${RUN_ID}） =="
OUT="$(remote_ok "$HOST" sudo "$WORK/e2e-usage.remote.sh")" || true
printf '%s\n' "$OUT"
if ! printf '%s\n' "$OUT" | grep -q '^E2E_ALL_PASS$'; then
  echo "存在失败用例或前置不可用，见上方 FAIL 行。" >&2
  exit 1
fi
echo "用量账本用例全部通过（run=${RUN_ID}）。"
