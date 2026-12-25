#!/usr/bin/env bash
# e2e-context.sh — 分层上下文 E2E（C01–C08）。
#
# 与 e2e-user-scenarios.sh / e2e-projects.sh 一样：本机只做编排（生成远端脚本、经
# JumpServer 上传/执行），真正的 curl 断言在 dev 机（默认 34.192）上以 sudo 运行，
# 走 36.241:18084 的真实链路。
#
# 覆盖场景：
#   C01 角色笔记创建后进入该角色用户的生效上下文（不碰 system 层，避免影响其他用户）
#   C02 用户层同 slug 覆盖角色层；被覆盖的笔记不再出现在生效上下文
#   C03 用户笔记只进入本人上下文，不进入管理员（他人）上下文
#   C04 项目上下文：非成员 404；加入后成员只读（canEdit=false）；成员写 403
#   C05 提议：CLI（夜间通道）生成 → 本人采纳/拒绝；采纳后写入用户笔记
#   C06 导出快照：POST /api/admin/context/export 返回目录/条数，宿主机文件存在
#   C07 lint 断链：用户笔记里的 [[system/不存在]] 被报告为 broken_link
#   C08 预算：超过总预算的笔记整条省略（保存不阻断），omitted 非空且 chars ≤ budget
#
# 不打印任何密码；管理员密码只存在于远端 0700 暂存目录的 600 文件，用后 shred；
# 临时测试用户的初始/最终密码在 dev 机本地随机生成，不落日志、不进命令行。
#
# 用法：
#   scripts/dev/e2e-context.sh
#
# 可覆盖环境变量（与既有 E2E 一致）：
#   BASE_URL=http://198.51.100.20:18084   HOST=198.51.100.10
#   SUBDIR=hundred-artisans                             ADMIN_PW_FILE=~/.hundred-artisans-plan02-admin.pw
#   CONTAINER=hundred-artisans-plan02-gateway      DEPLOY_TOOLS_DIR=<enterprise>/scripts/deploy
#   EXPORT_HOST_DIR=/home/deploy/docker/data/volumes/hundred-artisans-plan02_hundred-artisans-data/_data/context-export
#
# 前置：
#   - dev 已部署 plan-02（含 005 迁移与新的 runtime 镜像不是本 E2E 的断言项）；
#   - 管理员密码文件为完成首次改密后的密码；dev 至少有种子角色（优先「开发」）；
#   - 本脚本与 e2e-user-scenarios.sh / e2e-projects.sh / e2e-tenant.sh /
#     e2e-capability-matrix.sh **不得并发**，请在既有套件结束后排队执行。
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
EXPORT_HOST_DIR="${EXPORT_HOST_DIR:-/home/deploy/docker/data/volumes/hundred-artisans-plan02_hundred-artisans-data/_data/context-export}"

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
STAGE="e2e-context-$(openssl rand -hex 4)"
STAGE_DIR="/tmp/$SUBDIR/$STAGE"
STAGE_REL="$SUBDIR/$STAGE"
STAGE_PENDING=0

# 时间戳 + 随机后缀：跨轮次唯一；同时用作 slug 与项目名。
RUN_ID="e2e-ctx-$(date +%Y%m%d%H%M%S)-$(openssl rand -hex 3)"
PROJECT_NAME="E2E-Context-$RUN_ID"
TEST_USER="e2ectx$(openssl rand -hex 4)"
ROLE_SLUG="$RUN_ID"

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

cat > "$WORK/remote_context.sh" <<'REMOTE'
set -uo pipefail   # 用例互相独立：单个失败不中断，最后统一汇总
ADMIN_PW_FILE="$STAGE_DIR/$ADMIN_PW_NAME"
WORK="$(mktemp -d)"; chmod 700 "$WORK"
API_BODY="$WORK/body.json"
ADMIN_JAR="$WORK/admin.jar"
USER_JAR="$WORK/user.jar"
JAR="$ADMIN_JAR"
ADMIN_ID=""
USER_ID=""
ROLE_ID=""
PROJECT_ID=""
ADMIN_PW=""
INIT_PW=""
FINAL_PW=""
ROLE_NOTE_ID=""
ROLE_NOTE_LIST=""
USER_NOTE_LIST=""
PROJECT_CREATED=0
USER_DELETED=0

get_pw() { tr -d '\r\n' < "$1"; }

