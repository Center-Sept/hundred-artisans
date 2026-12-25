#!/usr/bin/env bash
# e2e-kb.sh — 公共知识库 E2E（K01–K06、K03b/K03c）。
#
# 与 e2e-context.sh / e2e-user-scenarios.sh 一样：本机只做编排（生成远端脚本、经
# JumpServer 上传/执行），真正的 curl 断言在 dev 机（默认 34.192）上以 sudo 运行，
# 走 36.241:18084 的真实链路。
#
# 覆盖场景：
#   K01 管理员建租户文章→普通成员可搜索/阅读
#   K02 项目文章：非成员列表 404、详情 404
#   K03 项目写权限：成员改/建 403，owner 建/改成功
#   K03b 群组文章：下级成员可读不可写（403），祖先 manager 可建可改，无关用户 404
#   K03c 用户文章：仅本人与管理员可见，他人列表/详情 404
#   K04 中文搜索命中；归档后普通用户列表/详情不可见，管理员管理视图可见
#   K05 含 <script>/javascript: 的正文渲染后被清除，Markdown 加粗保留
#   K06 导入器：dry-run 不落库；幂等重导跳过；敏感文件拦截且报告不含命中值
#
# 不打印任何密码；管理员密码只存在于远端 0700 暂存目录的 600 文件，用后 shred；
# 临时用户密码在 dev 机本地随机生成，不落日志、不进命令行。
#
# 用法：
#   scripts/dev/e2e-kb.sh
#
# 可覆盖环境变量（与既有 E2E 一致）：
#   BASE_URL=http://198.51.100.20:18084   HOST=198.51.100.10
#   SUBDIR=hundred-artisans                             ADMIN_PW_FILE=~/.hundred-artisans-plan02-admin.pw
#   CONTAINER=hundred-artisans-plan02-gateway      DEPLOY_TOOLS_DIR=<enterprise>/scripts/deploy
#
# 前置：
#   - dev 已部署含迁移 012 与 K3 导入器（`/app/dist/cli/kb.js`）的 gateway 镜像；
#   - 管理员密码文件为完成首次改密后的密码；dev 至少有种子角色（优先「开发」）；
#   - 本脚本与 e2e-user-scenarios.sh / e2e-projects.sh / e2e-context.sh /
#     e2e-tenant.sh / e2e-capability-matrix.sh **不得并发**，请在既有套件结束后排队执行。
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
STAGE="e2e-kb-$(openssl rand -hex 4)"
STAGE_DIR="/tmp/$SUBDIR/$STAGE"
STAGE_REL="$SUBDIR/$STAGE"
STAGE_PENDING=0

# 时间戳 + 随机后缀：跨轮次唯一；用作文档 marker 与项目/单元名的一部分。
RUN_ID="e2e-kb-$(date +%Y%m%d%H%M%S)-$(openssl rand -hex 3)"
PROJECT_NAME="E2E-KB-$RUN_ID"
UNIT_PARENT_NAME="E2E-KB-父-$RUN_ID"
UNIT_CHILD_NAME="E2E-KB-子-$RUN_ID"
USER_A="e2eka$(openssl rand -hex 3)"
USER_B="e2ekb$(openssl rand -hex 3)"
USER_C="e2ekc$(openssl rand -hex 3)"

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

cat > "$WORK/remote_kb.sh" <<'REMOTE'
set -uo pipefail   # 用例互相独立：单个失败不中断，最后统一汇总
ADMIN_PW_FILE="$STAGE_DIR/$ADMIN_PW_NAME"
WORK="$(mktemp -d)"; chmod 700 "$WORK"
API_BODY="$WORK/body.json"
ADMIN_JAR="$WORK/admin.jar"
A_JAR="$WORK/user-a.jar"
B_JAR="$WORK/user-b.jar"
C_JAR="$WORK/user-c.jar"
JAR="$ADMIN_JAR"
ROLE_ID=""
A_ID=""
B_ID=""
C_ID=""
PROJECT_ID=""
PROJECT_CREATED=0
UNIT_PARENT=""
UNIT_CHILD=""
MEMBERSHIP_A=""
MEMBERSHIP_B=""
TENANT_ID=""
XSS_ID=""
PROJ_ART_ID=""
GROUP_ART_ID=""
USER_ART_ID=""
IMPORT_ART_ID=""
ARTICLES=""
USERS_DELETED=0
IMPORT_DIR="/tmp/kb-e2e-${RUN_ID}"

