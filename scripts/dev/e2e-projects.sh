#!/usr/bin/env bash
# e2e-projects.sh — 多项目与企业集成 E2E（P01–P10）。
#
# 与 e2e-user-scenarios.sh 一样：本机只做编排（生成远端脚本、经 JumpServer 上传/执行），
# 真正的 curl 断言在 dev 机（默认 34.192）上以 sudo 运行，走 36.241:18084 的真实链路。
#
# 覆盖场景：
#   P01 默认项目存在、管理员可见
#   P02 管理员创建项目 / 重名 409 / 非法名 400
#   P03 临时测试用户首登改密；非管理员创建项目 403；新用户自动加入默认项目
#   P04 成员添加 / 改角色 / 移除；非成员 404；member 写集成 403；最后 owner 不可降级/移除
#   P05 集成配置校验（config_incomplete / invalid_config）；审计不记录配置值
#   P06 GET 集成只读缓存、未探测系统 not_checked（页面加载不外呼）
#   P07 显式 probe 返回固定 URL 的连通性状态，GET 复用同一缓存
#   P08 能力就绪概览 200（只读数据库）
#   P09 owner/admin 显式供给检查 200，supply 四态，不返回 containerId/IP
#   P10 系统项目删除 409、confirm_mismatch 400、正常删除 204；清理测试用户与项目
#
# 不打印任何密码；管理员密码只存在于远端 0700 暂存目录的 600 文件，用后 shred；
# 临时测试用户的初始/最终密码在 dev 机本地随机生成，不落日志、不进命令行。
#
# 用法：
#   scripts/dev/e2e-projects.sh
#
# 可覆盖环境变量（与既有 E2E 一致）：
#   BASE_URL=http://198.51.100.20:18084   HOST=198.51.100.10
#   SUBDIR=hundred-artisans                             ADMIN_PW_FILE=~/.hundred-artisans-plan02-admin.pw
#   DEPLOY_TOOLS_DIR=<enterprise>/scripts/deploy
#
# 前置：
#   - dev 已部署 plan-02（plan-01 不受影响），管理员密码文件为完成首次改密后的密码；
#   - dev 至少有种子角色（优先「开发」，否则首个非管理员角色）；
#   - 本脚本与 e2e-user-scenarios.sh / e2e-tenant.sh / e2e-capability-matrix.sh 共用管理会话，
#     **不得并发**；请在既有套件结束后排队执行。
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
  # worktree 里 $ROOT/.. 是 .claude/worktrees；主检出在 git-common-dir（.git）的上一级。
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
STAGE="e2e-projects-$(openssl rand -hex 4)"
STAGE_DIR="/tmp/$SUBDIR/$STAGE"
STAGE_REL="$SUBDIR/$STAGE"
STAGE_PENDING=0

# 时间戳 + 随机后缀：跨轮次唯一，且满足项目名 1–50 字符限制。
RUN_ID="e2e-proj-$(date +%Y%m%d%H%M%S)-$(openssl rand -hex 3)"
PROJECT_NAME="$RUN_ID"
TEST_USER="e2eproj$(openssl rand -hex 4)"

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

cat > "$WORK/remote_projects.sh" <<'REMOTE'
set -uo pipefail   # 用例互相独立：单个失败不中断，最后统一汇总
ADMIN_PW_FILE="$STAGE_DIR/$ADMIN_PW_NAME"
WORK="$(mktemp -d)"; chmod 700 "$WORK"
API_BODY="$WORK/body.json"
ADMIN_JAR="$WORK/admin.jar"
USER_JAR="$WORK/user.jar"
JAR="$ADMIN_JAR"
ADMIN_ID=""
USER_ID=""
PROJECT_ID=""
DEFAULT_ID=""
ADMIN_PW=""
INIT_PW=""
FINAL_PW=""
PROJECT_DELETED=0
USER_DELETED=0

get_pw() { tr -d '\r\n' < "$1"; }

# 失败/中断路径的兜底清理：只操作本轮创建的项目与测试用户，全部 best-effort。
best_effort_delete_project() {
  [ -n "${PROJECT_ID:-}" ] || return 0
  [ "$PROJECT_DELETED" = "1" ] && return 0
  JAR="$ADMIN_JAR"
  api DELETE "/api/projects/$PROJECT_ID" \
    "$(jq -cn --arg n "$PROJECT_NAME" '{confirm:$n}')" >/dev/null 2>&1 || true
}

