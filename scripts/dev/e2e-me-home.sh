#!/usr/bin/env bash
# e2e-me-home.sh — 用户首页与上手引导专项 E2E（场景 S20）。
#
# 与 e2e-usage.sh / e2e-context.sh 一样：本机只做编排（生成远端脚本、经 JumpServer
# 上传/执行），真正的 curl 断言在 dev 机（默认 34.192）上以 sudo 运行，走
# 36.241:18084 的真实链路。
#
# 覆盖场景：
#   S20-1 前置：管理员登录、种子角色（优先「开发」）
#   S20-2 匿名 GET /api/me/home → 401
#   S20-3 管理员 GET /api/me/home → 200，role/capabilities/workspace/samples 齐全
#   S20-4 创建临时测试用户（首登改密）
#   S20-5 测试用户 GET /api/me/home → 200：角色名、能力数组、≤6 条样例（含通用样例
#         what-can-do 且 needsSecrets 合法）、workspace 为 null 或 {state,lastActiveAt}
#         且响应不含 containerId
#   S20-6 访问 /t/<test_user>/ 后 workspace.state 变为 running/starting，仍不泄露 containerId
#   S20-7 GET /api/me/secrets 仍只返回元数据（无 value 字段）
#   S20-8 清理临时测试用户（停用 + 删除，失败路径也 best-effort 执行）
#
# 不打印任何密码/凭据值；管理员密码只存在于远端 0700 暂存目录的 600 文件，用后 shred；
# 临时测试用户的初始/最终密码在 dev 机本地随机生成，不落日志、不进命令行。
#
# 用法：
#   scripts/dev/e2e-me-home.sh
#
# 可覆盖环境变量（与既有 E2E 一致）：
#   BASE_URL=http://198.51.100.20:18084   HOST=198.51.100.10
#   SUBDIR=hundred-artisans                             ADMIN_PW_FILE=~/.hundred-artisans-plan02-admin.pw
#   DEPLOY_TOOLS_DIR=<enterprise>/scripts/deploy
#
# 前置：
#   - dev 已部署含 GET /api/me/home 的 gateway 与 admin-ui；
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
STAGE="e2e-me-home-$(openssl rand -hex 4)"
STAGE_DIR="/tmp/$SUBDIR/$STAGE"
STAGE_REL="$SUBDIR/$STAGE"
STAGE_PENDING=0

# 时间戳 + 随机后缀：跨轮次唯一；临时测试用户本轮创建、结束时清理。
RUN_ID="e2e-me-home-$(date +%Y%m%d%H%M%S)-$(openssl rand -hex 3)"
TEST_USER="e2emh$(openssl rand -hex 4)"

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

cat > "$WORK/remote_me_home.sh" <<'REMOTE'
set -uo pipefail   # 用例互相独立：单个失败不中断，最后统一汇总
umask 077
# BASE_URL / STAGE_DIR / TEST_USER / ADMIN_PW_NAME 由本机生成的脚本头部提供（printf %q 注入）。
ADMIN_PW_FILE="$STAGE_DIR/$ADMIN_PW_NAME"
WORK="$(mktemp -d)"; chmod 700 "$WORK"
API_BODY="$WORK/body.json"
ADMIN_JAR="$WORK/admin.jar"
USER_JAR="$WORK/user.jar"
JAR="$ADMIN_JAR"
ADMIN_ID=""
USER_ID=""
ROLE_ID=""
ROLE_NAME=""
INIT_PW=""
FINAL_PW=""
USER_DELETED=0

get_pw() { tr -d '\r\n' < "$1"; }

# 顶层契约与字段形状检查（只读 JSON 文件，不打印凭据）。
home_shape_ok() { # <json-file> -> true when role/capabilities/workspace/samples are present and typed
  jq -r '
    (.role | type) == "object"
    and (.role.id | type) == "number"
    and (.role.name | type) == "string"
    and (.capabilities | type) == "object"
    and (.capabilities.skills | type) == "array"
    and (.capabilities.mcpServers | type) == "array"
    and (.capabilities.shell | type) == "boolean"
    and (.capabilities.webAccess | type) == "boolean"
    and has("workspace")
    and (.samples | type) == "array"
    and (.samples | length) <= 6
  ' "$1" 2>/dev/null || echo false
}