get_pw() { tr -d '\r\n' < "$1"; }

# 失败/中断路径的兜底清理：只操作本轮创建的文章/项目/组织/用户，全部 best-effort。
cleanup() {
  JAR="$ADMIN_JAR"
  for id in $ARTICLES; do
    [ -n "$id" ] && api POST "/api/kb/articles/$id/archive" >/dev/null 2>&1 || true
  done
  [ -n "$MEMBERSHIP_A" ] && api POST "/api/org/memberships/$MEMBERSHIP_A/end" >/dev/null 2>&1 || true
  [ -n "$MEMBERSHIP_B" ] && api POST "/api/org/memberships/$MEMBERSHIP_B/end" >/dev/null 2>&1 || true
  [ -n "$UNIT_CHILD" ] && api POST "/api/org/units/$UNIT_CHILD/archive" >/dev/null 2>&1 || true
  [ -n "$UNIT_PARENT" ] && api POST "/api/org/units/$UNIT_PARENT/archive" >/dev/null 2>&1 || true
  if [ "$PROJECT_CREATED" = "1" ] && [ -n "$PROJECT_ID" ]; then
    api DELETE "/api/projects/$PROJECT_ID" \
      "$(jq -cn --arg n "$PROJECT_NAME" '{confirm:$n}')" >/dev/null 2>&1 || true
  fi
  if [ "$USERS_DELETED" != "1" ]; then
    delete_user() { # <id> <username>
      [ -n "$1" ] || return 0
      api PATCH "/api/admin/users/$1" '{"status":"disabled"}' >/dev/null 2>&1 || true
      api DELETE "/api/admin/users/$1" \
        "$(jq -cn --arg u "$2" '{confirm:$u}')" >/dev/null 2>&1 || true
    }
    delete_user "$A_ID" "$USER_A"
    delete_user "$B_ID" "$USER_B"
    delete_user "$C_ID" "$USER_C"
  fi
  docker exec "$CONTAINER" rm -rf "$IMPORT_DIR" >/dev/null 2>&1 || true
  rm -rf "$WORK"
  shred -u "$ADMIN_PW_FILE" 2>/dev/null || true
}
trap cleanup EXIT
chmod 600 "$ADMIN_PW_FILE" 2>/dev/null || true

# ---- K00 前置：依赖、并发预检、串行锁、管理员登录 ------------------------------
echo "== [K00] 前置检查 =="
for bin in jq python3 curl flock openssl docker; do
  command -v "$bin" >/dev/null 2>&1 || {
    echo "FAIL K00 缺少命令：$bin"
    exit 1
  }
done
if [ "$(id -u)" != "0" ]; then
  echo "FAIL K00 需要 root 权限（请经 jump-run --sudo 执行）"
  exit 1
fi

LOCK_DIR="/run/hundred-artisans-e2e-kb"
if [ -L "$LOCK_DIR" ]; then
  echo "FAIL K00 锁目录是符号链接：$LOCK_DIR"
  exit 1
fi
mkdir -p "$LOCK_DIR" || {
  echo "FAIL K00 无法创建锁目录：$LOCK_DIR"
  exit 1
}
chown root:root "$LOCK_DIR" 2>/dev/null || true
chmod 700 "$LOCK_DIR" 2>/dev/null || true
LOCK_FILE="$LOCK_DIR/kb.lock"
if [ -L "$LOCK_FILE" ] || { [ -e "$LOCK_FILE" ] && [ ! -f "$LOCK_FILE" ]; }; then
  echo "FAIL K00 锁文件不可信：$LOCK_FILE"
  exit 1
fi
exec 9>>"$LOCK_FILE" || {
  echo "FAIL K00 无法打开锁文件：$LOCK_FILE"
  exit 1
}
if ! flock -w 60 9; then
  echo "FAIL K00 等待 $LOCK_FILE 超时（另一个 e2e-kb 实例仍在运行）"
  exit 1
fi

case "$STAGE_DIR" in
  "/tmp/$SUBDIR"/e2e-kb-*) ;;
  *)
    echo "FAIL K00 暂存目录路径不符合预期：$STAGE_DIR"
    exit 1
    ;;