best_effort_delete_user() {
  [ -n "${USER_ID:-}" ] || return 0
  [ "$USER_DELETED" = "1" ] && return 0
  JAR="$ADMIN_JAR"
  api PATCH "/api/admin/users/$USER_ID" '{"status":"disabled"}' >/dev/null 2>&1 || true
  api DELETE "/api/admin/users/$USER_ID" \
    "$(jq -cn --arg u "$TEST_USER" '{confirm:$u}')" >/dev/null 2>&1 || true
}

cleanup() {
  best_effort_delete_project
  best_effort_delete_user
  rm -rf "$WORK"
  shred -u "$ADMIN_PW_FILE" 2>/dev/null || true
}
trap cleanup EXIT
chmod 600 "$ADMIN_PW_FILE" 2>/dev/null || true

# ---- P00 前置：依赖、并发预检与串行锁 -----------------------------------------
echo "== [P00] 前置检查 =="
for bin in jq python3 curl flock openssl pgrep; do
  command -v "$bin" >/dev/null 2>&1 || {
    echo "FAIL P00 缺少命令：$bin"
    exit 1
  }
done
if [ "$(id -u)" != "0" ]; then
  echo "FAIL P00 需要 root 权限（请经 jump-run --sudo 执行）"
  exit 1
fi

OTHERS="$(pgrep -af 'p02e2e|capmx' 2>/dev/null | awk -v me="$$" \
  '$1 != me && $0 !~ /pgrep/ && $0 !~ /capmx\.lock/ {print}' || true)"
if [ -n "$OTHERS" ]; then
  printf 'FAIL P00 检测到并发的 E2E 实例，拒绝启动：\n%s\n' "$OTHERS"
  echo "E2E_ABORT_CONCURRENT"
  exit 1
fi

# host 级 flock：串行本套件的并发实例；与既有套件之间仍需人工排队（它们不取本锁）。
LOCK_DIR="/run/hundred-artisans-e2e-projects"
if [ -L "$LOCK_DIR" ]; then
  echo "FAIL P00 锁目录是符号链接：$LOCK_DIR"
  exit 1
fi
mkdir -p "$LOCK_DIR" || {
  echo "FAIL P00 无法创建锁目录：$LOCK_DIR"
  exit 1
}
chown root:root "$LOCK_DIR" 2>/dev/null || true
chmod 700 "$LOCK_DIR" 2>/dev/null || true
LOCK_FILE="$LOCK_DIR/projects.lock"
if [ -L "$LOCK_FILE" ] || { [ -e "$LOCK_FILE" ] && [ ! -f "$LOCK_FILE" ]; }; then
  echo "FAIL P00 锁文件不可信：$LOCK_FILE"
  exit 1
fi
exec 9>>"$LOCK_FILE" || {
  echo "FAIL P00 无法打开锁文件：$LOCK_FILE"
  exit 1
}
if ! flock -w 60 9; then
  echo "FAIL P00 等待 $LOCK_FILE 超时（另一个 e2e-projects 实例仍在运行）"
  exit 1
fi

# 暂存目录由本机创建、经 JumpServer 上传；root 读取密码前先确认路径与文件类型。
case "$STAGE_DIR" in
  "/tmp/$SUBDIR"/e2e-projects-*) ;;
  *)
    echo "FAIL P00 暂存目录路径不符合预期：$STAGE_DIR"
    exit 1
    ;;
esac
if [ -L "$STAGE_DIR" ] || [ ! -d "$STAGE_DIR" ]; then
  echo "FAIL P00 暂存目录不存在或是符号链接：$STAGE_DIR"
  exit 1
fi
if [ -L "$ADMIN_PW_FILE" ] || [ ! -f "$ADMIN_PW_FILE" ]; then
  echo "FAIL P00 管理员密码文件不存在或是符号链接：$ADMIN_PW_FILE"
  exit 1
fi
chmod 700 "$STAGE_DIR" 2>/dev/null || true
chmod 600 "$ADMIN_PW_FILE" 2>/dev/null || true

# ---- P00 管理员登录与角色 ------------------------------------------------------
ADMIN_PW="$(get_pw "$ADMIN_PW_FILE")"
C=$(login admin "$ADMIN_PW" "$ADMIN_JAR")
have "$C" "200" P00 "管理员登录成功"
if [ "$C" != "200" ]; then
  echo
  echo "SUMMARY total=$N_TOTAL pass=$N_PASS fails=$N_FAIL"
  exit 1