# 失败/中断路径的兜底清理：只操作本轮创建的笔记/项目/用户，全部 best-effort。
cleanup() {
  JAR="$ADMIN_JAR"
  for id in $ROLE_NOTE_LIST; do
    [ -n "$id" ] && api DELETE "/api/admin/context/notes/$id" >/dev/null 2>&1 || true
  done
  JAR="$USER_JAR"
  for id in $USER_NOTE_LIST; do
    [ -n "$id" ] && api DELETE "/api/me/context/notes/$id" >/dev/null 2>&1 || true
  done
  JAR="$ADMIN_JAR"
  if [ "$PROJECT_CREATED" = "1" ] && [ -n "$PROJECT_ID" ]; then
    api DELETE "/api/projects/$PROJECT_ID" \
      "$(jq -cn --arg n "$PROJECT_NAME" '{confirm:$n}')" >/dev/null 2>&1 || true
  fi
  if [ "$USER_DELETED" != "1" ] && [ -n "$USER_ID" ]; then
    api PATCH "/api/admin/users/$USER_ID" '{"status":"disabled"}' >/dev/null 2>&1 || true
    api DELETE "/api/admin/users/$USER_ID" \
      "$(jq -cn --arg u "$TEST_USER" '{confirm:$u}')" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
  shred -u "$ADMIN_PW_FILE" 2>/dev/null || true
}
trap cleanup EXIT
chmod 600 "$ADMIN_PW_FILE" 2>/dev/null || true

# ---- C00 前置：依赖、并发预检、串行锁、管理员登录 ------------------------------
echo "== [C00] 前置检查 =="
for bin in jq python3 curl flock openssl docker; do
  command -v "$bin" >/dev/null 2>&1 || {
    echo "FAIL C00 缺少命令：$bin"
    exit 1
  }
done
if [ "$(id -u)" != "0" ]; then
  echo "FAIL C00 需要 root 权限（请经 jump-run --sudo 执行）"
  exit 1
fi

# host 级 flock：串行本套件的并发实例；与既有套件之间仍需人工排队（它们不取本锁）。
LOCK_DIR="/run/hundred-artisans-e2e-context"
if [ -L "$LOCK_DIR" ]; then
  echo "FAIL C00 锁目录是符号链接：$LOCK_DIR"
  exit 1
fi
mkdir -p "$LOCK_DIR" || {
  echo "FAIL C00 无法创建锁目录：$LOCK_DIR"
  exit 1
}
chown root:root "$LOCK_DIR" 2>/dev/null || true
chmod 700 "$LOCK_DIR" 2>/dev/null || true
LOCK_FILE="$LOCK_DIR/context.lock"
if [ -L "$LOCK_FILE" ] || { [ -e "$LOCK_FILE" ] && [ ! -f "$LOCK_FILE" ]; }; then
  echo "FAIL C00 锁文件不可信：$LOCK_FILE"
  exit 1
fi
exec 9>>"$LOCK_FILE" || {
  echo "FAIL C00 无法打开锁文件：$LOCK_FILE"
  exit 1
}
if ! flock -w 60 9; then
  echo "FAIL C00 等待 $LOCK_FILE 超时（另一个 e2e-context 实例仍在运行）"
  exit 1
fi

case "$STAGE_DIR" in
  "/tmp/$SUBDIR"/e2e-context-*) ;;
  *)
    echo "FAIL C00 暂存目录路径不符合预期：$STAGE_DIR"
    exit 1
    ;;
esac
if [ -L "$STAGE_DIR" ] || [ ! -d "$STAGE_DIR" ]; then
  echo "FAIL C00 暂存目录不存在或是符号链接：$STAGE_DIR"
  exit 1
fi
if [ -L "$ADMIN_PW_FILE" ] || [ ! -f "$ADMIN_PW_FILE" ]; then
  echo "FAIL C00 管理员密码文件不存在或是符号链接：$ADMIN_PW_FILE"
  exit 1
fi
chmod 700 "$STAGE_DIR" 2>/dev/null || true
chmod 600 "$ADMIN_PW_FILE" 2>/dev/null || true

ADMIN_PW="$(get_pw "$ADMIN_PW_FILE")"
C=$(login admin "$ADMIN_PW" "$ADMIN_JAR")
have "$C" "200" C00 "管理员登录成功"
if [ "$C" != "200" ]; then
  echo
  summary
  exit 1