esac
if [ -L "$STAGE_DIR" ] || [ ! -d "$STAGE_DIR" ]; then
  echo "FAIL K00 暂存目录不存在或是符号链接：$STAGE_DIR"
  exit 1
fi
if [ -L "$ADMIN_PW_FILE" ] || [ ! -f "$ADMIN_PW_FILE" ]; then
  echo "FAIL K00 管理员密码文件不存在或是符号链接：$ADMIN_PW_FILE"
  exit 1
fi
chmod 700 "$STAGE_DIR" 2>/dev/null || true
chmod 600 "$ADMIN_PW_FILE" 2>/dev/null || true

ADMIN_PW="$(get_pw "$ADMIN_PW_FILE")"
C=$(login admin "$ADMIN_PW" "$ADMIN_JAR")
have "$C" "200" K00 "管理员登录成功"
if [ "$C" != "200" ]; then
  echo
  summary
  exit 1
fi

C=$(api GET /api/admin/roles)
have "$C" "200" K00 "角色列表可用"
ROLE_ID=$(jq -r '[.roles[] | select(.name == "开发")][0].id // empty' "$API_BODY" 2>/dev/null || true)
if [ -z "$ROLE_ID" ]; then
  ROLE_ID=$(jq -r '[.roles[] | select(.kind != "admin")][0].id // empty' "$API_BODY" 2>/dev/null || true)
  [ -n "$ROLE_ID" ] && echo "INFO [K00] 未找到「开发」角色，回退到首个非管理员角色 id=${ROLE_ID}"
fi
if [ -z "$ROLE_ID" ]; then
  fail K00 "没有可用的非管理员角色"
  echo
  summary
  exit 1
fi

# 迁移 012 与 K3 导入器必须已随镜像上线，否则后面的用例没有意义。
C=$(api GET "/api/kb/articles?limit=1")
have "$C" "200" K00 "知识库列表接口可用（迁移 012 已应用）"
if ! docker exec "$CONTAINER" test -f /app/dist/cli/kb.js; then
  fail K00 "容器内缺少 /app/dist/cli/kb.js（K3 导入器未随镜像发布）"
  echo
  summary
  exit 1
fi
pass K00 "容器内存在 K3 导入器"

# ---- K00b 临时用户：成员 A、负责人 B、无关用户 C -------------------------------
echo "== [K00b] 临时测试用户与首登 =="
CREATED_UID=""
create_user() { # <username> <display> <jar> -> CREATED_UID / 返回值
  local username="$1" display="$2" jar="$3" init final uid
  CREATED_UID=""
  init="Pe$(openssl rand -hex 12)9"
  final="${init}x"
  C=$(api POST /api/admin/users "$(jq -cn --arg u "$username" --arg p "$init" \
    --argjson r "$ROLE_ID" --arg d "$display" \
    '{username:$u,displayName:$d,password:$p,roleId:$r}')")
  have "$C" "201" K00b "创建用户 ${username}"
  uid=$(json_field "$API_BODY" user.id)
  if [ -z "$uid" ]; then
    fail K00b "创建用户 ${username} 响应缺少 id"
    return 1
  fi
  C=$(login "$username" "$init" "$jar")
  have "$C" "200" K00b "用户 ${username} 首登成功"
  C=$(change_password "$init" "$final" "$jar")
  have "$C" "200" K00b "用户 ${username} 改密成功"
  C=$(login "$username" "$final" "$jar")
  have "$C" "200" K00b "用户 ${username} 新密码登录成功"
  CREATED_UID="$uid"
}

create_user "$USER_A" "E2E KB 成员" "$A_JAR" && A_ID="$CREATED_UID"
create_user "$USER_B" "E2E KB 负责人" "$B_JAR" && B_ID="$CREATED_UID"
create_user "$USER_C" "E2E KB 无关用户" "$C_JAR" && C_ID="$CREATED_UID"
[ -n "$A_ID" ] && pass K00b "成员 A id=${A_ID}" || fail K00b "成员 A 创建失败"
[ -n "$B_ID" ] && pass K00b "负责人 B id=${B_ID}" || fail K00b "负责人 B 创建失败"
[ -n "$C_ID" ] && pass K00b "无关用户 C id=${C_ID}" || fail K00b "无关用户 C 创建失败"