fi
ADMIN_ID=$(json_field "$API_BODY" user.id)
[ -n "$ADMIN_ID" ] && pass P00 "管理员 userId 可读（id=${ADMIN_ID}）" \
  || fail P00 "登录响应缺少 userId"
CSRF_ADMIN="$(csrf_token "$ADMIN_JAR")"
[ -n "$CSRF_ADMIN" ] && pass P00 "登录后下发 CSRF token" || fail P00 "缺少 CSRF token"

C=$(api GET /api/admin/roles)
have "$C" "200" P00 "角色列表可用"
ROLE_ID=$(jq -r '[.roles[] | select(.name == "开发")][0].id // empty' "$API_BODY" 2>/dev/null || true)
if [ -z "$ROLE_ID" ]; then
  ROLE_ID=$(jq -r '[.roles[] | select(.kind != "admin")][0].id // empty' "$API_BODY" 2>/dev/null || true)
  [ -n "$ROLE_ID" ] && echo "INFO [P00] 未找到「开发」角色，回退到首个非管理员角色 id=${ROLE_ID}"
fi
if [ -z "$ROLE_ID" ]; then
  fail P00 "没有可用的非管理员角色"
  echo
  echo "SUMMARY total=$N_TOTAL pass=$N_PASS fails=$N_FAIL"
  exit 1
fi

# ---- P01 默认项目 --------------------------------------------------------------
echo "== [P01] 默认项目 =="
C=$(api GET /api/projects)
have "$C" "200" P01 "项目列表可用"
DEFAULT_ID=$(jq -r '[.projects[] | select(.isSystem == true)][0].id // empty' "$API_BODY")
DEFAULT_NAME=$(jq -r --argjson id "${DEFAULT_ID:-0}" \
  '[.projects[] | select(.id == $id)][0].name // empty' "$API_BODY")
have "$DEFAULT_NAME" "默认项目" P01 "系统默认项目存在"
[ -n "$DEFAULT_ID" ] || {
  fail P01 "默认项目 id 不可读"
  echo
  echo "SUMMARY total=$N_TOTAL pass=$N_PASS fails=$N_FAIL"
  exit 1
}
have "$(jq -r --argjson id "$DEFAULT_ID" \
  '[.projects[] | select(.id == $id)][0].accessRole // empty' "$API_BODY")" \
  "admin" P01 "管理员在默认项目的身份为 admin"

# ---- P02 创建项目：成功 / 重名 / 非法名 ---------------------------------------
echo "== [P02] 创建项目 =="
CREATE_BODY=$(jq -cn --arg n "$PROJECT_NAME" --arg d "E2E 临时项目（自动清理）" \
  '{name:$n,description:$d}')
C=$(api POST /api/projects "$CREATE_BODY")
have "$C" "201" P02 "管理员创建项目"
PROJECT_ID=$(json_field "$API_BODY" project.id)
[ -n "$PROJECT_ID" ] && pass P02 "新项目 id 可读（id=${PROJECT_ID}）" \
  || { fail P02 "创建响应缺少项目 id"; echo; echo "SUMMARY total=$N_TOTAL pass=$N_PASS fails=$N_FAIL"; exit 1; }
have "$(json_field "$API_BODY" project.isSystem)" "false" P02 "新项目不是系统项目"
have "$(json_field "$API_BODY" project.accessRole)" "admin" P02 "创建者为项目 admin"

C=$(api POST /api/projects "$CREATE_BODY")
have "$C" "409" P02 "重名创建被拒"
have "$(json_field "$API_BODY" error)" "name_taken" P02 "重名错误码 name_taken"

C=$(api POST /api/projects '{"name":"   "}')
have "$C" "400" P02 "空白项目名被拒"
have "$(json_field "$API_BODY" error)" "invalid_name" P02 "空白名错误码 invalid_name"

LONG_NAME="$(printf 'x%.0s' {1..51})"
C=$(api POST /api/projects "$(jq -cn --arg n "$LONG_NAME" '{name:$n}')")
have "$C" "400" P02 "超长项目名被拒"
have "$(json_field "$API_BODY" error)" "invalid_name" P02 "超长名错误码 invalid_name"