fi
ADMIN_ID=$(json_field "$API_BODY" user.id)
[ -n "$ADMIN_ID" ] && pass C00 "管理员 userId 可读（id=${ADMIN_ID}）" \
  || fail C00 "登录响应缺少 userId"
CSRF_ADMIN="$(csrf_token "$ADMIN_JAR")"
[ -n "$CSRF_ADMIN" ] && pass C00 "登录后下发 CSRF token" || fail C00 "缺少 CSRF token"

C=$(api GET /api/admin/roles)
have "$C" "200" C00 "角色列表可用"
ROLE_ID=$(jq -r '[.roles[] | select(.name == "开发")][0].id // empty' "$API_BODY" 2>/dev/null || true)
if [ -z "$ROLE_ID" ]; then
  ROLE_ID=$(jq -r '[.roles[] | select(.kind != "admin")][0].id // empty' "$API_BODY" 2>/dev/null || true)
  [ -n "$ROLE_ID" ] && echo "INFO [C00] 未找到「开发」角色，回退到首个非管理员角色 id=${ROLE_ID}"
fi
if [ -z "$ROLE_ID" ]; then
  fail C00 "没有可用的非管理员角色"
  echo
  summary
  exit 1
fi

# ---- C00b 临时测试用户：创建、首登改密 -----------------------------------------
echo "== [C00b] 临时测试用户与首登 =="
INIT_PW="Pe$(openssl rand -hex 12)9"
FINAL_PW="${INIT_PW}x"
C=$(api POST /api/admin/users "$(jq -cn --arg u "$TEST_USER" --arg p "$INIT_PW" \
  --argjson r "$ROLE_ID" '{username:$u,displayName:"E2E 上下文用户",password:$p,roleId:$r}')")
have "$C" "201" C00b "创建临时测试用户"
if [ "$C" != "201" ]; then
  echo
  summary
  exit 1
fi
USER_ID=$(json_field "$API_BODY" user.id)
[ -n "$USER_ID" ] && pass C00b "测试用户 id 可读（id=${USER_ID}）" \
  || { fail C00b "创建用户响应缺少 id"; echo; summary; exit 1; }

C=$(login "$TEST_USER" "$INIT_PW" "$USER_JAR")
have "$C" "200" C00b "测试用户首登成功"
have "$(json_field "$API_BODY" user.mustChangePassword)" "true" C00b "首登要求改密"
C=$(change_password "$INIT_PW" "$FINAL_PW" "$USER_JAR")
have "$C" "200" C00b "测试用户改密成功"
C=$(login "$TEST_USER" "$FINAL_PW" "$USER_JAR")
have "$C" "200" C00b "新密码重新登录成功"

# ---- C01 角色笔记 → 生效上下文 -------------------------------------------------
echo "== [C01] 角色笔记进入生效上下文 =="
ROLE_MARKER="ROLE_MARKER_${RUN_ID}"
C=$(api POST /api/admin/context/notes "$(jq -cn --arg s "$ROLE_SLUG" --arg t "E2E 角色笔记" \
  --arg b "角色基线：$ROLE_MARKER。先跑 E2E 再发 dev。" --argjson r "$ROLE_ID" \
  '{scope:"role",scopeId:$r,slug:$s,title:$t,body:$b}')")
have "$C" "201" C01 "管理员创建角色笔记"
ROLE_NOTE_ID=$(json_field "$API_BODY" note.id)
if [ -n "$ROLE_NOTE_ID" ]; then
  ROLE_NOTE_LIST="$ROLE_NOTE_LIST $ROLE_NOTE_ID"
  pass C01 "角色笔记 id 可读（id=${ROLE_NOTE_ID}）"
else
  fail C01 "创建响应缺少笔记 id"
fi

C=$(api GET "/api/admin/context/notes?scope=role&scopeId=$ROLE_ID")
have "$C" "200" C01 "角色笔记列表可用"
have "$(jq -r --arg s "$ROLE_SLUG" '[.notes[] | select(.slug == $s)] | length' "$API_BODY")" \
  "1" C01 "列表包含新建角色笔记"

C=$(api_jar "$USER_JAR" GET /api/context/effective)
have "$C" "200" C01 "测试用户生效上下文可用"
assert_contains "$(cat "$API_BODY")" "$ROLE_MARKER" C01 "角色笔记进入该角色用户的生效上下文"