workspace_shape_ok() { # <json-file> -> true when workspace is null or exactly {state,lastActiveAt}
  jq -r '
    has("workspace")
    and (
      .workspace == null
      or (
        (.workspace | type) == "object"
        and ((.workspace | keys | sort) == ["lastActiveAt", "state"])
        and (.workspace.state as $s | (["absent", "created", "starting", "running", "stopped", "error"] | index($s)) != null)
        and (
          (.workspace.lastActiveAt == null)
          or ((.workspace.lastActiveAt | type) == "string")
        )
      )
    )
  ' "$1" 2>/dev/null || echo false
}

samples_valid_ok() { # <json-file> -> true when every sample has required fields and legal needsSecrets
  jq -r '
    def allowed: ["gitlab-pat", "gitlab-ssh-key", "oag-pat", "mail-authcode", "tencent-meeting-token", "deploy-env"];
    ([.samples[] | select(
      (type != "object")
      or ((.id | type) != "string") or ((.id | length) == 0)
      or ((.title | type) != "string") or ((.title | length) == 0)
      or ((.prompt | type) != "string") or ((.prompt | length) == 0)
      or ((.category | type) != "string") or ((.category | length) == 0)
      or ((.needsSecrets | type) != "array")
    )] | length) == 0
    and ([.samples[]
      | if type == "object" and (.needsSecrets | type) == "array"
        then .needsSecrets[]
        else empty
        end
    ] | map(select(type != "string" or (. as $k | (allowed | index($k)) == null))) | length) == 0
  ' "$1" 2>/dev/null || echo false
}

# 失败/中断路径的兜底清理：只操作本轮创建的临时测试用户，全部 best-effort。
cleanup() {
  JAR="$ADMIN_JAR"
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

# ---- S20-1 前置：依赖、串行锁、暂存目录、管理员登录与角色 ---------------------
echo "== [S20-1] 前置检查 =="
for bin in jq python3 curl flock openssl; do
  command -v "$bin" >/dev/null 2>&1 || {
    echo "FAIL S20 缺少命令：$bin"
    exit 1
  }
done
if [ "$(id -u)" != "0" ]; then
  echo "FAIL S20 需要 root 权限（请经 jump-run --sudo 执行）"
  exit 1
fi

# host 级 flock：串行本套件的并发实例；与既有套件之间仍需人工排队（它们不取本锁）。
LOCK_DIR="/run/hundred-artisans-e2e-me-home"
if [ -L "$LOCK_DIR" ]; then
  echo "FAIL S20 锁目录是符号链接：$LOCK_DIR"
  exit 1
fi
mkdir -p "$LOCK_DIR" || {
  echo "FAIL S20 无法创建锁目录：$LOCK_DIR"
  exit 1
}
chown root:root "$LOCK_DIR" 2>/dev/null || true
chmod 700 "$LOCK_DIR" 2>/dev/null || true
LOCK_FILE="$LOCK_DIR/me-home.lock"
if [ -L "$LOCK_FILE" ] || { [ -e "$LOCK_FILE" ] && [ ! -f "$LOCK_FILE" ]; }; then
  echo "FAIL S20 锁文件不可信：$LOCK_FILE"
  exit 1
fi
exec 9>>"$LOCK_FILE" || {
  echo "FAIL S20 无法打开锁文件：$LOCK_FILE"
  exit 1
}
if ! flock -w 60 9; then
  echo "FAIL S20 等待 $LOCK_FILE 超时（另一个 e2e-me-home 实例仍在运行）"
  exit 1
fi

case "$STAGE_DIR" in
  "/tmp/$SUBDIR"/e2e-me-home-*) ;;
  *)
    echo "FAIL S20 暂存目录路径不符合预期：$STAGE_DIR"
    exit 1
    ;;