# ---- P03 临时测试用户：首登改密、非管理员边界、默认项目自动入组 ----------------
echo "== [P03] 临时测试用户与首登 =="
INIT_PW="Pe$(openssl rand -hex 12)9"
FINAL_PW="${INIT_PW}x"
C=$(api POST /api/admin/users "$(jq -cn --arg u "$TEST_USER" --arg p "$INIT_PW" \
  --argjson r "$ROLE_ID" '{username:$u,displayName:"E2E 项目用户",password:$p,roleId:$r}')")
have "$C" "201" P03 "创建临时测试用户"
if [ "$C" != "201" ]; then
  echo
  echo "SUMMARY total=$N_TOTAL pass=$N_PASS fails=$N_FAIL"
  exit 1
fi
USER_ID=$(json_field "$API_BODY" user.id)
[ -n "$USER_ID" ] && pass P03 "测试用户 id 可读（id=${USER_ID}）" \
  || { fail P03 "创建用户响应缺少 id"; echo; echo "SUMMARY total=$N_TOTAL pass=$N_PASS fails=$N_FAIL"; exit 1; }

C=$(login "$TEST_USER" "$INIT_PW" "$USER_JAR")
have "$C" "200" P03 "测试用户首登成功"
have "$(json_field "$API_BODY" user.mustChangePassword)" "true" P03 "首登要求改密"
C=$(change_password "$INIT_PW" "$FINAL_PW" "$USER_JAR")
have "$C" "200" P03 "测试用户改密成功"
C=$(login "$TEST_USER" "$FINAL_PW" "$USER_JAR")
have "$C" "200" P03 "新密码重新登录成功"

C=$(api_jar "$USER_JAR" POST /api/projects "$(jq -cn --arg n "${PROJECT_NAME}-u" '{name:$n}')")
have "$C" "403" P03 "非管理员创建项目被拒"
have "$(json_field "$API_BODY" error)" "forbidden" P03 "非管理员创建错误码 forbidden"

C=$(api_jar "$USER_JAR" GET /api/projects)
have "$C" "200" P03 "测试用户项目列表可用"
have "$(jq -r --argjson id "$DEFAULT_ID" \
  '[.projects[] | select(.id == $id)][0].accessRole // empty' "$API_BODY")" \
  "member" P03 "新用户自动加入默认项目（member）"
C=$(api_jar "$USER_JAR" GET "/api/projects/$DEFAULT_ID")
have "$C" "200" P03 "成员可读默认项目详情"

# ---- P04 成员管理与边界 --------------------------------------------------------
echo "== [P04] 成员管理与权限边界 =="
C=$(api GET "/api/projects/$PROJECT_ID/members")
have "$C" "200" P04 "成员列表可用"
have "$(jq -r --argjson id "$ADMIN_ID" \
  '.members[] | select(.userId == $id) | .role' "$API_BODY")" \
  "owner" P04 "创建者自动成为 owner"

C=$(api POST "/api/projects/$PROJECT_ID/members" \
  "$(jq -cn --argjson u "$USER_ID" '{userId:$u,role:"member"}')")
have "$C" "201" P04 "添加测试用户为 member"
have "$(json_field "$API_BODY" member.role)" "member" P04 "新成员角色为 member"

C=$(api POST "/api/projects/$PROJECT_ID/members" \
  "$(jq -cn --argjson u "$USER_ID" '{userId:$u,role:"member"}')")
have "$C" "409" P04 "重复添加成员被拒"
have "$(json_field "$API_BODY" error)" "member_exists" P04 "重复添加错误码 member_exists"

C=$(api POST "/api/projects/$PROJECT_ID/members" '{"userId":987654321,"role":"member"}')
have "$C" "400" P04 "不存在的用户被拒"
have "$(json_field "$API_BODY" error)" "invalid_user" P04 "不存在用户错误码 invalid_user"

C=$(api_jar "$USER_JAR" GET "/api/projects/$PROJECT_ID")
have "$C" "200" P04 "成员可读项目详情"
have "$(json_field "$API_BODY" project.accessRole)" "member" P04 "测试用户项目身份为 member"
C=$(api_jar "$USER_JAR" GET "/api/projects/$PROJECT_ID/members")
have "$C" "200" P04 "成员可读成员列表"
C=$(api_jar "$USER_JAR" GET "/api/projects/$PROJECT_ID/integrations")
have "$C" "200" P04 "成员可读集成状态"
have "$(jq -r '.integrations[] | select(.key == "gitlab") | (.teamCredential == null)' "$API_BODY")" \
  "true" P04 "member 看不到团队凭据聚合"