# ---- C02 同 slug 覆盖：用户层覆盖角色层 ----------------------------------------
echo "== [C02] 同 slug 覆盖 =="
USER_MARKER="USER_MARKER_${RUN_ID}"
C=$(api_jar "$USER_JAR" POST /api/me/context/notes "$(jq -cn --arg s "$ROLE_SLUG" \
  --arg b "个人覆盖：$USER_MARKER。" '{slug:$s,title:"E2E 用户覆盖",body:$b}')")
have "$C" "201" C02 "用户创建同 slug 笔记"
USER_MAIN_NOTE_ID=$(json_field "$API_BODY" note.id)
[ -n "$USER_MAIN_NOTE_ID" ] && USER_NOTE_LIST="$USER_NOTE_LIST $USER_MAIN_NOTE_ID"

C=$(api_jar "$USER_JAR" GET /api/context/effective)
have "$C" "200" C02 "覆盖后的生效上下文可用"
EFFECTIVE_USER="$(cat "$API_BODY")"
assert_contains "$EFFECTIVE_USER" "$USER_MARKER" C02 "用户层笔记生效"
assert_not_contains "$EFFECTIVE_USER" "$ROLE_MARKER" C02 "被覆盖的角色笔记不再出现"
have "$(jq -r --arg s "$ROLE_SLUG" '[.effective.notes[] | select(.slug == $s) | .scope] | join(",")' "$API_BODY")" \
  "user" C02 "同 slug 只保留用户层版本"

# 覆盖只发生在合成层：角色笔记本身仍是 active，对该角色其他成员仍生效。
C=$(api GET "/api/admin/context/notes?scope=role&scopeId=$ROLE_ID")
have "$C" "200" C02 "角色笔记列表可用"
have "$(jq -r --arg s "$ROLE_SLUG" '[.notes[] | select(.slug == $s)] | length' "$API_BODY")" \
  "1" C02 "角色笔记仍为 active（覆盖不改写来源笔记）"

# ---- C03 用户笔记只进入本人上下文 ----------------------------------------------
echo "== [C03] 用户笔记隔离 =="
C=$(api GET /api/context/effective)
assert_not_contains "$(cat "$API_BODY")" "$USER_MARKER" C03 "管理员生效上下文不含他人用户笔记"
C=$(api_jar "$USER_JAR" GET /api/me/context)
have "$C" "200" C03 "我的上下文可用"
have "$(jq -r --arg s "$ROLE_SLUG" '[.notes[] | select(.slug == $s)] | length' "$API_BODY")" \
  "1" C03 "本人笔记列表包含该笔记"

# ---- C04 项目上下文：非成员 404、成员只读、成员写 403 --------------------------
echo "== [C04] 项目上下文权限 =="
C=$(api POST /api/projects "$(jq -cn --arg n "$PROJECT_NAME" '{name:$n,description:"E2E 临时项目（自动清理）"}')")
have "$C" "201" C04 "管理员创建项目"
PROJECT_ID=$(json_field "$API_BODY" project.id)
if [ -n "$PROJECT_ID" ]; then
  PROJECT_CREATED=1
  pass C04 "项目 id 可读（id=${PROJECT_ID}）"
else
  fail C04 "创建项目响应缺少 id"
fi

C=$(api_jar "$USER_JAR" GET "/api/projects/$PROJECT_ID/context")
have "$C" "404" C04 "非成员读取项目上下文 404"

C=$(api POST "/api/projects/$PROJECT_ID/members" \
  "$(jq -cn --argjson u "$USER_ID" '{userId:$u,role:"member"}')")
have "$C" "201" C04 "加入测试用户为项目成员"

C=$(api_jar "$USER_JAR" GET "/api/projects/$PROJECT_ID/context")
have "$C" "200" C04 "成员读取项目上下文"
have "$(json_field "$API_BODY" canEdit)" "false" C04 "成员只读（canEdit=false）"

C=$(api_jar "$USER_JAR" POST "/api/projects/$PROJECT_ID/context/notes" \
  "$(jq -cn '{slug:"member-write",title:"成员写",body:"不应成功"}')")
have "$C" "403" C04 "成员写项目笔记被拒"