esac
if [ -L "$STAGE_DIR" ] || [ ! -d "$STAGE_DIR" ]; then
  echo "FAIL S20 暂存目录不存在或是符号链接：$STAGE_DIR"
  exit 1
fi
if [ -L "$ADMIN_PW_FILE" ] || [ ! -f "$ADMIN_PW_FILE" ]; then
  echo "FAIL S20 管理员密码文件不存在或是符号链接：$ADMIN_PW_FILE"
  exit 1
fi
chmod 700 "$STAGE_DIR" 2>/dev/null || true

ADMIN_PW="$(get_pw "$ADMIN_PW_FILE")"
C=$(login admin "$ADMIN_PW" "$ADMIN_JAR")
have "$C" "200" S20 "管理员登录成功"
if [ "$C" != "200" ]; then
  echo
  summary
  exit 1
fi
ADMIN_ID=$(json_field "$API_BODY" user.id)
[ -n "$ADMIN_ID" ] && pass S20 "管理员 userId 可读（id=${ADMIN_ID}）" \
  || fail S20 "登录响应缺少 userId"

C=$(api GET /api/admin/roles)
have "$C" "200" S20 "角色列表可用"
ROLE_ID=$(jq -r '[.roles[] | select(.name == "开发")][0].id // empty' "$API_BODY" 2>/dev/null || true)
if [ -z "$ROLE_ID" ]; then
  ROLE_ID=$(jq -r '[.roles[] | select(.kind != "admin")][0].id // empty' "$API_BODY" 2>/dev/null || true)
  [ -n "$ROLE_ID" ] && echo "INFO [S20] 未找到「开发」角色，回退到首个非管理员角色 id=${ROLE_ID}"
fi
if [ -z "$ROLE_ID" ]; then
  fail S20 "没有可用的非管理员角色"
  echo
  summary
  exit 1
fi
ROLE_NAME=$(jq -r --argjson id "$ROLE_ID" '[.roles[] | select(.id == $id)][0].name // empty' "$API_BODY" 2>/dev/null || true)
[ -n "$ROLE_NAME" ] && pass S20 "已选测试角色（id=${ROLE_ID} name=${ROLE_NAME}）" \
  || fail S20 "角色名称为空"

# ---- S20-2 匿名访问首页接口 ----------------------------------------------------
echo "== [S20-2] 匿名访问 /api/me/home =="
C=$(curl -sS -o "$API_BODY" -w '%{http_code}' --max-time 30 "$BASE_URL/api/me/home" 2>/dev/null || true)
have "$C" "401" S20 "匿名 GET /api/me/home 返回 401"

# ---- S20-3 管理员首页契约 ------------------------------------------------------
echo "== [S20-3] 管理员首页契约 =="
C=$(api GET /api/me/home)
have "$C" "200" S20 "管理员 GET /api/me/home 返回 200"
ADMIN_HOME="$WORK/admin-home.json"
cp "$API_BODY" "$ADMIN_HOME"
have "$(home_shape_ok "$ADMIN_HOME")" "true" S20 "管理员响应 role/capabilities/workspace/samples 字段齐全"
have "$(workspace_shape_ok "$ADMIN_HOME")" "true" S20 "管理员响应 workspace 为 null 或 {state,lastActiveAt} 且无 containerId"
assert_not_contains "$(cat "$ADMIN_HOME")" "containerId" S20 "管理员响应不含 containerId"

# ---- S20-4 临时测试用户：创建、首登改密 ---------------------------------------
echo "== [S20-4] 创建临时测试用户 ${TEST_USER} =="
INIT_PW="Me$(openssl rand -hex 12)9"
FINAL_PW="${INIT_PW}x"
C=$(api POST /api/admin/users "$(jq -cn --arg u "$TEST_USER" --arg p "$INIT_PW" \
  --arg d "E2E 首页用户" --argjson r "$ROLE_ID" \
  '{username:$u,displayName:$d,password:$p,roleId:$r}')")