# ---- K01 租户文章：所有人可搜索/阅读 -------------------------------------------
echo "== [K01] 租户文章 =="
TENANT_TITLE="E2E 限频口径 ${RUN_ID}"
TENANT_MARKER="TENANT_MARKER_${RUN_ID}"
C=$(api POST /api/kb/articles "$(jq -cn --arg t "$TENANT_TITLE" --arg b "$TENANT_MARKER" \
  --arg s "e2e 自动清理" \
  '{scope:"tenant",title:$t,summary:$s,body:("# 限频口径\n\n每日限额 500 封。\n\n" + $b),tags:["e2e"]}')")
have "$C" "201" K01 "管理员创建租户文章"
TENANT_ID=$(json_field "$API_BODY" article.id)
if [ -n "$TENANT_ID" ]; then
  ARTICLES="$ARTICLES $TENANT_ID"
  pass K01 "租户文章 id=${TENANT_ID}"
else
  fail K01 "创建响应缺少文章 id"
fi
C=$(api POST "/api/kb/articles/$TENANT_ID/publish")
have "$C" "200" K01 "发布租户文章"

C=$(api_jar "$A_JAR" GET "/api/kb/articles?q=$TENANT_MARKER&limit=20")
have "$C" "200" K01 "成员搜索租户文章"
assert_contains "$(cat "$API_BODY")" "$TENANT_TITLE" K01 "成员搜索结果包含租户文章"

C=$(api_jar "$A_JAR" GET "/api/kb/articles/$TENANT_ID")
have "$C" "200" K01 "成员可读租户文章详情"
have "$(json_field "$API_BODY" article.status)" "published" K01 "文章状态为已发布"
assert_contains "$(json_field "$API_BODY" article.bodyHtml)" "<h1" K01 "正文已服务端渲染"
have "$(json_field "$API_BODY" article.canManage)" "false" K01 "普通成员无管理权"

# ---- K02 项目文章：非成员 404 --------------------------------------------------
echo "== [K02] 项目文章与成员边界 =="
C=$(api POST /api/projects "$(jq -cn --arg n "$PROJECT_NAME" \
  '{name:$n,description:"E2E 临时项目（自动清理）"}')")
have "$C" "201" K02 "管理员创建项目"
PROJECT_ID=$(json_field "$API_BODY" project.id)
if [ -n "$PROJECT_ID" ]; then
  PROJECT_CREATED=1
  pass K02 "项目 id=${PROJECT_ID}"
else
  fail K02 "创建项目响应缺少 id"
fi

C=$(api POST "/api/projects/$PROJECT_ID/members" \
  "$(jq -cn --argjson u "$B_ID" '{userId:$u,role:"owner"}')")
have "$C" "201" K02 "用户 B 加入项目为 owner"
C=$(api POST "/api/projects/$PROJECT_ID/members" \
  "$(jq -cn --argjson u "$A_ID" '{userId:$u,role:"member"}')")
have "$C" "201" K02 "用户 A 加入项目为 member"

PROJ_TITLE="E2E 项目文章 ${RUN_ID}"
PROJ_MARKER="PROJECT_MARKER_${RUN_ID}"
C=$(api_jar "$B_JAR" POST /api/kb/articles "$(jq -cn --argjson p "$PROJECT_ID" \
  --arg t "$PROJ_TITLE" --arg b "$PROJ_MARKER" \
  '{scope:"project",projectId:$p,title:$t,body:$b}')")
have "$C" "201" K02 "项目 owner 创建项目文章"
PROJ_ART_ID=$(json_field "$API_BODY" article.id)
[ -n "$PROJ_ART_ID" ] && { ARTICLES="$ARTICLES $PROJ_ART_ID"; pass K02 "项目文章 id=${PROJ_ART_ID}"; } \
  || fail K02 "创建响应缺少项目文章 id"
C=$(api_jar "$B_JAR" POST "/api/kb/articles/$PROJ_ART_ID/publish")
have "$C" "200" K02 "项目 owner 发布文章"

C=$(api_jar "$C_JAR" GET "/api/kb/articles/$PROJ_ART_ID")
have "$C" "404" K02 "非成员读项目文章详情 404"
C=$(api_jar "$C_JAR" GET "/api/kb/articles?projectId=$PROJECT_ID&limit=20")
have "$C" "404" K02 "非成员按项目过滤列表 404"
C=$(api_jar "$A_JAR" GET "/api/kb/articles?projectId=$PROJECT_ID&limit=20")
have "$C" "200" K03 "项目成员可列项目文章"
assert_contains "$(cat "$API_BODY")" "$PROJ_TITLE" K03 "项目成员列表包含文章"

# ---- K03 项目写权限：成员 403、owner 成功 --------------------------------------
echo "== [K03] 项目写权限 =="
C=$(api_jar "$A_JAR" GET "/api/kb/articles/$PROJ_ART_ID")
have "$C" "200" K03 "成员可读项目文章"
C=$(api_jar "$A_JAR" PATCH "/api/kb/articles/$PROJ_ART_ID" '{"title":"成员改写"}')
have "$C" "403" K03 "成员改项目文章 403"
C=$(api_jar "$A_JAR" POST /api/kb/articles "$(jq -cn --argjson p "$PROJECT_ID" \
  '{scope:"project",projectId:$p,title:"成员新建",body:"不应成功"}')")
have "$C" "403" K03 "成员建项目文章 403"
C=$(api_jar "$B_JAR" PATCH "/api/kb/articles/$PROJ_ART_ID" '{"summary":"负责人更新"}')
have "$C" "200" K03 "owner 更新项目文章成功"
have "$(json_field "$API_BODY" article.version)" "2" K03 "内容更新生成新版本"

# ---- K03b 群组文章：下级可读、祖先 manager 可管、无关 404 ----------------------
echo "== [K03b] 群组范围 =="
C=$(api POST /api/org/units "$(jq -cn --arg n "$UNIT_PARENT_NAME" \
  '{name:$n,kind:"department"}')")
have "$C" "201" K03b "管理员创建父单元"
UNIT_PARENT=$(json_field "$API_BODY" unit.id)
C=$(api POST /api/org/units "$(jq -cn --arg n "$UNIT_CHILD_NAME" --argjson p "$UNIT_PARENT" \
  '{name:$n,kind:"department",parentId:$p}')")
have "$C" "201" K03b "管理员创建子单元"
UNIT_CHILD=$(json_field "$API_BODY" unit.id)
if [ -z "$UNIT_PARENT" ] || [ -z "$UNIT_CHILD" ]; then
  fail K03b "组织单元创建失败（parent=${UNIT_PARENT} child=${UNIT_CHILD}）"
fi

C=$(api POST "/api/org/units/$UNIT_CHILD/members" "$(jq -cn --argjson u "$A_ID" \
  '{userId:$u,title:"成员",role:"member"}')")
have "$C" "201" K03b "成员 A 加入子单元"
MEMBERSHIP_A=$(json_field "$API_BODY" membership.id)
C=$(api POST "/api/org/units/$UNIT_PARENT/members" "$(jq -cn --argjson u "$B_ID" \
  '{userId:$u,title:"负责人",role:"manager"}')")
have "$C" "201" K03b "负责人 B 管理父单元"
MEMBERSHIP_B=$(json_field "$API_BODY" membership.id)

GROUP_TITLE="E2E 群组文章 ${RUN_ID}"
GROUP_MARKER="GROUP_MARKER_${RUN_ID}"
C=$(api_jar "$B_JAR" POST /api/kb/articles "$(jq -cn --argjson u "$UNIT_CHILD" \
  --arg t "$GROUP_TITLE" --arg b "$GROUP_MARKER" \
  '{scope:"group",orgUnitId:$u,title:$t,body:$b}')")
have "$C" "201" K03b "祖先 manager 在子单元建群组文章"
GROUP_ART_ID=$(json_field "$API_BODY" article.id)
[ -n "$GROUP_ART_ID" ] && { ARTICLES="$ARTICLES $GROUP_ART_ID"; pass K03b "群组文章 id=${GROUP_ART_ID}"; } \
  || fail K03b "创建响应缺少群组文章 id"
C=$(api_jar "$B_JAR" POST "/api/kb/articles/$GROUP_ART_ID/publish")
have "$C" "200" K03b "祖先 manager 发布群组文章"

C=$(api_jar "$A_JAR" GET "/api/kb/articles/$GROUP_ART_ID")
have "$C" "200" K03b "下级成员可读群组文章"
C=$(api_jar "$A_JAR" GET "/api/kb/articles?orgUnitId=$UNIT_CHILD&limit=20")
have "$C" "200" K03b "下级成员按单元过滤列表"
assert_contains "$(cat "$API_BODY")" "$GROUP_TITLE" K03b "下级成员列表包含群组文章"
C=$(api_jar "$A_JAR" POST /api/kb/articles "$(jq -cn --argjson u "$UNIT_CHILD" \
  '{scope:"group",orgUnitId:$u,title:"成员建群组文章",body:"不应成功"}')")
have "$C" "403" K03b "能读不能管的成员建群组文章 403"
C=$(api_jar "$B_JAR" PATCH "/api/kb/articles/$GROUP_ART_ID" '{"summary":"负责人更新"}')
have "$C" "200" K03b "祖先 manager 更新群组文章成功"
C=$(api_jar "$C_JAR" GET "/api/kb/articles/$GROUP_ART_ID")
have "$C" "404" K03b "无关用户读群组文章 404"
C=$(api_jar "$C_JAR" POST /api/kb/articles "$(jq -cn --argjson u "$UNIT_CHILD" \
  '{scope:"group",orgUnitId:$u,title:"无关用户建",body:"不应成功"}')")
have "$C" "404" K03b "无关用户建群组文章 404"

# ---- K03c 用户文章：仅本人与管理员可见 -----------------------------------------
echo "== [K03c] 用户范围 =="
USER_TITLE="E2E 私人笔记 ${RUN_ID}"
C=$(api_jar "$A_JAR" POST /api/kb/articles "$(jq -cn --arg t "$USER_TITLE" \
  '{scope:"user",title:$t,body:"USER_MARKER 私人草稿"}')")
have "$C" "201" K03c "本人创建用户文章"
USER_ART_ID=$(json_field "$API_BODY" article.id)
[ -n "$USER_ART_ID" ] && { ARTICLES="$ARTICLES $USER_ART_ID"; pass K03c "用户文章 id=${USER_ART_ID}"; } \
  || fail K03c "创建响应缺少用户文章 id"

C=$(api_jar "$A_JAR" GET "/api/kb/articles/$USER_ART_ID")
have "$C" "200" K03c "本人可读自己的草稿"
C=$(api_jar "$B_JAR" GET "/api/kb/articles/$USER_ART_ID")
have "$C" "404" K03c "他人读用户文章 404"
C=$(api_jar "$C_JAR" GET "/api/kb/articles/$USER_ART_ID")
have "$C" "404" K03c "无关用户读用户文章 404"
C=$(api GET "/api/kb/articles/$USER_ART_ID")
have "$C" "200" K03c "管理员可读用户文章"
C=$(api_jar "$A_JAR" GET /api/kb/mine)
have "$C" "200" K03c "「我的」列表可用"
assert_contains "$(cat "$API_BODY")" "$USER_TITLE" K03c "「我的」包含本人草稿"
C=$(api_jar "$A_JAR" POST "/api/kb/articles/$USER_ART_ID/publish")
have "$C" "200" K03c "本人发布用户文章"
C=$(api_jar "$B_JAR" GET "/api/kb/articles/$USER_ART_ID")
have "$C" "404" K03c "发布后他人仍读不到用户文章"

# ---- K04 中文搜索与归档 --------------------------------------------------------
echo "== [K04] 中文搜索与归档 =="
C=$(api_jar "$A_JAR" GET "/api/kb/articles?q=%E9%99%90%E9%A2%91%E5%8F%A3%E5%BE%84&limit=50")
have "$C" "200" K04 "中文搜索可用（限频口径）"
assert_contains "$(cat "$API_BODY")" "$TENANT_TITLE" K04 "中文搜索命中租户文章"

C=$(api POST "/api/kb/articles/$TENANT_ID/archive")
have "$C" "200" K04 "管理员归档租户文章"
C=$(api_jar "$A_JAR" GET "/api/kb/articles/$TENANT_ID")
have "$C" "404" K04 "归档后普通成员详情 404"
C=$(api_jar "$A_JAR" GET "/api/kb/articles?q=$TENANT_MARKER&limit=20")
have "$C" "200" K04 "归档后搜索仍正常"
NOT_FOUND_K04=$(jq -r --argjson id "$TENANT_ID" '[.articles[] | select(.id == $id)] | length' "$API_BODY")
have "$NOT_FOUND_K04" "0" K04 "归档文章不再出现在普通搜索"
C=$(api GET "/api/admin/kb/articles?q=$TENANT_MARKER&status=archived&limit=20")
have "$C" "200" K04 "管理视图可用（按状态过滤）"
assert_contains "$(cat "$API_BODY")" "$TENANT_TITLE" K04 "管理视图可见归档文章"

# ---- K05 Markdown 渲染消毒 -----------------------------------------------------
echo "== [K05] 渲染消毒 =="
XSS_TITLE="E2E XSS ${RUN_ID}"
C=$(api POST /api/kb/articles "$(jq -cn --arg t "$XSS_TITLE" \
  '{scope:"tenant",title:$t,body:"<script>alert(1)</script>\n\n**加粗**\n\n[坏链接](javascript:alert(2))"}')")
have "$C" "201" K05 "创建含 XSS 载荷的文章"
XSS_ID=$(json_field "$API_BODY" article.id)
[ -n "$XSS_ID" ] && ARTICLES="$ARTICLES $XSS_ID"
C=$(api POST "/api/kb/articles/$XSS_ID/publish")
have "$C" "200" K05 "发布含 XSS 载荷的文章"
C=$(api_jar "$A_JAR" GET "/api/kb/articles/$XSS_ID")
have "$C" "200" K05 "成员可读该文章"
XSS_HTML=$(json_field "$API_BODY" article.bodyHtml)
assert_not_contains "$XSS_HTML" "<script" K05 "script 标签被清除"
# markdown-it 会把 javascript: 链接降级为纯文本（文本里仍出现该词），危险的是可点击的 href。
assert_not_contains "$XSS_HTML" 'href="javascript:' K05 "javascript: 链接被清除"
assert_contains "$XSS_HTML" "<strong>" K05 "Markdown 加粗保留"

# ---- K06 导入器：dry-run、幂等、敏感拦截 ---------------------------------------
echo "== [K06] 导入器 =="
IMPORT_TITLE="E2E 导入指南 ${RUN_ID}"
IMPORT_MARKER="IMPORT_MARKER_${RUN_ID}"
# 明显是测试占位值的假口令：只用于验证导入器拒写，不得替换成任何真实凭据。
SECRET_DUMMY="DUMMY_SECRET_VALUE_FOR_E2E_${RUN_ID}"
mkdir -p "$WORK/import"
cat > "$WORK/import/guide.md" <<EOF_GUIDE
---
title: $IMPORT_TITLE
summary: e2e 自动清理
tags: e2e, import
---

# $IMPORT_TITLE

$IMPORT_MARKER
EOF_GUIDE
cat > "$WORK/import/leak.md" <<EOF_LEAK
# 部署说明

password=$SECRET_DUMMY
EOF_LEAK
docker exec "$CONTAINER" mkdir -p "$IMPORT_DIR"
docker cp "$WORK/import/guide.md" "$CONTAINER:$IMPORT_DIR/guide.md"
docker cp "$WORK/import/leak.md" "$CONTAINER:$IMPORT_DIR/leak.md"

IMPORT_DRY=$(docker exec "$CONTAINER" node /app/dist/cli/kb.js import \
  --dir "$IMPORT_DIR" --scope tenant --source "e2e-$RUN_ID" --dry-run 2>&1)
assert_ok $? K06 "导入器 dry-run 执行成功"
printf '%s' "$IMPORT_DRY" > "$WORK/import-dry.json"
have "$(json_field "$WORK/import-dry.json" dryRun)" "true" K06 "dry-run 标记正确"
have "$(json_field "$WORK/import-dry.json" created)" "1" K06 "dry-run 预判新增 1 篇"
have "$(json_field "$WORK/import-dry.json" sensitiveBlocked)" "1" K06 "dry-run 预判敏感拦截 1 篇"
have "$(jq -r '[.files[] | select(.path == "leak.md") | .sensitive[0]][0] // empty' "$WORK/import-dry.json")" \
  "secret-assignment" K06 "敏感命中类型正确"
assert_not_contains "$IMPORT_DRY" "$SECRET_DUMMY" K06 "导入报告不泄露命中值"

C=$(api GET "/api/kb/articles?q=$IMPORT_MARKER&limit=20")
have "$C" "200" K06 "dry-run 后搜索接口可用"
DRY_COUNT=$(jq -r '[.articles[] | select(.title == "'"$IMPORT_TITLE"'")] | length' "$API_BODY")
have "$DRY_COUNT" "0" K06 "dry-run 不落库"

IMPORT_RUN=$(docker exec "$CONTAINER" node /app/dist/cli/kb.js import \
  --dir "$IMPORT_DIR" --scope tenant --source "e2e-$RUN_ID" --publish 2>&1)
assert_ok $? K06 "导入器实际执行成功"
printf '%s' "$IMPORT_RUN" > "$WORK/import-run.json"
have "$(json_field "$WORK/import-run.json" created)" "1" K06 "实际导入新增 1 篇"
have "$(json_field "$WORK/import-run.json" sensitiveBlocked)" "1" K06 "实际导入拦截敏感文件 1 篇"
assert_not_contains "$IMPORT_RUN" "$SECRET_DUMMY" K06 "实际执报告不泄露命中值"

C=$(api GET "/api/admin/kb/articles?q=$IMPORT_MARKER&limit=20")
have "$C" "200" K06 "管理视图搜索导入文章"
IMPORT_ART_ID=$(jq -r '[.articles[] | select(.title == "'"$IMPORT_TITLE"'")][0].id // empty' "$API_BODY")
if [ -n "$IMPORT_ART_ID" ]; then
  ARTICLES="$ARTICLES $IMPORT_ART_ID"
  pass K06 "导入文章 id=${IMPORT_ART_ID}"
else
  fail K06 "导入文章未出现在管理视图"
fi
have "$(jq -r '[.articles[] | select(.title == "'"$IMPORT_TITLE"'")][0].status // empty' "$API_BODY")" \
  "published" K06 "导入文章已按 --publish 发布"

IMPORT_AGAIN=$(docker exec "$CONTAINER" node /app/dist/cli/kb.js import \
  --dir "$IMPORT_DIR" --scope tenant --source "e2e-$RUN_ID" --publish 2>&1)
assert_ok $? K06 "导入器重复执行成功"
printf '%s' "$IMPORT_AGAIN" > "$WORK/import-again.json"
have "$(json_field "$WORK/import-again.json" created)" "0" K06 "重复导入不新增"
have "$(json_field "$WORK/import-again.json" updated)" "0" K06 "内容未变不更新"
have "$(json_field "$WORK/import-again.json" skipped)" "1" K06 "内容未变记跳过"
have "$(jq -r '[.files[] | select(.path == "guide.md") | .action][0] // empty' "$WORK/import-again.json")" \
  "skipped" K06 "跳过原因是内容未变"

docker exec "$CONTAINER" rm -rf "$IMPORT_DIR" >/dev/null 2>&1 || true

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
  printf 'PROJECT_NAME=%q\n' "$PROJECT_NAME"
  printf 'UNIT_PARENT_NAME=%q\n' "$UNIT_PARENT_NAME"
  printf 'UNIT_CHILD_NAME=%q\n' "$UNIT_CHILD_NAME"
  printf 'USER_A=%q\n' "$USER_A"
  printf 'USER_B=%q\n' "$USER_B"
  printf 'USER_C=%q\n' "$USER_C"
  printf 'CONTAINER=%q\n' "$CONTAINER"
  cat "$ROOT/scripts/dev/lib/e2e-remote-helpers.sh"
  printf '\n'
  cat "$WORK/remote_kb.sh"
} > "$WORK/e2e-kb.remote.sh"
chmod 700 "$WORK/e2e-kb.remote.sh"
bash -n "$WORK/e2e-kb.remote.sh" || {
  echo "FAIL: 生成的远端脚本语法错误" >&2
  exit 1
}
grep -q '^BASE_URL=.*http' "$WORK/e2e-kb.remote.sh" || {
  echo "FAIL: 远端脚本缺少 BASE_URL" >&2
  exit 1
}
grep -q 'E2E_ALL_PASS' "$WORK/e2e-kb.remote.sh" || {
  echo "FAIL: 远端脚本缺少成功标记" >&2
  exit 1
}

echo "== 在 $HOST 上执行公共知识库 E2E（${BASE_URL}，run=${RUN_ID}） =="
OUT="$(remote_ok "$HOST" sudo "$WORK/e2e-kb.remote.sh")" || true
printf '%s\n' "$OUT"
if ! printf '%s\n' "$OUT" | grep -q '^E2E_ALL_PASS$'; then
  echo "存在失败用例或前置不可用，见上方 FAIL 行。" >&2
  exit 1
fi
echo "公共知识库用例全部通过（run=${RUN_ID}）。"