# ---- C05 提议：CLI 生成 → 本人采纳/拒绝 ---------------------------------------
echo "== [C05] 提议审批 =="
PROP_APPLY_SLUG="e2e-pa-$RUN_ID"
docker exec "$CONTAINER" node /app/dist/cli/context.js propose \
  --scope user --scope-id "$USER_ID" --slug "$PROP_APPLY_SLUG" \
  --title "E2E 采纳提议" --body "提议内容 APPLY_MARKER_${RUN_ID}" \
  --rationale "e2e 采纳路径" --evidence-json '{"occurrences":3,"sessions":2}' >/dev/null
assert_ok $? C05 "CLI 生成用户提议（采纳路径）"

C=$(api_jar "$USER_JAR" GET /api/me/context)
have "$C" "200" C05 "我的上下文（含提议）可用"
PROP_APPLY_ID=$(jq -r --arg s "$PROP_APPLY_SLUG" \
  '[.proposals[] | select(.slug == $s and .status == "pending")][0].id // empty' "$API_BODY")
if [ -n "$PROP_APPLY_ID" ]; then
  pass C05 "待确认提议可见（id=${PROP_APPLY_ID}）"
else
  fail C05 "待确认提议不可见"
fi

C=$(api_jar "$USER_JAR" POST "/api/me/context/proposals/$PROP_APPLY_ID/apply")
have "$C" "200" C05 "本人采纳提议"
APPLIED_NOTE_ID=$(json_field "$API_BODY" note.id)
[ -n "$APPLIED_NOTE_ID" ] && USER_NOTE_LIST="$USER_NOTE_LIST $APPLIED_NOTE_ID"

C=$(api_jar "$USER_JAR" GET /api/me/context)
assert_contains "$(cat "$API_BODY")" "$PROP_APPLY_SLUG" C05 "采纳后笔记写入用户层"

PROP_REJECT_SLUG="e2e-pr-$RUN_ID"
docker exec "$CONTAINER" node /app/dist/cli/context.js propose \
  --scope user --scope-id "$USER_ID" --slug "$PROP_REJECT_SLUG" \
  --title "E2E 拒绝提议" --body "提议内容 REJECT_MARKER_${RUN_ID}" >/dev/null
assert_ok $? C05 "CLI 生成用户提议（拒绝路径）"

C=$(api_jar "$USER_JAR" GET /api/me/context)
PROP_REJECT_ID=$(jq -r --arg s "$PROP_REJECT_SLUG" \
  '[.proposals[] | select(.slug == $s and .status == "pending")][0].id // empty' "$API_BODY")
C=$(api_jar "$USER_JAR" POST "/api/me/context/proposals/$PROP_REJECT_ID/reject")
have "$C" "200" C05 "本人拒绝提议"
C=$(api_jar "$USER_JAR" GET /api/me/context)
have "$(jq -r --arg s "$PROP_REJECT_SLUG" \
  '[.proposals[] | select(.slug == $s)][0].status // empty' "$API_BODY")" \
  "rejected" C05 "拒绝状态保留"

# ---- C06 导出快照 --------------------------------------------------------------
echo "== [C06] 导出快照 =="
C=$(api POST /api/admin/context/export)
have "$C" "200" C06 "管理端导出快照"
have "$(json_field "$API_BODY" dir)" "/data/context-export" C06 "导出目录为容器内默认路径"
FILES=$(json_field "$API_BODY" files)
if [ -n "$FILES" ] && [ "$FILES" -gt 0 ] 2>/dev/null; then
  pass C06 "导出文件数 > 0（files=${FILES}）"
else
  fail C06 "导出文件数无效（files=${FILES}）"
fi
[ -f "$EXPORT_HOST_DIR/_graph.json" ] && pass C06 "宿主机可见 _graph.json" \
  || fail C06 "宿主机缺少 _graph.json（${EXPORT_HOST_DIR}）"
[ -f "$EXPORT_HOST_DIR/_backlinks.md" ] && pass C06 "宿主机可见 _backlinks.md" \
  || fail C06 "宿主机缺少 _backlinks.md（${EXPORT_HOST_DIR}）"

# ---- C07 lint 断链 -------------------------------------------------------------
echo "== [C07] lint 断链 =="
BROKEN_SLUG="e2e-broken-$RUN_ID"
BROKEN_TARGET="system/e2e-missing-$RUN_ID"
C=$(api_jar "$USER_JAR" POST /api/me/context/notes "$(jq -cn --arg s "$BROKEN_SLUG" \
  --arg b "见 [[${BROKEN_TARGET}]] 这条笔记不存在。" '{slug:$s,title:"E2E 断链",body:$b}')")