C=$(api_jar "$USER_JAR" PUT "/api/projects/$PROJECT_ID/integrations/gitlab" \
  '{"enabled":true,"config":{"groupPath":"enterprise/hundred-artisans"}}')
have "$C" "403" P04 "member 写集成配置被拒"
have "$(json_field "$API_BODY" error)" "forbidden" P04 "member 写集成错误码 forbidden"
C=$(api_jar "$USER_JAR" POST "/api/projects/$PROJECT_ID/integrations/tencent-docs/probe")
have "$C" "403" P04 "member 显式探测被拒"
C=$(api_jar "$USER_JAR" POST "/api/projects/$PROJECT_ID/capability-readiness/check")
have "$C" "403" P04 "member 供给检查被拒"
C=$(api_jar "$USER_JAR" GET "/api/projects/$PROJECT_ID/capability-readiness")
have "$C" "200" P04 "member 可读能力就绪概览"

C=$(api PATCH "/api/projects/$PROJECT_ID/members/$USER_ID" '{"role":"owner"}')
have "$C" "200" P04 "管理员把测试用户改为 owner"
have "$(json_field "$API_BODY" member.role)" "owner" P04 "测试用户项目角色变为 owner"
C=$(api_jar "$USER_JAR" GET "/api/projects/$PROJECT_ID/integrations")
have "$C" "200" P04 "owner 可读集成状态"
have "$(jq -r '.integrations[] | select(.key == "gitlab") | .teamCredential.activeMembers // empty' "$API_BODY")" \
  "2" P04 "owner 可见团队凭据覆盖人数（2）"
C=$(api_jar "$USER_JAR" PUT "/api/projects/$PROJECT_ID/integrations/tencent-docs" \
  '{"enabled":true,"config":{}}')
have "$C" "200" P04 "owner 可写集成配置"

C=$(api PATCH "/api/projects/$PROJECT_ID/members/$USER_ID" '{"role":"member"}')
have "$C" "200" P04 "管理员把测试用户降回 member"
C=$(api DELETE "/api/projects/$PROJECT_ID/members/$USER_ID")
have "$C" "204" P04 "管理员移除项目成员"
C=$(api_jar "$USER_JAR" GET "/api/projects/$PROJECT_ID")
have "$C" "404" P04 "非成员访问项目详情返回 404"
have "$(json_field "$API_BODY" error)" "not_found" P04 "非成员错误码 not_found"
C=$(api_jar "$USER_JAR" GET "/api/projects/$PROJECT_ID/members")
have "$C" "404" P04 "非成员访问成员列表返回 404"

C=$(api PATCH "/api/projects/$PROJECT_ID/members/$ADMIN_ID" '{"role":"member"}')
have "$C" "409" P04 "最后一名 owner 不可降级"
have "$(json_field "$API_BODY" error)" "last_owner" P04 "最后 owner 降级错误码 last_owner"
C=$(api DELETE "/api/projects/$PROJECT_ID/members/$ADMIN_ID")
have "$C" "409" P04 "最后一名 owner 不可移除"
have "$(json_field "$API_BODY" error)" "last_owner" P04 "最后 owner 移除错误码 last_owner"

# ---- P05 集成配置校验与审计 ----------------------------------------------------
echo "== [P05] 集成配置校验 =="
C=$(api PUT "/api/projects/$PROJECT_ID/integrations/gitlab" '{"enabled":true,"config":{}}')
have "$C" "400" P05 "启用但缺必填配置被拒"
have "$(json_field "$API_BODY" error)" "config_incomplete" P05 "缺必填错误码 config_incomplete"

C=$(api PUT "/api/projects/$PROJECT_ID/integrations/gitlab" \
  '{"enabled":true,"config":{"groupPath":"bad path"}}')
have "$C" "400" P05 "非法 groupPath 被拒"
have "$(json_field "$API_BODY" error)" "invalid_config" P05 "非法格式错误码 invalid_config"

C=$(api PUT "/api/projects/$PROJECT_ID/integrations/gitlab" \
  '{"enabled":true,"config":{"token":"x"}}')
have "$C" "400" P05 "敏感/未知配置字段被拒"
have "$(json_field "$API_BODY" error)" "invalid_config" P05 "敏感字段错误码 invalid_config"