have "$C" "201" S20 "创建临时测试用户 ${TEST_USER}"
if [ "$C" != "201" ]; then
  echo
  summary
  exit 1
fi
USER_ID=$(json_field "$API_BODY" user.id)
[ -n "$USER_ID" ] && pass S20 "测试用户 id 可读（id=${USER_ID}）" \
  || { fail S20 "创建用户响应缺少 id"; echo; summary; exit 1; }

C=$(login "$TEST_USER" "$INIT_PW" "$USER_JAR")
have "$C" "200" S20 "测试用户首登成功"
have "$(json_field "$API_BODY" user.mustChangePassword)" "true" S20 "首登要求改密"
C=$(change_password "$INIT_PW" "$FINAL_PW" "$USER_JAR")
have "$C" "200" S20 "测试用户改密成功"
C=$(login "$TEST_USER" "$FINAL_PW" "$USER_JAR")
have "$C" "200" S20 "新密码重新登录成功"

# ---- S20-5 测试用户首页契约 ----------------------------------------------------
echo "== [S20-5] 测试用户首页契约 =="
C=$(api_jar "$USER_JAR" GET /api/me/home)
have "$C" "200" S20 "测试用户 GET /api/me/home 返回 200"
USER_HOME="$WORK/user-home-before.json"
cp "$API_BODY" "$USER_HOME"
have "$(home_shape_ok "$USER_HOME")" "true" S20 "测试用户响应 role/capabilities/workspace/samples 字段齐全"
have "$(json_field "$USER_HOME" role.id)" "$ROLE_ID" S20 "返回测试角色 id"
have "$(json_field "$USER_HOME" role.name)" "$ROLE_NAME" S20 "返回角色名「${ROLE_NAME}」"
have "$(jq -r '(.capabilities.skills | type) == "array" and (.capabilities.mcpServers | type) == "array"' "$USER_HOME" 2>/dev/null || echo false)" \
  "true" S20 "能力数组齐全（skills/mcpServers）"
have "$(jq -r '(.samples | type) == "array" and (.samples | length) >= 1 and (.samples | length) <= 6' "$USER_HOME" 2>/dev/null || echo false)" \
  "true" S20 "样例数量为 1..6（≤6）"
have "$(jq -r '[.samples[] | select(type == "object" and .id == "what-can-do")] | length' "$USER_HOME" 2>/dev/null || echo 0)" \
  "1" S20 "样例含通用样例 what-can-do"
have "$(samples_valid_ok "$USER_HOME")" "true" S20 "样例字段齐全且 needsSecrets 均为现有凭据 kind"
have "$(workspace_shape_ok "$USER_HOME")" "true" S20 "workspace 为 null 或 {state,lastActiveAt} 且无 containerId"
assert_not_contains "$(cat "$USER_HOME")" "containerId" S20 "测试用户响应不含 containerId"

# ---- S20-6 访问 /t/<test_user>/ 后工作区状态 -----------------------------------
echo "== [S20-6] 访问 /t/${TEST_USER}/ 后工作区状态 =="
C=$(curl -sS -o /dev/null -w '%{http_code}' -L --max-time 60 -b "$USER_JAR" -c "$USER_JAR" \
  "$BASE_URL/t/$TEST_USER/" 2>/dev/null || true)
echo "INFO [S20] 访问 /t/${TEST_USER}/ 返回 HTTP ${C:-000}（503 启动页或 200 均属正常，状态以 /api/me/home 为准）"
STATE=""
for _ in $(seq 1 60); do
  C=$(api_jar "$USER_JAR" GET /api/me/home)
  if [ "$C" = "200" ]; then
    STATE=$(json_field "$API_BODY" workspace.state)
    case "$STATE" in running|starting) break;; esac
  fi
  sleep 2