have "$C" "201" C07 "创建含断链的用户笔记"
BROKEN_NOTE_ID=$(json_field "$API_BODY" note.id)
[ -n "$BROKEN_NOTE_ID" ] && USER_NOTE_LIST="$USER_NOTE_LIST $BROKEN_NOTE_ID"

C=$(api GET /api/admin/context/lint)
have "$C" "200" C07 "lint 可用"
have "$(jq -r --arg id "user/$USER_ID/$BROKEN_SLUG" \
  '[.findings[] | select(.id == $id and .kind == "broken_link")] | length' "$API_BODY")" \
  "1" C07 "断链被报告为 broken_link"

# ---- C08 预算：整条省略、不阻断保存 -------------------------------------------
echo "== [C08] 预算省略 =="
BULK_BODY="$(python3 -c 'print("y" * 4000)')"
BULK_OK=1
for n in 1 2 3 4; do
  C=$(api_jar "$USER_JAR" POST /api/me/context/notes "$(jq -cn \
    --arg s "e2e-bulk-$RUN_ID-$n" --arg t "E2E 预算 $n" --arg b "$BULK_BODY" \
    '{slug:$s,title:$t,body:$b}')")
  if [ "$C" != "201" ]; then BULK_OK=0; fi
  BULK_NOTE_ID=$(json_field "$API_BODY" note.id)
  [ -n "$BULK_NOTE_ID" ] && USER_NOTE_LIST="$USER_NOTE_LIST $BULK_NOTE_ID"
done
have "$BULK_OK" "1" C08 "超预算的笔记仍可保存（不阻断）"

C=$(api_jar "$USER_JAR" GET /api/context/effective)
have "$C" "200" C08 "超预算后的生效上下文可用"
OMITTED=$(jq '.effective.omitted | length' "$API_BODY")
CHARS=$(jq '.effective.chars' "$API_BODY")
BUDGET=$(jq '.effective.budget' "$API_BODY")
if [ "${OMITTED:-0}" -gt 0 ] 2>/dev/null; then
  pass C08 "预算超限时整条省略（omitted=${OMITTED}）"
else
  fail C08 "预算超限但没有 omitted（omitted=${OMITTED}）"
fi
if [ "${CHARS:-0}" -le "${BUDGET:-0}" ] 2>/dev/null; then
  pass C08 "生效上下文不超过预算（chars=${CHARS} budget=${BUDGET}）"
else
  fail C08 "生效上下文超过预算（chars=${CHARS} budget=${BUDGET}）"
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
  printf 'ROLE_SLUG=%q\n' "$ROLE_SLUG"
  printf 'PROJECT_NAME=%q\n' "$PROJECT_NAME"
  printf 'TEST_USER=%q\n' "$TEST_USER"
  printf 'CONTAINER=%q\n' "$CONTAINER"
  printf 'EXPORT_HOST_DIR=%q\n' "$EXPORT_HOST_DIR"
  cat "$ROOT/scripts/dev/lib/e2e-remote-helpers.sh"
  printf '\n'
  cat "$WORK/remote_context.sh"
} > "$WORK/e2e-context.remote.sh"
chmod 700 "$WORK/e2e-context.remote.sh"
bash -n "$WORK/e2e-context.remote.sh" || {
  echo "FAIL: 生成的远端脚本语法错误" >&2
  exit 1
}
grep -q '^BASE_URL=.*http' "$WORK/e2e-context.remote.sh" || {
  echo "FAIL: 远端脚本缺少 BASE_URL" >&2
  exit 1
}
grep -q 'E2E_ALL_PASS' "$WORK/e2e-context.remote.sh" || {
  echo "FAIL: 远端脚本缺少成功标记" >&2
  exit 1
}

echo "== 在 $HOST 上执行分层上下文 E2E（${BASE_URL}，run=${RUN_ID}） =="
OUT="$(remote_ok "$HOST" sudo "$WORK/e2e-context.remote.sh")" || true
printf '%s\n' "$OUT"
if ! printf '%s\n' "$OUT" | grep -q '^E2E_ALL_PASS$'; then
  echo "存在失败用例或前置不可用，见上方 FAIL 行。" >&2
  exit 1
fi
echo "分层上下文用例全部通过（run=${RUN_ID}）。"