C=$(api PUT "/api/projects/$PROJECT_ID/integrations/gitlab" \
  '{"enabled":true,"config":{"groupPath":"enterprise/hundred-artisans"}}')
have "$C" "200" P05 "合法集成配置保存成功"
have "$(json_field "$API_BODY" integration.enabled)" "true" P05 "集成已启用"
have "$(jq -r '.integration.missingConfig | length' "$API_BODY")" "0" P05 "无缺失配置字段"

C=$(api GET '/api/admin/audit?kind=project.integration.update&limit=50')
have "$C" "200" P05 "审计按 kind 查询可用"
assert_contains "$(cat "$API_BODY")" "project.integration.update" P05 "审计记录集成更新事件"
assert_not_contains "$(cat "$API_BODY")" "enterprise/hundred-artisans" P05 "审计不记录集成配置值"

# ---- P06 GET 集成不外呼 --------------------------------------------------------
echo "== [P06] GET 集成只读缓存 =="
C=$(api GET "/api/projects/$PROJECT_ID/integrations")
have "$C" "200" P06 "集成状态列表可用"
have "$(jq -r '[.integrations[].key] | join(",")' "$API_BODY")" \
  "gitlab,oag,jenkins,mail,tencent-meeting,tencent-docs,enterprise-ops" P06 "固定 7 个系统且顺序稳定"
for key in oag tencent-docs tencent-meeting; do
  have "$(jq -r --arg k "$key" '.integrations[] | select(.key == $k) | .probe.state' "$API_BODY")" \
    "not_checked" P06 "${key} 未探测（GET 不外呼）"
  have "$(jq -r --arg k "$key" '.integrations[] | select(.key == $k) | (.probe.checkedAt == null)' "$API_BODY")" \
    "true" P06 "${key} checkedAt 为空"
done

# ---- P07 显式探测 --------------------------------------------------------------
echo "== [P07] 显式端点探测 =="
C=$(api POST "/api/projects/$PROJECT_ID/integrations/tencent-docs/probe")
have "$C" "200" P07 "显式探测接口可用"
PROBE_STATE=$(json_field "$API_BODY" probe.state)
case "$PROBE_STATE" in
  ok|http_error|timeout|unreachable) pass P07 "探测返回固定状态（${PROBE_STATE}）" ;;
  *) fail P07 "探测状态异常（实际=${PROBE_STATE}）" ;;
esac
[ -n "$(json_field "$API_BODY" probe.checkedAt)" ] \
  && pass P07 "探测结果带 checkedAt" || fail P07 "探测结果缺少 checkedAt"
C=$(api GET "/api/projects/$PROJECT_ID/integrations")
have "$C" "200" P07 "探测后集成列表可用"
have "$(jq -r '.integrations[] | select(.key == "tencent-docs") | .probe.state' "$API_BODY")" \
  "$PROBE_STATE" P07 "GET 复用同一探测缓存"

# ---- P08 能力就绪概览 ----------------------------------------------------------
echo "== [P08] 能力就绪概览 =="
C=$(api GET "/api/projects/$PROJECT_ID/capability-readiness")
have "$C" "200" P08 "能力就绪概览可用"
have "$(json_field "$API_BODY" readiness.projectId)" "$PROJECT_ID" P08 "概览返回项目 id"
MEMBERS=$(jq -r '.readiness.memberCount // 0' "$API_BODY")
[ "${MEMBERS:-0}" -ge 1 ] && pass P08 "概览成员数 >= 1（${MEMBERS}）" \
  || fail P08 "概览成员数异常（${MEMBERS}）"
TENANTS_AVAILABLE=$(json_field "$API_BODY" readiness.tenantsAvailable)
case "$TENANTS_AVAILABLE" in
  true|false) pass P08 "tenantsAvailable 为布尔值（${TENANTS_AVAILABLE}）" ;;
  *) fail P08 "tenantsAvailable 缺失或非布尔值" ;;
esac