done
case "$STATE" in
  running|starting) pass S20 "访问 /t/${TEST_USER}/ 后 workspace.state=${STATE}";;
  *) fail S20 "访问 /t/${TEST_USER}/ 后 workspace.state 未变为 running/starting（实际=${STATE:-空}）";;
esac
USER_HOME_AFTER="$WORK/user-home-after.json"
cp "$API_BODY" "$USER_HOME_AFTER"
have "$(workspace_shape_ok "$USER_HOME_AFTER")" "true" S20 "工作区启动后 workspace 仍为 {state,lastActiveAt} 且无 containerId"
assert_not_contains "$(cat "$USER_HOME_AFTER")" "containerId" S20 "工作区启动后响应仍不含 containerId"

# ---- S20-7 /api/me/secrets 仅返回元数据 ----------------------------------------
echo "== [S20-7] /api/me/secrets 仅返回元数据 =="
C=$(api_jar "$USER_JAR" GET /api/me/secrets)
have "$C" "200" S20 "测试用户 GET /api/me/secrets 返回 200"
SECRETS_BODY="$WORK/secrets.json"
cp "$API_BODY" "$SECRETS_BODY"
have "$(jq -r '
  (.secrets | type) == "array" and (.secrets | length) > 0
  and ([.secrets[] | select(
    (type != "object")
    or (has("kind") | not)
    or (has("configured") | not)
    or (has("updatedAt") | not)
    or ((.kind | type) != "string")
    or ((.configured | type) != "boolean")
    or ((.updatedAt != null) and ((.updatedAt | type) != "string"))
  )] | length) == 0
  and ([.secrets[] | select(has("value"))] | length) == 0
  and ([.. | objects | keys[]? | select(. == "value")] | length) == 0
' "$SECRETS_BODY" 2>/dev/null || echo false)" "true" S20 "凭据响应仅含 kind/configured/updatedAt 元数据且无 value 字段"

# ---- S20-8 清理临时测试用户 ----------------------------------------------------
echo "== [S20-8] 清理临时测试用户 =="
JAR="$ADMIN_JAR"
C=$(api PATCH "/api/admin/users/$USER_ID" '{"status":"disabled"}')
have "$C" "200" S20 "清理：停用临时测试用户"
C=$(api DELETE "/api/admin/users/$USER_ID" "$(jq -cn --arg u "$TEST_USER" '{confirm:$u}')")
case "$C" in
  200|204)
    USER_DELETED=1
    pass S20 "清理：删除临时测试用户"
    ;;
  *) fail S20 "清理：删除临时测试用户失败（${C}）" ;;
esac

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
  printf 'TEST_USER=%q\n' "$TEST_USER"
  cat "$ROOT/scripts/dev/lib/e2e-remote-helpers.sh"
  printf '\n'
  cat "$WORK/remote_me_home.sh"
} > "$WORK/e2e-me-home.remote.sh"
chmod 700 "$WORK/e2e-me-home.remote.sh"
bash -n "$WORK/e2e-me-home.remote.sh" || {
  echo "FAIL: 生成的远端脚本语法错误" >&2
  exit 1
}
grep -q '^BASE_URL=.*http' "$WORK/e2e-me-home.remote.sh" || {
  echo "FAIL: 远端脚本缺少 BASE_URL" >&2
  exit 1
}
grep -q 'E2E_ALL_PASS' "$WORK/e2e-me-home.remote.sh" || {
  echo "FAIL: 远端脚本缺少成功标记" >&2
  exit 1
}

echo "== 在 $HOST 上执行用户首页 E2E（${BASE_URL}，run=${RUN_ID}） =="
OUT="$(remote_ok "$HOST" sudo "$WORK/e2e-me-home.remote.sh")" || true
printf '%s\n' "$OUT"
if ! printf '%s\n' "$OUT" | grep -q '^E2E_ALL_PASS$'; then
  echo "存在失败用例或前置不可用，见上方 FAIL 行。" >&2
  exit 1
fi
echo "用户首页用例全部通过（run=${RUN_ID}）。"