# ---- P09 显式供给检查 ----------------------------------------------------------
echo "== [P09] 显式供给检查 =="
C=$(api POST "/api/projects/$PROJECT_ID/capability-readiness/check")
have "$C" "200" P09 "owner/admin 显式供给检查可用"
CHECK_BODY="$(cat "$API_BODY")"
assert_not_contains "$CHECK_BODY" "containerId" P09 "不返回 containerId"
assert_not_contains "$CHECK_BODY" "container_id" P09 "不返回 container_id"
assert_not_contains "$CHECK_BODY" "ipAddress" P09 "不返回 ipAddress"
assert_not_contains "$CHECK_BODY" "containerIP" P09 "不返回 containerIP"
BAD_SUPPLY=$(jq -r '[.check.members[].supply] |
  map(select(. != "supplied" and . != "stale" and . != "not_running" and . != "unknown")) | length' \
  "$API_BODY")
have "$BAD_SUPPLY" "0" P09 "member supply 仅为四态"
CHECK_MEMBERS=$(jq -r '.check.members | length' "$API_BODY")
[ "${CHECK_MEMBERS:-0}" -ge 1 ] && pass P09 "检查覆盖 >= 1 名成员（${CHECK_MEMBERS}）" \
  || fail P09 "检查成员为空"
have "$(json_field "$API_BODY" check.truncated)" "false" P09 "小项目未被截断"

# ---- P10 删除与清理 ------------------------------------------------------------
echo "== [P10] 删除与清理 =="
C=$(api DELETE "/api/projects/$DEFAULT_ID" \
  "$(jq -cn --arg n "$DEFAULT_NAME" '{confirm:$n}')")
have "$C" "409" P10 "系统默认项目不可删除"
have "$(json_field "$API_BODY" error)" "system_project" P10 "系统项目错误码 system_project"

C=$(api DELETE "/api/projects/$PROJECT_ID" '{"confirm":"wrong-name"}')
have "$C" "400" P10 "确认名不符时拒绝删除"
have "$(json_field "$API_BODY" error)" "confirm_mismatch" P10 "确认错误码 confirm_mismatch"

C=$(api DELETE "/api/projects/$PROJECT_ID" \
  "$(jq -cn --arg n "$PROJECT_NAME" '{confirm:$n}')")
have "$C" "204" P10 "E2E 项目删除成功"
PROJECT_DELETED=1
C=$(api GET "/api/projects/$PROJECT_ID")
have "$C" "404" P10 "删除后项目不可访问"

C=$(api PATCH "/api/admin/users/$USER_ID" '{"status":"disabled"}')
have "$C" "200" P10 "停用测试用户（清理）"
C=$(api DELETE "/api/admin/users/$USER_ID" \
  "$(jq -cn --arg u "$TEST_USER" '{confirm:$u}')")
have "$C" "204" P10 "删除测试用户（清理）"
USER_DELETED=1
C=$(api GET /api/admin/users)
have "$C" "200" P10 "用户列表可复查"
have "$(jq -r --arg u "$TEST_USER" '[.users[] | select(.username == $u)] | length' "$API_BODY")" \
  "0" P10 "测试用户已清理"

echo
printf 'SUMMARY total=%s pass=%s fails=%s\n' "$N_TOTAL" "$N_PASS" "$N_FAIL"
if [ "$N_FAIL" -eq 0 ]; then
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
  printf 'PROJECT_NAME=%q\n' "$PROJECT_NAME"
  printf 'TEST_USER=%q\n' "$TEST_USER"
  cat "$ROOT/scripts/dev/lib/e2e-remote-helpers.sh"
  printf '\n'
  cat "$WORK/remote_projects.sh"
} > "$WORK/e2e-projects.remote.sh"
chmod 700 "$WORK/e2e-projects.remote.sh"
bash -n "$WORK/e2e-projects.remote.sh" || {
  echo "FAIL: 生成的远端脚本语法错误" >&2
  exit 1
}
grep -q '^BASE_URL=.*http' "$WORK/e2e-projects.remote.sh" || {
  echo "FAIL: 远端脚本缺少 BASE_URL" >&2
  exit 1
}
grep -q 'E2E_ALL_PASS' "$WORK/e2e-projects.remote.sh" || {
  echo "FAIL: 远端脚本缺少成功标记" >&2
  exit 1
}

echo "== 在 $HOST 上执行多项目与企业集成 E2E（${BASE_URL}，run=${RUN_ID}） =="
OUT="$(remote_ok "$HOST" sudo "$WORK/e2e-projects.remote.sh")" || true
printf '%s\n' "$OUT"
if ! printf '%s\n' "$OUT" | grep -q '^E2E_ALL_PASS$'; then
  echo "存在失败用例或前置不可用，见上方 FAIL 行。" >&2
  exit 1
fi
echo "多项目与企业集成用例全部通过（run=${RUN_ID}）。"
