#!/usr/bin/env bash
# e2e-capability-matrix.sh — 「角色能力 → 租户运行时」能力矩阵 E2E（CM00–CM08）。
#
# 与本机其它 E2E 一样：macOS 侧只做编排（生成远端脚本、经 JumpServer 上传/执行），
# 真正的 curl / docker 断言全部在 dev 机（默认 34.192）上以 sudo 运行。远端脚本：
#   - 用 flock -w 60 /run/hundred-artisans-capmx/capmx.lock（root 0700 目录、host 级）串行；
#   - 执行前 pgrep -af 'p02e2e|capmx' 预检，检测到并发实例立即退出；
#   - 密码只存在于远端 mktemp 随机 0700 暂存目录里的 600 文件，用后 shred 并删目录；
#   - 任何用例失败都继续跑后续独立用例，清理阶段无条件执行（trap EXIT）。
#
# 覆盖场景：
#   CM00 预检（镜像 / healthz / CSRF / 种子角色 / capmx 精确残留）
#   CM01 角色树与有效能力（继承、非法枚举 400）
#   CM02 三个用户（只读 / 开发 / skills-only）首登改密、工作区与容器
#   CM03 只读租户：read-only patch、无 bash/search/web/delegation/MCP、无 toolkit
#   CM04 开发租户：三项 skill、完整 patch、toolkit、快路径不重建
#   CM05 skills-only 租户：无 patch env、空 caps 标签、toolkit 门槛、home 哨兵
#   CM06 角色变更（skills）：重建、旧 skill 清理、toolkit 门槛切换、用户文件保留
#   CM07 角色变更（能力）：重建、caps 指纹、dsh --dump-config、再改 skills 后 patch 消失
#   CM08 清理：停用→删除用户→删卷→删角色→残留复查→锁释放
#
# 用法：
#   scripts/dev/e2e-capability-matrix.sh
#   scripts/dev/e2e-capability-matrix.sh --help
#
# 可覆盖环境变量：
#   BASE_URL=http://198.51.100.20:18084   HOST=198.51.100.10
#   SUBDIR=hundred-artisans                             ADMIN_PW_FILE=~/.hundred-artisans-plan02-admin.pw（须为已完成首次改密的密码）
#   HEALTH_URL=http://127.0.0.1:18100/healthz
#   RUNTIME_IMAGE=hundred-artisans-runtime:0.2.2-rc.5
#   DEPLOY_TOOLS_DIR=<enterprise>/scripts/deploy
#
# 退出码：0 = 全部通过（额外打印 CAPMX_ALL_PASS）；1 = 有失败/前置不可用。
set -euo pipefail
umask 077

usage() {
  cat <<'EOF'
用法：scripts/dev/e2e-capability-matrix.sh [--help]

在 dev 机（默认 198.51.100.10）经 JumpServer 执行「角色能力 → 租户运行时」能力矩阵
E2E（CM00–CM08），全部通过时额外打印 CAPMX_ALL_PASS。

环境变量：
  BASE_URL          管理/租户入口基址（默认 http://198.51.100.20:18084）
  HOST              执行 curl/docker 的 dev 机（默认 198.51.100.10）
  SUBDIR            JumpServer 暂存父目录（默认 hundred-artisans；串行锁已改为 host 级，不依赖该值）
  ADMIN_PW_FILE     管理员密码文件（默认 ~/.hundred-artisans-plan02-admin.pw，600；须已完成首次改密）
  HEALTH_URL        网关 healthz（默认 http://127.0.0.1:18100/healthz）
  RUNTIME_IMAGE     租户运行时镜像（默认 hundred-artisans-runtime:0.2.2-rc.5）
  DEPLOY_TOOLS_DIR  JumpServer 工具目录（默认 <repo>/../scripts/deploy）

说明：
  - host 级串行锁：/run/hundred-artisans-capmx/capmx.lock（root 0700 目录，flock -w 60；不随 SUBDIR 变化）
  - 远端暂存：/tmp/<SUBDIR>/capmx-run.XXXXXX 由 root 校验后收紧，密码文件 600、用后 shred 并删目录
  - 运行前预检 pgrep -af 'p02e2e|capmx'，有并发 E2E 时立即退出
  - 不要与 e2e-tenant.sh 等会轮换管理员密码的套件并发运行（会互相顶掉管理员会话）
  - 本脚本只新增/操作 capmx 前缀的测试用户、角色与 home 卷，清理阶段按精确名字删除
EOF
}

case "${1:-}" in
  -h|--help)
    usage
    exit 0
    ;;
  '')
    ;;
  *)
    echo "未知参数：$1" >&2
    usage >&2
    exit 2
    ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

BASE_URL="${BASE_URL:-http://198.51.100.20:18084}"
HOST="${HOST:-198.51.100.10}"
SUBDIR="${SUBDIR:-hundred-artisans}"
ADMIN_PW_FILE="${ADMIN_PW_FILE:-$HOME/.hundred-artisans-plan02-admin.pw}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:18100/healthz}"
RUNTIME_IMAGE="${RUNTIME_IMAGE:-hundred-artisans-runtime:0.2.2-rc.5}"

[ -f "$ADMIN_PW_FILE" ] || {
  echo "缺少管理员密码文件 ${ADMIN_PW_FILE}（先跑 deploy-gateway.sh，并用完成首次改密后的密码更新该文件）" >&2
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

# 运行 id / 精确名字：只清理本轮与历史 capmx 命名的对象，绝不碰其它用户/角色/卷。
SUFFIX="$(openssl rand -hex 4)"
RUN_ID="capmx$SUFFIX"
RO_USER="capmx${SUFFIX}ro"
DEV_USER="capmx${SUFFIX}dev"
REL_USER="capmx${SUFFIX}rel"
ROLE_PARENT="capmx-${SUFFIX}-parent"
ROLE_RO="capmx-${SUFFIX}-ro"
ROLE_DEV="capmx-${SUFFIX}-dev"
ROLE_REL="capmx-${SUFFIX}-rel"

# 暂存目录由远端 mktemp 原子创建并回传绝对路径（不使用本地可预测路径）。
STAGE_DIR=""
STAGE_REL=""
STAGE_PENDING=0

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
stage="$STAGE_DIR"
# 只允许删除 /tmp/<SUBDIR>/capmx-run.*，避免被注入任意路径。
case "\$stage" in
  "/tmp/$SUBDIR"/capmx-run.*) ;;
  *) echo "STAGE_REFUSED"; exit 1 ;;
esac
[ -d "\$stage" ] && [ ! -L "\$stage" ] || exit 0
find "\$stage" -maxdepth 1 -type f -exec shred -u {} \; 2>/dev/null || true
rm -rf "\$stage"
echo STAGE_CLEANED
EOF
  # 主远端脚本会把暂存目录收紧为 root 0700，兜底清理也必须用 sudo。
  remote_ok "$HOST" sudo "$WORK/cleanup_stage.sh" >/dev/null 2>&1 || true
}
trap 'cleanup_remote_stage; rm -rf "$WORK"' EXIT

# ---- 本地密码文件：只落 0700 临时目录，上传后远端 600 + shred -------------------
ADMIN_PW_LOCAL="$WORK/$RUN_ID-admin.pw"
RO_PW_LOCAL="$WORK/$RUN_ID-ro.pw"
DEV_PW_LOCAL="$WORK/$RUN_ID-dev.pw"
REL_PW_LOCAL="$WORK/$RUN_ID-rel.pw"
tr -d '\r\n' < "$ADMIN_PW_FILE" > "$ADMIN_PW_LOCAL"
printf '%s' "Cr$(openssl rand -hex 12)9" > "$RO_PW_LOCAL"
printf '%s' "Cd$(openssl rand -hex 12)9" > "$DEV_PW_LOCAL"
printf '%s' "Cl$(openssl rand -hex 12)9" > "$REL_PW_LOCAL"
chmod 600 "$ADMIN_PW_LOCAL" "$RO_PW_LOCAL" "$DEV_PW_LOCAL" "$REL_PW_LOCAL"

cat > "$WORK/mkstage.sh" <<EOF
#!/bin/bash
set -euo pipefail
parent="/tmp/$SUBDIR"
if [ -L "\$parent" ]; then echo "STAGE_FAIL parent-is-symlink"; exit 1; fi
mkdir -p "\$parent" || { echo "STAGE_FAIL parent-mkdir"; exit 1; }
chmod 700 "\$parent" 2>/dev/null || true
[ -d "\$parent" ] || { echo "STAGE_FAIL parent-not-dir"; exit 1; }
owner="\$(stat -c %u "\$parent")"
me="\$(id -u)"
if [ "\$owner" != "\$me" ] && [ "\$owner" != "0" ]; then
  echo "STAGE_FAIL parent-owner \$owner"
  exit 1
fi
dir="\$(mktemp -d "\$parent/capmx-run.XXXXXX")" || { echo "STAGE_FAIL mktemp"; exit 1; }
chmod 700 "\$dir"
if [ -L "\$dir" ] || [ ! -d "\$dir" ]; then echo "STAGE_FAIL dir"; exit 1; fi
echo "CAPMX_STAGE_DIR=\$dir"
EOF
STAGE_OUT="$(remote_ok "$HOST" plain "$WORK/mkstage.sh")" || {
  printf '%s\n' "$STAGE_OUT" >&2
  echo "FAIL: 无法创建远端随机暂存目录（/tmp/$SUBDIR/capmx-run.XXXXXX）" >&2
  exit 1
}
STAGE_DIR="$(printf '%s\n' "$STAGE_OUT" | sed -n 's/^CAPMX_STAGE_DIR=//p' | tail -1)"
case "$STAGE_DIR" in
  "/tmp/$SUBDIR"/capmx-run.??????) ;;
  *)
    echo "FAIL: 远端暂存目录路径不符合预期（${STAGE_DIR}）" >&2
    exit 1
    ;;
esac
STAGE_REL="$SUBDIR/$(basename "$STAGE_DIR")"
STAGE_PENDING=1
PUT_OUT="$("$JUMP_PUT_BIN" "$HOST" "$STAGE_REL" \
  "$ADMIN_PW_LOCAL" "$RO_PW_LOCAL" "$DEV_PW_LOCAL" "$REL_PW_LOCAL" 2>&1)" || {
  printf '%s\n' "$PUT_OUT" >&2
  echo "FAIL: 上传密码文件失败（jump-sftp-put）" >&2
  exit 1
}
cat > "$WORK/verify_stage.sh" <<EOF
#!/bin/bash
set -euo pipefail
parent="/tmp/$SUBDIR"
stage="$STAGE_DIR"
if [ -L "\$parent" ] || [ ! -d "\$parent" ]; then echo "PARENT_BAD"; exit 1; fi
if [ -L "\$stage" ] || [ ! -d "\$stage" ]; then echo "STAGE_BAD"; exit 1; fi
if [ "\$(stat -c %a "\$stage")" != "700" ]; then echo "STAGE_MODE_BAD"; exit 1; fi
missing=0
for f in "$STAGE_DIR/$(basename "$ADMIN_PW_LOCAL")" \
  "$STAGE_DIR/$(basename "$RO_PW_LOCAL")" \
  "$STAGE_DIR/$(basename "$DEV_PW_LOCAL")" \
  "$STAGE_DIR/$(basename "$REL_PW_LOCAL")"; do
  if [ -L "\$f" ] || [ ! -f "\$f" ] || [ ! -s "\$f" ]; then
    echo "MISSING \$f"
    missing=1
  else
    chmod 600 "\$f" 2>/dev/null || true
  fi
done
[ "\$missing" = "0" ] || exit 1
echo STAGE_FILES_OK
EOF
VERIFY_OUT="$(remote_ok "$HOST" plain "$WORK/verify_stage.sh")" || {
  printf '%s\n' "$VERIFY_OUT" >&2
  echo "FAIL: 远端密码暂存文件缺失或不可读（${STAGE_DIR}）" >&2
  exit 1
}

# ---- 远端脚本正文 -------------------------------------------------------------
# 单引号 heredoc：正文里的 $ 原样保留，由远端执行；只有头部（printf %q）注入值。
cat > "$WORK/remote_capmx.sh" <<'REMOTE'
set -uo pipefail
umask 077

ADMIN_PW_FILE="$STAGE_DIR/$ADMIN_PW_NAME"
RO_PW_FILE="$STAGE_DIR/$RO_PW_NAME"
DEV_PW_FILE="$STAGE_DIR/$DEV_PW_NAME"
REL_PW_FILE="$STAGE_DIR/$REL_PW_NAME"
# 暂存目录的符号链接/属主/权限校验与收紧在取锁之后执行（见下文），这里不提前触碰文件。

WORK="$(mktemp -d)"; chmod 700 "$WORK"
ADMIN_JAR="$WORK/admin.jar"
RO_JAR="$WORK/ro.jar"
DEV_JAR="$WORK/dev.jar"
REL_JAR="$WORK/rel.jar"
API_BODY="$WORK/body.json"
JAR="$ADMIN_JAR"

ADMIN_LOGIN_OK=0
RO_OK=0; DEV_OK=0; REL_OK=0
RO_ID=""; DEV_ID=""; REL_ID=""
ROLE_PARENT_ID=""; ROLE_RO_ID=""; ROLE_DEV_ID=""; ROLE_REL_ID=""
CLEANUP_DONE=0
LAST_WS_CODE=""
NEW_UID=""

get_pw() { tr -d '\r\n' < "$1"; }

# 与 apps/runtime/sync-skills.sh 的 allowlist 保持一致（镜像内 /opt/hundred-artisans/toolkit 的全部条目）。
TOOLKIT_ENTRIES="jump-deploy jump-deploy.conf jump-fe jump-fe.conf jump-logs jump-logs.conf lib README.md enterprise-ops enterprise-workspace-init workspace-repos.json tools/oag tools/merge-request tools/jenkins tools/jump-run tools/ctr-deploy tools/dbq tools/DbQ.java tools/db-account tools/rediscmd.py"

# ---- 并发预检与串行锁 ----------------------------------------------------------
OTHERS="$(pgrep -af 'p02e2e|capmx' 2>/dev/null | awk -v me="$$" \
  '$1 != me && $0 !~ /pgrep/ && $0 !~ /capmx\.lock/ {print}' || true)"
if [ -n "$OTHERS" ]; then
  printf 'FAIL CM00 检测到并发的 E2E/capmx 实例，拒绝启动（避免串行窗口冲突）：\n%s\n' "$OTHERS"
  echo "CAPMX_ABORT_CONCURRENT"
  exit 1
fi

# 锁放在 root-only 目录（/run 由 root 持有，非 root 无法预置符号链接），host 级串行。
LOCK_DIR="/run/hundred-artisans-capmx"
if [ -L "$LOCK_DIR" ]; then
  echo "FAIL CM00 锁目录是符号链接：$LOCK_DIR"
  exit 1
fi
mkdir -p "$LOCK_DIR" || {
  echo "FAIL CM00 无法创建锁目录 $LOCK_DIR"
  exit 1
}
chown root:root "$LOCK_DIR" 2>/dev/null || true
chmod 700 "$LOCK_DIR" 2>/dev/null || true
if [ "$(stat -c '%u %a' "$LOCK_DIR" 2>/dev/null)" != "0 700" ]; then
  echo "FAIL CM00 锁目录不可信（需要 root 0700）：$LOCK_DIR"
  exit 1
fi
LOCK_FILE="$LOCK_DIR/capmx.lock"
if [ -L "$LOCK_FILE" ] || { [ -e "$LOCK_FILE" ] && [ ! -f "$LOCK_FILE" ]; }; then
  echo "FAIL CM00 锁文件不可信：$LOCK_FILE"
  exit 1
fi
exec 9>>"$LOCK_FILE" || {
  echo "FAIL CM00 无法打开锁文件 $LOCK_FILE"
  exit 1
}
if ! flock -w 60 9; then
  echo "FAIL CM00 等待 $LOCK_FILE 超时（另一个 capmx 实例仍在运行）"
  exit 1
fi

# ---- 暂存目录校验与收紧 --------------------------------------------------------
stage_parent="/tmp/$SUBDIR"
stage_problem=""
if [ -z "$STAGE_DIR" ]; then
  stage_problem="STAGE_DIR 为空"
elif [ -L "$STAGE_DIR" ] || [ ! -d "$STAGE_DIR" ]; then
  stage_problem="暂存目录不存在或是符号链接（${STAGE_DIR}）"
elif [ -L "$stage_parent" ] || [ ! -d "$stage_parent" ]; then
  stage_problem="暂存父目录不可信（${stage_parent}）"
else
  stage_uid="$(stat -c %u "$STAGE_DIR" 2>/dev/null || true)"
  parent_uid="$(stat -c %u "$stage_parent" 2>/dev/null || true)"
  if [ "$parent_uid" != "0" ] && [ "$parent_uid" != "$stage_uid" ]; then
    stage_problem="暂存父目录属主不可信（parent=${parent_uid} stage=${stage_uid}）"
  elif [ "$(stat -c %a "$STAGE_DIR" 2>/dev/null)" != "700" ]; then
    stage_problem="暂存目录权限不是 700（${STAGE_DIR}）"
  fi
fi
if [ -n "$stage_problem" ]; then
  fail CM00 "$stage_problem"
  summary || true
  echo "CAPMX_HAS_FAILURES"
  exit 1
fi
# sftp 以登录账号落盘；读取前统一收紧为 root 0700，密码文件必须是普通文件且 600。
chown root:root "$STAGE_DIR" 2>/dev/null || true
chmod 700 "$STAGE_DIR" 2>/dev/null || true
if [ "$(stat -c %u "$STAGE_DIR" 2>/dev/null)" != "0" ]; then
  fail CM00 "暂存目录无法收紧为 root（${STAGE_DIR}）"
  summary || true
  echo "CAPMX_HAS_FAILURES"
  exit 1
fi
for _pw in "$ADMIN_PW_FILE" "$RO_PW_FILE" "$DEV_PW_FILE" "$REL_PW_FILE"; do
  if [ -L "$_pw" ] || [ ! -f "$_pw" ] || [ ! -s "$_pw" ]; then
    fail CM00 "密码暂存文件不可信（${_pw}）"
    summary || true
    echo "CAPMX_HAS_FAILURES"
    exit 1
  fi
  chown root:root "$_pw" 2>/dev/null || true
  chmod 600 "$_pw" 2>/dev/null || true
done

# ---- Docker 读工具 -------------------------------------------------------------
ct_exists() { docker inspect -f '{{.Id}}' "$1" >/dev/null 2>&1; }
ct_running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = "true" ]; }
ct_id() { docker inspect -f '{{.Id}}' "$1" 2>/dev/null; }
ct_started() { docker inspect -f '{{.State.StartedAt}}' "$1" 2>/dev/null; }
ct_env() { docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null || true; }
ct_label() { # <container> <label>
  local value
  value="$(docker inspect -f "{{ index .Config.Labels \"$2\" }}" "$1" 2>/dev/null || true)"
  case "$value" in
    '<no value>'|'<nil>') value='' ;;
  esac
  printf '%s' "$value"
}
ct_role_patch_b64() { ct_env "$1" | sed -n 's/^HA_ROLE_PATCH_B64=//p'; }
ct_role_patch() {
  local b64
  b64="$(ct_role_patch_b64 "$1")"
  [ -n "$b64" ] || return 0
  printf '%s' "$b64" | base64 -d 2>/dev/null || true
}
ct_patch_sha16() {
  local b64
  b64="$(ct_role_patch_b64 "$1")"
  [ -n "$b64" ] || return 1
  printf '%s' "$b64" | base64 -d | sha256sum | awk '{print $1}' | cut -c1-16
}

# ---- 清理（精确名字） ----------------------------------------------------------
capmx_user_pat() { printf '%s' "$1" | grep -Eq '^capmx[0-9a-f]{8}(ro|dev|rel)$'; }
capmx_role_pat() { printf '%s' "$1" | grep -Eq '^capmx-[0-9a-f]{8}-(parent|ro|dev|rel)$'; }

remove_container_and_volume() { # <username> [uid]
  local user="$1" uid="${2-}" i=0
  docker rm -f "hundred-artisans-u-$user" >/dev/null 2>&1 || true
  # 卷已不存在时直接跳过，避免 CM08 已删卷后兜底清理每次空转 5 秒。
  if [ -n "$uid" ] && docker volume inspect "hundred-artisans-home-$uid" >/dev/null 2>&1; then
    while [ "$i" -lt 5 ]; do
      docker volume rm "hundred-artisans-home-$uid" >/dev/null 2>&1 && break
      i=$((i + 1)); sleep 1
    done
  fi
}

delete_user_best_effort() { # <username> [known-uid]
  local user="$1" uid="${2-}" i=0
  if [ -z "$uid" ] && [ "$ADMIN_LOGIN_OK" = "1" ]; then
    JAR="$ADMIN_JAR"
    if [ "$(api GET /api/admin/users)" = "200" ]; then
      uid="$(json_pick "$API_BODY" users username "$user" id)"
    fi
  fi
  if [ "$ADMIN_LOGIN_OK" = "1" ] && [ -n "$uid" ]; then
    JAR="$ADMIN_JAR"
    api PATCH "/api/admin/users/$uid" '{"status":"disabled"}' >/dev/null 2>&1 || true
    # 删除要求账号已停用且租户容器已停；给停容器留最多 5 秒再删。
    while [ "$i" -lt 5 ]; do
      ct_running "hundred-artisans-u-$user" || break
      i=$((i + 1)); sleep 1
    done
    api DELETE "/api/admin/users/$uid" "{\"confirm\":$(json_quote "$user")}" >/dev/null 2>&1 || true
  fi
  remove_container_and_volume "$user" "$uid"
}

delete_role_by_name_best_effort() { # <role-name>
  local name="$1" rid
  [ "$ADMIN_LOGIN_OK" = "1" ] || return 0
  JAR="$ADMIN_JAR"
  [ "$(api GET /api/admin/roles)" = "200" ] || return 0
  rid="$(json_pick "$API_BODY" roles name "$name" id)"
  [ -n "$rid" ] || return 0
  api DELETE "/api/admin/roles/$rid" >/dev/null 2>&1 || true
}

cleanup_all() {
  [ "$CLEANUP_DONE" = "1" ] && return 0
  CLEANUP_DONE=1
  delete_user_best_effort "$RO_USER" "$RO_ID"
  delete_user_best_effort "$DEV_USER" "$DEV_ID"
  delete_user_best_effort "$REL_USER" "$REL_ID"
  # 角色按子 → 父删除；名字与本轮精确一致。
  delete_role_by_name_best_effort "$ROLE_RO"
  delete_role_by_name_best_effort "$ROLE_DEV"
  delete_role_by_name_best_effort "$ROLE_REL"
  delete_role_by_name_best_effort "$ROLE_PARENT"
}

shred_pw_files() {
  shred -u "$ADMIN_PW_FILE" "$RO_PW_FILE" "$DEV_PW_FILE" "$REL_PW_FILE" 2>/dev/null \
    || rm -f "$ADMIN_PW_FILE" "$RO_PW_FILE" "$DEV_PW_FILE" "$REL_PW_FILE" 2>/dev/null \
    || true
  # 密码文件销毁后删除随机暂存目录（只允许 /tmp/<SUBDIR>/capmx-run.*）。
  case "${STAGE_DIR:-}" in
    "/tmp/$SUBDIR"/capmx-run.*) rm -rf "$STAGE_DIR" 2>/dev/null || true ;;
  esac
}

cleanup() {
  cleanup_all || true
  shred_pw_files || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# ---- CM00 预检 -----------------------------------------------------------------
echo "== [CM00] 预检 =="

if docker image inspect "$RUNTIME_IMAGE" >/dev/null 2>&1; then
  pass CM00 "运行时镜像存在（${RUNTIME_IMAGE}）"
else
  fail CM00 "运行时镜像不存在（${RUNTIME_IMAGE}）"
fi

HEALTH_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "$HEALTH_URL" 2>/dev/null || true)"
have "$HEALTH_CODE" "200" CM00 "healthz 200（${HEALTH_URL}）"

JAR="$ADMIN_JAR"
LOGIN_CODE="$(login admin "$(get_pw "$ADMIN_PW_FILE")" "$ADMIN_JAR")"
have "$LOGIN_CODE" "200" CM00 "管理员登录成功"
ADMIN_MUST_CHANGE=""
if [ "$LOGIN_CODE" = "200" ]; then
  ADMIN_MUST_CHANGE="$(json_field "$API_BODY" user.mustChangePassword)"
  have "$ADMIN_MUST_CHANGE" "false" CM00 "管理员无需强制改密"
  if [ "$ADMIN_MUST_CHANGE" = "true" ]; then
    fail CM00 "管理员仍处于首次改密状态；请先用新密码更新 ${ADMIN_PW_FILE}（或先跑 e2e-tenant.sh 完成改密）"
    summary || true
    echo "CAPMX_HAS_FAILURES"
    exit 1
  fi
fi
CSRF_ADMIN="$(csrf_token "$ADMIN_JAR")"
if [ -n "$CSRF_ADMIN" ]; then
  pass CM00 "登录后下发 CSRF token"
else
  fail CM00 "缺少 CSRF token"
fi
[ "$LOGIN_CODE" = "200" ] && [ -n "$CSRF_ADMIN" ] && ADMIN_LOGIN_OK=1
if [ "$ADMIN_LOGIN_OK" != "1" ]; then
  summary || true
  echo "CAPMX_HAS_FAILURES"
  exit 1
fi

JAR="$ADMIN_JAR"
ROLES_CODE="$(api GET /api/admin/roles)"
have "$ROLES_CODE" "200" CM00 "GET /api/admin/roles 可用"

SEED_DEV_ID="$(json_pick "$API_BODY" roles name 开发 id)"
SEED_OPS_ID="$(json_pick "$API_BODY" roles name 运维 id)"
SEED_ADMIN_ID="$(json_pick "$API_BODY" roles name 管理员 id)"
[ -n "$SEED_ADMIN_ID" ] || SEED_ADMIN_ID="$(json_pick "$API_BODY" roles kind admin id)"

if [ -n "$SEED_DEV_ID" ]; then
  CODE="$(api GET "/api/admin/roles/$SEED_DEV_ID/effective-capabilities")"
  have "$CODE" "200" CM00 "开发角色有效能力可读"
  have "$(json_len "$API_BODY" capabilities.skills)" "5" CM00 "开发角色 skills=5"
  have "$(json_len "$API_BODY" capabilities.mcpServers)" "3" CM00 "开发角色 mcpServers=3"
  SEED_DEV_SKILLS="$(json_join "$API_BODY" capabilities.skills ',')"
  for item in enterprise-code-scan enterprise-deploy enterprise-lifecycle tencent-docs tencent-meeting-mcp; do
    assert_contains "$SEED_DEV_SKILLS" "$item" CM00 "开发角色含 skill $item"
  done
  SEED_DEV_MCP="$(json_join "$API_BODY" capabilities.mcpServers ',')"
  for item in enterprise-gitlab enterprise-oag enterprise-ops; do
    assert_contains "$SEED_DEV_MCP" "$item" CM00 "开发角色含 MCP $item"
  done
else
  fail CM00 "未找到种子角色「开发」（先跑 scripts/dev/seed-enterprise-roles.py）"
fi

if [ -n "$SEED_OPS_ID" ]; then
  CODE="$(api GET "/api/admin/roles/$SEED_OPS_ID/effective-capabilities")"
  have "$CODE" "200" CM00 "运维角色有效能力可读"
  have "$(json_len "$API_BODY" capabilities.skills)" "5" CM00 "运维角色 skills=5"
  SEED_OPS_SKILLS="$(json_join "$API_BODY" capabilities.skills ',')"
  for item in enterprise-deploy enterprise-launch-merge enterprise-ticket tencent-docs tencent-meeting-mcp; do
    assert_contains "$SEED_OPS_SKILLS" "$item" CM00 "运维角色含 skill $item"
  done
else
  fail CM00 "未找到种子角色「运维」（先跑 scripts/dev/seed-enterprise-roles.py）"
fi

if [ -n "$SEED_ADMIN_ID" ]; then
  CODE="$(api GET "/api/admin/roles/$SEED_ADMIN_ID/effective-capabilities")"
  have "$CODE" "200" CM00 "管理员角色有效能力可读"
  have "$(json_len "$API_BODY" capabilities.skills)" "7" CM00 "管理员角色 skills=7"
  SEED_ADMIN_SKILLS="$(json_join "$API_BODY" capabilities.skills ',')"
  for item in enterprise-code-scan enterprise-deploy enterprise-launch-merge enterprise-lifecycle enterprise-ticket tencent-docs tencent-meeting-mcp; do
    assert_contains "$SEED_ADMIN_SKILLS" "$item" CM00 "管理员角色含 skill $item"
  done
else
  fail CM00 "未找到管理员角色（kind=admin）"
fi

# 只清理 capmx 精确命名的历史残留（上一轮失败遗留）；不碰其它用户/角色/卷。
cleanup_capmx_residue() {
  local users roles u r
  [ "$ADMIN_LOGIN_OK" = "1" ] || return 1
  JAR="$ADMIN_JAR"
  [ "$(api GET /api/admin/users)" = "200" ] || return 1
  users="$(json_values "$API_BODY" users username)"
  printf '%s\n' "$users" | while IFS= read -r u; do
    [ -n "$u" ] || continue
    capmx_user_pat "$u" || continue
    delete_user_best_effort "$u" ""
  done
  [ "$(api GET /api/admin/roles)" = "200" ] || return 1
  roles="$(json_values "$API_BODY" roles name)"
  # 子角色先删，父角色最后删。
  printf '%s\n' "$roles" | while IFS= read -r r; do
    [ -n "$r" ] || continue
    capmx_role_pat "$r" || continue
    case "$r" in
      *-parent) ;;
      *) delete_role_by_name_best_effort "$r" ;;
    esac
  done
  printf '%s\n' "$roles" | while IFS= read -r r; do
    [ -n "$r" ] || continue
    capmx_role_pat "$r" || continue
    case "$r" in
      *-parent) delete_role_by_name_best_effort "$r" ;;
    esac
  done
  docker ps -a --format '{{.Names}}' 2>/dev/null \
    | grep -E '^hundred-artisans-u-capmx[0-9a-f]{8}(ro|dev|rel)$' \
    | while IFS= read -r name; do
        uid="$(docker inspect -f '{{ index .Config.Labels "hundred-artisans.user-id" }}' "$name" 2>/dev/null || true)"
        case "$uid" in
          '<no value>'|'<nil>') uid='' ;;
        esac
        docker rm -f "$name" >/dev/null 2>&1 || true
        if [ -n "$uid" ]; then
          docker volume rm "hundred-artisans-home-$uid" >/dev/null 2>&1 || true
        fi
      done
  return 0
}

no_capmx_residue() {
  local left
  JAR="$ADMIN_JAR"
  [ "$(api GET /api/admin/users)" = "200" ] || return 1
  left="$(json_values "$API_BODY" users username | grep -E '^capmx[0-9a-f]{8}(ro|dev|rel)$' || true)"
  if [ -n "$left" ]; then printf '残留用户：\n%s\n' "$left" >&2; return 1; fi
  [ "$(api GET /api/admin/roles)" = "200" ] || return 1
  left="$(json_values "$API_BODY" roles name | grep -E '^capmx-[0-9a-f]{8}-(parent|ro|dev|rel)$' || true)"
  if [ -n "$left" ]; then printf '残留角色：\n%s\n' "$left" >&2; return 1; fi
  left="$(docker ps -a --format '{{.Names}}' 2>/dev/null | grep -E '^hundred-artisans-u-capmx[0-9a-f]{8}(ro|dev|rel)$' || true)"
  if [ -n "$left" ]; then printf '残留容器：\n%s\n' "$left" >&2; return 1; fi
  return 0
}

if cleanup_capmx_residue; then
  pass CM00 "capmx 精确残留清理完成"
else
  fail CM00 "capmx 残留清理失败（管理 API 不可用）"
fi
if no_capmx_residue; then
  pass CM00 "无 capmx 用户/角色/容器残留"
else
  fail CM00 "仍有 capmx 残留（见 stderr）"
fi

# ---- CM01 角色与能力 -----------------------------------------------------------
echo "== [CM01] 角色与能力 =="
JAR="$ADMIN_JAR"

PARENT_BODY="{\"parentId\":null,\"name\":$(json_quote "$ROLE_PARENT"),\"kind\":\"category\"}"
CODE="$(api POST /api/admin/roles "$PARENT_BODY")"
have "$CODE" "201" CM01 "创建父角色 $ROLE_PARENT"
ROLE_PARENT_ID="$(json_field "$API_BODY" role.id)"
if [ -z "$ROLE_PARENT_ID" ]; then
  fail CM01 "父角色 id 获取失败，后续场景无法执行"
  summary || true
  echo "CAPMX_HAS_FAILURES"
  exit 1
fi

NEW_ROLE_ID=""
create_child_role() { # <name>
  NEW_ROLE_ID=""
  local body code
  body="{\"parentId\":$ROLE_PARENT_ID,\"name\":$(json_quote "$1"),\"kind\":\"subrole\"}"
  code="$(api POST /api/admin/roles "$body")"
  have "$code" "201" CM01 "创建子角色 $1"
  NEW_ROLE_ID="$(json_field "$API_BODY" role.id)"
}
create_child_role "$ROLE_RO"; ROLE_RO_ID="$NEW_ROLE_ID"
create_child_role "$ROLE_DEV"; ROLE_DEV_ID="$NEW_ROLE_ID"
create_child_role "$ROLE_REL"; ROLE_REL_ID="$NEW_ROLE_ID"

PARENT_CAPS='{"networkEgress":["gitlab"],"approvalRules":["workspace-write"]}'
RO_CAPS='{"sandboxMode":"read-only","approvalPolicy":"ask","shell":false,"subagents":false,"pluginInstall":false,"webAccess":false,"tools":["read"],"mcpServers":[],"skills":["enterprise-lifecycle"]}'
DEV_CAPS='{"sandboxMode":"workspace-write","approvalPolicy":"ask","shell":true,"subagents":true,"pluginInstall":false,"webAccess":true,"tools":["bash","read","write","edit","grep","glob"],"mcpServers":["enterprise-gitlab","enterprise-oag","enterprise-ops"],"skills":["enterprise-lifecycle","enterprise-code-scan","enterprise-deploy"]}'
REL_CAPS='{"skills":["enterprise-ticket"]}'

put_caps() { # <role-id> <caps-json> <scene> <desc>
  local rid="$1" caps="$2" scene="$3" desc="$4" code
  if [ -z "$rid" ]; then
    fail "$scene" "${desc}（角色未创建）"
    return 0
  fi
  JAR="$ADMIN_JAR"
  code="$(api PUT "/api/admin/roles/$rid/capabilities" "{\"capabilities\":$caps}")"
  have "$code" "204" "$scene" "$desc"
}

put_caps "$ROLE_PARENT_ID" "$PARENT_CAPS" CM01 "写入父角色能力（供继承验证）"
put_caps "$ROLE_RO_ID" "$RO_CAPS" CM01 "写入只读角色能力"
put_caps "$ROLE_DEV_ID" "$DEV_CAPS" CM01 "写入开发角色能力"
put_caps "$ROLE_REL_ID" "$REL_CAPS" CM01 "写入 skills-only 角色能力"

effective_get() { # <role-id> <scene>
  local rid="$1" scene="$2" code
  [ -n "$rid" ] || return 1
  JAR="$ADMIN_JAR"
  code="$(api GET "/api/admin/roles/$rid/effective-capabilities")"
  have "$code" "200" "$scene" "GET effective-capabilities（role=${rid}）"
  [ "$code" = "200" ]
}

if effective_get "$ROLE_RO_ID" CM01; then
  have "$(json_field "$API_BODY" capabilities.sandboxMode)" "read-only" CM01 "ro sandboxMode=read-only"
  have "$(json_field "$API_BODY" capabilities.approvalPolicy)" "ask" CM01 "ro approvalPolicy=ask"
  have "$(json_field "$API_BODY" capabilities.shell)" "false" CM01 "ro shell=false"
  have "$(json_field "$API_BODY" capabilities.webAccess)" "false" CM01 "ro webAccess=false"
  have "$(json_field "$API_BODY" capabilities.subagents)" "false" CM01 "ro subagents=false"
  have "$(json_field "$API_BODY" capabilities.pluginInstall)" "false" CM01 "ro pluginInstall=false"
  have "$(json_join "$API_BODY" capabilities.tools ',')" "read" CM01 "ro tools=[read]"
  have "$(json_join "$API_BODY" capabilities.skills ',')" "enterprise-lifecycle" CM01 "ro skills=[enterprise-lifecycle]"
  have "$(json_join "$API_BODY" capabilities.mcpServers ',')" "" CM01 "ro mcpServers=[]"
  have "$(json_join "$API_BODY" capabilities.networkEgress ',')" "gitlab" CM01 "ro 继承父角色 networkEgress"
else
  fail CM01 "ro 有效能力不可读"
fi

if effective_get "$ROLE_DEV_ID" CM01; then
  have "$(json_field "$API_BODY" capabilities.sandboxMode)" "workspace-write" CM01 "dev sandboxMode=workspace-write"
  have "$(json_field "$API_BODY" capabilities.approvalPolicy)" "ask" CM01 "dev approvalPolicy=ask"
  have "$(json_field "$API_BODY" capabilities.shell)" "true" CM01 "dev shell=true"
  have "$(json_field "$API_BODY" capabilities.webAccess)" "true" CM01 "dev webAccess=true"
  have "$(json_field "$API_BODY" capabilities.subagents)" "true" CM01 "dev subagents=true"
  have "$(json_field "$API_BODY" capabilities.pluginInstall)" "false" CM01 "dev pluginInstall=false"
  have "$(json_join "$API_BODY" capabilities.tools ',')" "bash,read,write,edit,grep,glob" CM01 "dev tools 完整"
  have "$(json_join "$API_BODY" capabilities.mcpServers ',')" "enterprise-gitlab,enterprise-oag,enterprise-ops" CM01 "dev mcpServers 三项"
  have "$(json_join "$API_BODY" capabilities.skills ',')" "enterprise-lifecycle,enterprise-code-scan,enterprise-deploy" CM01 "dev skills 三项"
  have "$(json_join "$API_BODY" capabilities.networkEgress ',')" "gitlab" CM01 "dev 继承父角色 networkEgress"
else
  fail CM01 "dev 有效能力不可读"
fi

if effective_get "$ROLE_REL_ID" CM01; then
  have "$(json_join "$API_BODY" capabilities.skills ',')" "enterprise-ticket" CM01 "rel skills=[enterprise-ticket]"
  have "$(json_field "$API_BODY" capabilities.sandboxMode)" "" CM01 "rel 无 sandboxMode"
  have "$(json_join "$API_BODY" capabilities.mcpServers ',')" "" CM01 "rel 无 mcpServers"
  have "$(json_join "$API_BODY" capabilities.networkEgress ',')" "gitlab" CM01 "rel 继承父角色 networkEgress"
else
  fail CM01 "rel 有效能力不可读"
fi

if [ -n "$ROLE_RO_ID" ]; then
  CODE="$(api PUT "/api/admin/roles/$ROLE_RO_ID/capabilities" '{"capabilities":{"sandboxMode":"open-bar"}}')"
  have "$CODE" "400" CM01 "非法 sandboxMode → 400"
  CODE="$(api PUT "/api/admin/roles/$ROLE_RO_ID/capabilities" '{"capabilities":{"approvalPolicy":"sometimes"}}')"
  have "$CODE" "400" CM01 "非法 approvalPolicy → 400"
  if effective_get "$ROLE_RO_ID" CM01; then
    have "$(json_field "$API_BODY" capabilities.sandboxMode)" "read-only" CM01 "非法 sandboxMode 未落库"
    have "$(json_field "$API_BODY" capabilities.approvalPolicy)" "ask" CM01 "非法 approvalPolicy 未落库"
  fi
fi

# ---- CM02 用户与租户 -----------------------------------------------------------
echo "== [CM02] 用户与租户 =="
JAR="$ADMIN_JAR"

create_user() { # <username> <role-id> <pw-file> <scene>
  NEW_UID=""
  local user="$1" rid="$2" pwfile="$3" scene="$4" body code
  if [ -z "$rid" ]; then
    fail "$scene" "创建用户 ${user}（角色未创建）"
    return 0
  fi
  body="{\"username\":$(json_quote "$user"),\"displayName\":$(json_quote "Capmx $user"),\"password\":$(json_quote "$(get_pw "$pwfile")"),\"roleId\":$rid}"
  code="$(api POST /api/admin/users "$body")"
  have "$code" "201" "$scene" "创建用户 $user"
  api GET /api/admin/users >/dev/null
  NEW_UID="$(json_pick "$API_BODY" users username "$user" id)"
  if [ -n "$NEW_UID" ]; then
    pass "$scene" "用户 $user 可查询（id=${NEW_UID}）"
  else
    fail "$scene" "用户 $user 查询失败"
  fi
}

create_user "$RO_USER" "$ROLE_RO_ID" "$RO_PW_FILE" CM02; RO_ID="$NEW_UID"
create_user "$DEV_USER" "$ROLE_DEV_ID" "$DEV_PW_FILE" CM02; DEV_ID="$NEW_UID"
create_user "$REL_USER" "$ROLE_REL_ID" "$REL_PW_FILE" CM02; REL_ID="$NEW_UID"

first_login() { # <user> <pw-file> <jar> <scene>
  local user="$1" pwfile="$2" jar="$3" scene="$4" init final code
  init="$(get_pw "$pwfile")"
  code="$(login "$user" "$init" "$jar")"
  have "$code" "200" "$scene" "用户 $user 首登成功"
  have "$(json_field "$API_BODY" user.mustChangePassword)" "true" "$scene" "用户 $user 首登要求改密"
  final="${init}x"
  code="$(change_password "$init" "$final" "$jar")"
  have "$code" "200" "$scene" "用户 $user 首登改密成功"
  have "$(json_field "$API_BODY" user.mustChangePassword)" "false" "$scene" "用户 $user 改密后不再强制"
  code="$(login "$user" "$final" "$jar")"
  have "$code" "200" "$scene" "用户 $user 新密码重新登录成功"
}

wait_workspace() { # <user> <jar> <scene> -> 0 表示 200（总时限 120s，避免坏租户长时间占锁）
  local user="$1" jar="$2" scene="$3" deadline code=""
  LAST_WS_CODE=""
  deadline=$((SECONDS + 120))
  while [ "$SECONDS" -lt "$deadline" ]; do
    code="$(curl -sS -o /dev/null -w '%{http_code}' -L --max-time 10 \
      -b "$jar" -c "$jar" "$BASE_URL/t/$user/" 2>/dev/null || true)"
    if [ "$code" = "200" ]; then
      LAST_WS_CODE="$code"
      return 0
    fi
    sleep 2
  done
  LAST_WS_CODE="$code"
  return 1
}

check_tenant() { # <user> <jar> <scene> -> sets RO_OK/DEV_OK/REL_OK? 由调用方决定
  local user="$1" jar="$2" scene="$3"
  if wait_workspace "$user" "$jar" "$scene"; then
    pass "$scene" "用户 $user 工作区可达（200）"
    if ct_running "hundred-artisans-u-$user"; then
      pass "$scene" "租户容器 hundred-artisans-u-$user running"
      return 0
    fi
    fail "$scene" "租户容器 hundred-artisans-u-$user 未运行"
    return 1
  fi
  fail "$scene" "用户 $user 工作区未达 200（最后=${LAST_WS_CODE}）"
  return 1
}

first_login "$RO_USER" "$RO_PW_FILE" "$RO_JAR" CM02
check_tenant "$RO_USER" "$RO_JAR" CM02 && RO_OK=1
first_login "$DEV_USER" "$DEV_PW_FILE" "$DEV_JAR" CM02
check_tenant "$DEV_USER" "$DEV_JAR" CM02 && DEV_OK=1
first_login "$REL_USER" "$REL_PW_FILE" "$REL_JAR" CM02
check_tenant "$REL_USER" "$REL_JAR" CM02 && REL_OK=1

GW_CONTAINER="$(docker ps --format '{{.Names}}' 2>/dev/null | grep -x 'hundred-artisans-plan02-gateway' | head -1)"
if [ -n "$GW_CONTAINER" ]; then
  pass CM02 "网关容器运行中（${GW_CONTAINER}）"
else
  fail CM02 "未找到运行中的网关容器"
fi
PROXY_CONTAINER="$(docker ps --format '{{.Names}}' 2>/dev/null | grep -x 'hundred-artisans-plan02-docker-proxy' | head -1)"
if [ -n "$PROXY_CONTAINER" ]; then
  pass CM02 "docker-proxy 容器运行中（${PROXY_CONTAINER}）"
else
  fail CM02 "未找到运行中的 docker-proxy 容器"
fi

# ---- CM03 只读租户 -------------------------------------------------------------
echo "== [CM03] 只读租户 =="
CT_RO="hundred-artisans-u-$RO_USER"
if [ "$RO_OK" != "1" ]; then
  fail CM03 "ro 租户不可用，跳过只读能力断言"
else
  have "$(ct_label "$CT_RO" hundred-artisans.skills)" "enterprise-lifecycle" CM03 "skills 标签=enterprise-lifecycle"
  B64_RO="$(ct_role_patch_b64 "$CT_RO")"
  if [ -n "$B64_RO" ]; then
    pass CM03 "角色 patch 已下发（HA_ROLE_PATCH_B64）"
  else
    fail CM03 "缺少 HA_ROLE_PATCH_B64"
  fi
  PATCH_RO="$(ct_role_patch "$CT_RO")"
  EXPECT_RO_SHA="$(ct_patch_sha16 "$CT_RO" || true)"
  if [ -n "$EXPECT_RO_SHA" ]; then
    have "$(ct_label "$CT_RO" hundred-artisans.capabilities)" "$EXPECT_RO_SHA" CM03 "caps 标签=sha256(patch)[:16]"
  else
    fail CM03 "无法计算角色 patch 的 sha256"
  fi
  assert_contains "$PATCH_RO" 'mode: "read-only"' CM03 "patch 含 read-only sandbox"
  assert_contains "$PATCH_RO" 'workspaceRoot: "/home/artisan/workspace"' CM03 "patch 重述 workspaceRoot"
  assert_contains "$PATCH_RO" 'policy: "never"' CM03 "patch approval policy=never"
  assert_contains "$PATCH_RO" '- id: ui-permission
  disabled: true' CM03 "ui-permission 被禁用"
  assert_not_contains "$PATCH_RO" 'dsh-tool-bash' CM03 "patch 不含 tool-bash"
  assert_not_contains "$PATCH_RO" 'dsh-tool-fs-search' CM03 "patch 不含 tool-fs-search"
  assert_not_contains "$PATCH_RO" 'dsh-tool-web' CM03 "patch 不含 tool-web"
  assert_not_contains "$PATCH_RO" '- id: delegation' CM03 "patch 不含 delegation"
  assert_not_contains "$PATCH_RO" 'mcp-enterprise-' CM03 "patch 不含 MCP server"
  LAYOUT_A="$(docker exec "$CT_RO" sh -c 'ls -1 /home/artisan/.dsh/skills 2>/dev/null' || true)"
  LAYOUT_B="$(docker exec "$CT_RO" sh -c 'ls -1 /home/artisan/workspace/enterprise/.claude/skills 2>/dev/null' || true)"
  have "$LAYOUT_A" "enterprise-lifecycle" CM03 "布局 A 仅 lifecycle"
  have "$LAYOUT_B" "enterprise-lifecycle" CM03 "布局 B 仅 lifecycle"
  if docker exec "$CT_RO" sh -c 'test ! -e /home/artisan/workspace/enterprise/scripts/deploy' >/dev/null 2>&1; then
    pass CM03 "无 toolkit（scripts/deploy 不存在）"
  else
    fail CM03 "只读租户出现了 toolkit（scripts/deploy）"
  fi
fi

# ---- CM04 开发租户 -------------------------------------------------------------
echo "== [CM04] 开发租户 =="
CT_DEV="hundred-artisans-u-$DEV_USER"
if [ "$DEV_OK" != "1" ]; then
  fail CM04 "dev 租户不可用，跳过开发能力断言"
else
  have "$(ct_label "$CT_DEV" hundred-artisans.skills)" "enterprise-code-scan,enterprise-deploy,enterprise-lifecycle" CM04 "skills 标签=三件套（排序逗号串）"
  PATCH_DEV="$(ct_role_patch "$CT_DEV")"
  EXPECT_DEV_SHA="$(ct_patch_sha16 "$CT_DEV" || true)"
  if [ -n "$EXPECT_DEV_SHA" ]; then
    have "$(ct_label "$CT_DEV" hundred-artisans.capabilities)" "$EXPECT_DEV_SHA" CM04 "caps 标签=sha256(patch)[:16]"
  else
    fail CM04 "无法计算角色 patch 的 sha256"
  fi
  assert_contains "$PATCH_DEV" 'mode: "workspace-write"' CM04 "patch 含 workspace-write"
  assert_contains "$PATCH_DEV" 'workspaceRoot: "/home/artisan/workspace"' CM04 "patch 重述 workspaceRoot"
  assert_contains "$PATCH_DEV" 'policy: "ask"' CM04 "patch approval policy=ask"
  assert_contains "$PATCH_DEV" 'dsh-tool-bash' CM04 "patch 含 tool-bash"
  assert_contains "$PATCH_DEV" 'dsh-tool-fs-search' CM04 "patch 含 tool-fs-search"
  assert_contains "$PATCH_DEV" 'dsh-tool-web' CM04 "patch 含 tool-web"
  assert_contains "$PATCH_DEV" '- id: delegation' CM04 "patch 含 delegation"
  for server in mcp-enterprise-gitlab mcp-enterprise-oag mcp-enterprise-ops; do
    assert_contains "$PATCH_DEV" "$server" CM04 "patch 含 $server"
  done
  POS_GITLAB="$(printf '%s\n' "$PATCH_DEV" | grep -n 'mcp-enterprise-gitlab' | head -1 | cut -d: -f1)"
  POS_OAG="$(printf '%s\n' "$PATCH_DEV" | grep -n 'mcp-enterprise-oag' | head -1 | cut -d: -f1)"
  POS_OPS="$(printf '%s\n' "$PATCH_DEV" | grep -n 'mcp-enterprise-ops' | head -1 | cut -d: -f1)"
  if [ -n "$POS_GITLAB" ] && [ -n "$POS_OAG" ] && [ -n "$POS_OPS" ] \
    && [ "$POS_GITLAB" -lt "$POS_OAG" ] && [ "$POS_OAG" -lt "$POS_OPS" ]; then
    pass CM04 "MCP 顺序 gitlab→oag→ops"
  else
    fail CM04 "MCP 顺序异常（gitlab=$POS_GITLAB oag=$POS_OAG ops=${POS_OPS}）"
  fi
  for id in plugin-manager tool-plugin-manager ui-plugin-manager ui-settings-plugins; do
    assert_contains "$PATCH_DEV" "- id: $id
  disabled: true" CM04 "插件管理器 $id 被禁用"
  done
  assert_not_contains "$PATCH_DEV" '- id: ui-permission' CM04 "ui-permission 未被禁用"
  LAYOUT_A="$(docker exec "$CT_DEV" sh -c 'ls -1 /home/artisan/.dsh/skills 2>/dev/null' || true)"
  LAYOUT_B="$(docker exec "$CT_DEV" sh -c 'ls -1 /home/artisan/workspace/enterprise/.claude/skills 2>/dev/null' || true)"
  have "$(printf '%s\n' "$LAYOUT_A" | wc -l | tr -d ' ')" "3" CM04 "布局 A 有 3 个 skill"
  have "$(printf '%s\n' "$LAYOUT_B" | wc -l | tr -d ' ')" "3" CM04 "布局 B 有 3 个 skill"
  for item in enterprise-code-scan enterprise-deploy enterprise-lifecycle; do
    assert_contains "$LAYOUT_A" "$item" CM04 "布局 A 含 $item"
    assert_contains "$LAYOUT_B" "$item" CM04 "布局 B 含 $item"
  done
  for entry in jump-deploy enterprise-ops tools/jump-run; do
    if docker exec "$CT_DEV" sh -c "test -x /home/artisan/workspace/enterprise/scripts/deploy/$entry" >/dev/null 2>&1; then
      pass CM04 "toolkit $entry 可执行"
    else
      fail CM04 "toolkit $entry 缺失或不可执行"
    fi
  done
  if docker exec "$CT_DEV" sh -c 'test -f /home/artisan/workspace/enterprise/scripts/deploy/workspace-repos.json' >/dev/null 2>&1; then
    pass CM04 "toolkit workspace-repos.json 存在"
  else
    fail CM04 "toolkit workspace-repos.json 缺失"
  fi
  # 正向确认 allowlist 全部条目都已安装，避免 CM06 的撤销断言在「从未安装」时假通过。
  MISSING_TOOLKIT=""
  for entry in $TOOLKIT_ENTRIES; do
    if docker exec "$CT_DEV" sh -c "test -e /home/artisan/workspace/enterprise/scripts/deploy/$entry" >/dev/null 2>&1; then
      continue
    fi
    MISSING_TOOLKIT="$MISSING_TOOLKIT $entry"
  done
  have "$MISSING_TOOLKIT" "" CM04 "toolkit allowlist 全部条目已安装"
  ID_1="$(ct_id "$CT_DEV")"
  START_1="$(ct_started "$CT_DEV")"
  CODE="$(curl -sS -o /dev/null -w '%{http_code}' -L --max-time 20 \
    -b "$DEV_JAR" -c "$DEV_JAR" "$BASE_URL/t/$DEV_USER/" 2>/dev/null || true)"
  have "$CODE" "200" CM04 "连续第二次进入工作区 200"
  ID_2="$(ct_id "$CT_DEV")"
  START_2="$(ct_started "$CT_DEV")"
  if [ -n "$START_1" ] && [ -n "$START_2" ]; then
    have "$START_2" "$START_1" CM04 "快路径未重建（StartedAt 不变）"
  else
    fail CM04 "无法读取容器 StartedAt（before=$START_1 after=${START_2}）"
  fi
  if [ -n "$ID_1" ] && [ -n "$ID_2" ]; then
    have "$ID_2" "$ID_1" CM04 "快路径容器 id 不变"
  else
    fail CM04 "无法读取容器 id（before=$ID_1 after=${ID_2}）"
  fi
fi

# ---- CM05 skills-only 租户 -----------------------------------------------------
echo "== [CM05] skills-only 租户 =="
CT_REL="hundred-artisans-u-$REL_USER"
if [ "$REL_OK" != "1" ]; then
  fail CM05 "rel 租户不可用，跳过 skills-only 断言"
else
  have "$(ct_label "$CT_REL" hundred-artisans.skills)" "enterprise-ticket" CM05 "skills 标签=enterprise-ticket"
  assert_not_contains "$(ct_env "$CT_REL")" "HA_ROLE_PATCH_B64=" CM05 "容器无 HA_ROLE_PATCH_B64"
  have "$(ct_label "$CT_REL" hundred-artisans.capabilities)" "" CM05 "caps 标签为空串"
  if docker exec "$CT_REL" sh -c 'test -x /home/artisan/workspace/enterprise/scripts/deploy/jump-deploy' >/dev/null 2>&1; then
    pass CM05 "toolkit 门槛生效（jump-deploy 可执行）"
  else
    fail CM05 "toolkit 门槛未生效（jump-deploy 缺失）"
  fi
  if docker exec "$CT_REL" sh -c 'printf capmx-sentinel > /home/artisan/capmx-sentinel' >/dev/null 2>&1; then
    pass CM05 "写入 home 卷哨兵文件"
  else
    fail CM05 "写入 home 卷哨兵文件失败"
  fi
  have "$(docker exec "$CT_REL" sh -c 'cat /home/artisan/capmx-sentinel 2>/dev/null' || true)" \
    "capmx-sentinel" CM05 "哨兵文件可读"
fi

# ---- CM06 角色变更（skills） ---------------------------------------------------
echo "== [CM06] 角色变更（skills） =="
if [ "$REL_OK" != "1" ] || [ -z "$ROLE_REL_ID" ]; then
  fail CM06 "rel 租户或角色不可用，跳过 skills 变更断言"
else
  ID_BEFORE="$(ct_id "$CT_REL")"
  if docker exec "$CT_REL" sh -c 'printf user-owned > /home/artisan/workspace/enterprise/scripts/deploy/user-owned-file' >/dev/null 2>&1; then
    pass CM06 "写入用户自建 toolkit 文件"
  else
    fail CM06 "写入用户自建 toolkit 文件失败"
  fi

  put_caps "$ROLE_REL_ID" '{"skills":["enterprise-launch-merge"]}' CM06 "PUT skills=enterprise-launch-merge"
  if wait_workspace "$REL_USER" "$REL_JAR" CM06; then
    pass CM06 "skills 变更后工作区恢复 200"
  else
    fail CM06 "skills 变更后工作区未恢复（最后=${LAST_WS_CODE}）"
  fi
  ID_AFTER="$(ct_id "$CT_REL")"
  if [ -n "$ID_BEFORE" ] && [ -n "$ID_AFTER" ] && [ "$ID_BEFORE" != "$ID_AFTER" ]; then
    pass CM06 "容器已重建（id 变化）"
  else
    fail CM06 "容器未重建（$ID_BEFORE → ${ID_AFTER}）"
  fi
  LAYOUT_A="$(docker exec "$CT_REL" sh -c 'ls -1 /home/artisan/.dsh/skills 2>/dev/null' || true)"
  LAYOUT_B="$(docker exec "$CT_REL" sh -c 'ls -1 /home/artisan/workspace/enterprise/.claude/skills 2>/dev/null' || true)"
  assert_not_contains "$LAYOUT_A" "enterprise-ticket" CM06 "布局 A 已清理 enterprise-ticket"
  assert_not_contains "$LAYOUT_B" "enterprise-ticket" CM06 "布局 B 已清理 enterprise-ticket"
  assert_contains "$LAYOUT_A" "enterprise-launch-merge" CM06 "布局 A 已安装 launch-merge"
  assert_contains "$LAYOUT_B" "enterprise-launch-merge" CM06 "布局 B 已安装 launch-merge"
  if docker exec "$CT_REL" sh -c 'test -x /home/artisan/workspace/enterprise/scripts/deploy/jump-deploy' >/dev/null 2>&1; then
    pass CM06 "toolkit 保留（launch-merge 仍过门槛）"
  else
    fail CM06 "toolkit 丢失"
  fi
  have "$(ct_label "$CT_REL" hundred-artisans.capabilities)" "" CM06 "caps 标签仍为空"

  ID_BEFORE="$ID_AFTER"
  put_caps "$ROLE_REL_ID" '{"skills":["enterprise-lifecycle"]}' CM06 "PUT skills=enterprise-lifecycle（无 toolkit 门槛）"
  if wait_workspace "$REL_USER" "$REL_JAR" CM06; then
    pass CM06 "再次变更后工作区恢复 200"
  else
    fail CM06 "再次变更后工作区未恢复（最后=${LAST_WS_CODE}）"
  fi
  ID_AFTER="$(ct_id "$CT_REL")"
  if [ -n "$ID_BEFORE" ] && [ -n "$ID_AFTER" ] && [ "$ID_BEFORE" != "$ID_AFTER" ]; then
    pass CM06 "容器再次重建（id 变化）"
  else
    fail CM06 "容器未再次重建（$ID_BEFORE → ${ID_AFTER}）"
  fi
  LAYOUT_A="$(docker exec "$CT_REL" sh -c 'ls -1 /home/artisan/.dsh/skills 2>/dev/null' || true)"
  LAYOUT_B="$(docker exec "$CT_REL" sh -c 'ls -1 /home/artisan/workspace/enterprise/.claude/skills 2>/dev/null' || true)"
  have "$LAYOUT_A" "enterprise-lifecycle" CM06 "布局 A 仅 lifecycle"
  have "$LAYOUT_B" "enterprise-lifecycle" CM06 "布局 B 仅 lifecycle"
  if docker exec "$CT_REL" sh -c 'test -f /home/artisan/workspace/enterprise/scripts/deploy/.hundred-artisans-managed && test ! -s /home/artisan/workspace/enterprise/scripts/deploy/.hundred-artisans-managed' >/dev/null 2>&1; then
    pass CM06 "toolkit manifest 已清空"
  else
    fail CM06 "toolkit manifest 未清空"
  fi
  for entry in $TOOLKIT_ENTRIES; do
    if docker exec "$CT_REL" sh -c "test ! -e /home/artisan/workspace/enterprise/scripts/deploy/$entry" >/dev/null 2>&1; then
      pass CM06 "托管 toolkit 条目已撤销（${entry}）"
    else
      fail CM06 "托管 toolkit 条目仍在（${entry}）"
    fi
  done
  have "$(docker exec "$CT_REL" sh -c 'cat /home/artisan/workspace/enterprise/scripts/deploy/user-owned-file 2>/dev/null' || true)" \
    "user-owned" CM06 "用户自建 toolkit 文件保留"
  have "$(docker exec "$CT_REL" sh -c 'cat /home/artisan/capmx-sentinel 2>/dev/null' || true)" \
    "capmx-sentinel" CM06 "home 哨兵文件保留"
  have "$(ct_label "$CT_REL" hundred-artisans.capabilities)" "" CM06 "caps 标签始终为空"
fi

# ---- CM07 角色变更（能力） -----------------------------------------------------
echo "== [CM07] 角色变更（能力） =="
if [ "$REL_OK" != "1" ] || [ -z "$ROLE_REL_ID" ]; then
  fail CM07 "rel 租户或角色不可用，跳过能力变更断言"
else
  ID_BEFORE="$(ct_id "$CT_REL")"
  SKILLS_BEFORE="$(ct_label "$CT_REL" hundred-artisans.skills)"
  CAPS_BEFORE="$(ct_label "$CT_REL" hundred-artisans.capabilities)"

  REL_CAPS_WITH_FIELDS='{"sandboxMode":"workspace-write","approvalPolicy":"ask","shell":true,"webAccess":true,"subagents":false,"pluginInstall":false,"tools":["bash","read","write","edit","grep","glob"],"mcpServers":["enterprise-gitlab"],"skills":["enterprise-lifecycle"]}'
  put_caps "$ROLE_REL_ID" "$REL_CAPS_WITH_FIELDS" CM07 "PUT 同一角色增加能力（skills 不变）"
  if wait_workspace "$REL_USER" "$REL_JAR" CM07; then
    pass CM07 "能力变更后工作区恢复 200"
  else
    fail CM07 "能力变更后工作区未恢复（最后=${LAST_WS_CODE}）"
  fi
  ID_AFTER="$(ct_id "$CT_REL")"
  if [ -n "$ID_BEFORE" ] && [ -n "$ID_AFTER" ] && [ "$ID_BEFORE" != "$ID_AFTER" ]; then
    pass CM07 "容器已重建（id 变化）"
  else
    fail CM07 "容器未重建（$ID_BEFORE → ${ID_AFTER}）"
  fi
  have "$(ct_label "$CT_REL" hundred-artisans.skills)" "$SKILLS_BEFORE" CM07 "skills 标签不变"
  CAPS_AFTER="$(ct_label "$CT_REL" hundred-artisans.capabilities)"
  EXPECT_CAPS_SHA="$(ct_patch_sha16 "$CT_REL" || true)"
  if [ -n "$EXPECT_CAPS_SHA" ]; then
    have "$CAPS_AFTER" "$EXPECT_CAPS_SHA" CM07 "caps 标签=sha256(patch)[:16]"
  else
    fail CM07 "无法计算角色 patch 的 sha256"
  fi
  if [ "$CAPS_AFTER" != "$CAPS_BEFORE" ]; then
    pass CM07 "caps 标签发生变化"
  else
    fail CM07 "caps 标签未变化（${CAPS_BEFORE}）"
  fi
  DUMP_RC=0
  timeout 60 docker exec "$CT_REL" sh -c \
    'f=$(ls /tmp/team-role.patch.* 2>/dev/null | head -1); [ -n "$f" ] || exit 9; dsh --profile web --patch "$f" --dump-config >/dev/null 2>&1' \
    >/dev/null 2>&1 || DUMP_RC=$?
  have "$DUMP_RC" "0" CM07 "容器内 dsh --profile web --patch <file> --dump-config rc=0"

  ID_BEFORE="$ID_AFTER"
  put_caps "$ROLE_REL_ID" '{"skills":["enterprise-ticket"]}' CM07 "再改 skills（回到 skills-only）"
  if wait_workspace "$REL_USER" "$REL_JAR" CM07; then
    pass CM07 "skills-only 回退后工作区恢复 200"
  else
    fail CM07 "skills-only 回退后工作区未恢复（最后=${LAST_WS_CODE}）"
  fi
  ID_AFTER="$(ct_id "$CT_REL")"
  if [ -n "$ID_BEFORE" ] && [ -n "$ID_AFTER" ] && [ "$ID_BEFORE" != "$ID_AFTER" ]; then
    pass CM07 "容器再次重建（id 变化）"
  else
    fail CM07 "容器未再次重建（$ID_BEFORE → ${ID_AFTER}）"
  fi
  assert_not_contains "$(ct_env "$CT_REL")" "HA_ROLE_PATCH_B64=" CM07 "patch 环境变量消失"
  have "$(ct_label "$CT_REL" hundred-artisans.capabilities)" "" CM07 "caps 标签清空"
  have "$(ct_label "$CT_REL" hundred-artisans.skills)" "enterprise-ticket" CM07 "skills 标签=enterprise-ticket"
  have "$(docker exec "$CT_REL" sh -c 'cat /home/artisan/capmx-sentinel 2>/dev/null' || true)" \
    "capmx-sentinel" CM07 "home 哨兵文件保留"
  if docker volume inspect "hundred-artisans-home-$REL_ID" >/dev/null 2>&1; then
    pass CM07 "命名卷 hundred-artisans-home-$REL_ID 保留"
  else
    fail CM07 "命名卷 hundred-artisans-home-$REL_ID 丢失"
  fi
fi

# ---- CM08 清理 -----------------------------------------------------------------
echo "== [CM08] 清理 =="

disable_and_delete_user() { # <user> <uid> <scene>
  local user="$1" uid="$2" scene="$3" i=0 code
  if [ -z "$uid" ]; then
    fail "$scene" "停用/删除用户 ${user}（id 未知）"
    return 0
  fi
  JAR="$ADMIN_JAR"
  code="$(api PATCH "/api/admin/users/$uid" '{"status":"disabled"}')"
  have "$code" "200" "$scene" "停用用户 $user"
  while [ "$i" -lt 10 ]; do
    ct_running "hundred-artisans-u-$user" || break
    i=$((i + 1)); sleep 1
  done
  if ct_running "hundred-artisans-u-$user"; then
    fail "$scene" "停用后容器仍在运行（${user}）"
  else
    pass "$scene" "停用后容器已停止（${user}）"
  fi
  code="$(api DELETE "/api/admin/users/$uid" "{\"confirm\":$(json_quote "$user")}")"
  have "$code" "204" "$scene" "删除用户 $user"
  i=0
  while [ "$i" -lt 10 ]; do
    ct_exists "hundred-artisans-u-$user" || break
    i=$((i + 1)); sleep 1
  done
  if ct_exists "hundred-artisans-u-$user"; then
    fail "$scene" "删除后容器仍存在（${user}）"
  else
    pass "$scene" "删除后容器已移除（${user}）"
  fi
  if docker volume inspect "hundred-artisans-home-$uid" >/dev/null 2>&1; then
    i=0
    while [ "$i" -lt 10 ]; do
      docker volume rm "hundred-artisans-home-$uid" >/dev/null 2>&1 && break
      i=$((i + 1)); sleep 1
    done
  fi
  if docker volume inspect "hundred-artisans-home-$uid" >/dev/null 2>&1; then
    fail "$scene" "home 卷仍存在（hundred-artisans-home-${uid}）"
  else
    pass "$scene" "home 卷已删除（hundred-artisans-home-${uid}）"
  fi
}

delete_role_by_id() { # <role-id> <name> <scene>
  local rid="$1" name="$2" scene="$3" code
  if [ -z "$rid" ]; then
    fail "$scene" "删除角色 ${name}（id 未知）"
    return 0
  fi
  JAR="$ADMIN_JAR"
  code="$(api DELETE "/api/admin/roles/$rid")"
  have "$code" "204" "$scene" "删除角色 $name"
}

disable_and_delete_user "$RO_USER" "$RO_ID" CM08
disable_and_delete_user "$DEV_USER" "$DEV_ID" CM08
disable_and_delete_user "$REL_USER" "$REL_ID" CM08

# 子角色先删，父角色最后删。
delete_role_by_id "$ROLE_RO_ID" "$ROLE_RO" CM08
delete_role_by_id "$ROLE_DEV_ID" "$ROLE_DEV" CM08
delete_role_by_id "$ROLE_REL_ID" "$ROLE_REL" CM08
delete_role_by_id "$ROLE_PARENT_ID" "$ROLE_PARENT" CM08

# 最终兜底（幂等）：只按本轮精确名字清理。
cleanup_all || true

JAR="$ADMIN_JAR"
USERS_CODE="$(api GET /api/admin/users)"
have "$USERS_CODE" "200" CM08 "最终用户列表可读"
if [ "$USERS_CODE" = "200" ]; then
  LEFT_USERS="$(json_values "$API_BODY" users username | grep -E '^capmx[0-9a-f]{8}(ro|dev|rel)$' || true)"
else
  LEFT_USERS="<用户列表读取失败>"
fi
have "$LEFT_USERS" "" CM08 "无 capmx 用户残留"
ROLES_CODE="$(api GET /api/admin/roles)"
have "$ROLES_CODE" "200" CM08 "最终角色列表可读"
if [ "$ROLES_CODE" = "200" ]; then
  LEFT_ROLES="$(json_values "$API_BODY" roles name | grep -E '^capmx-[0-9a-f]{8}-(parent|ro|dev|rel)$' || true)"
else
  LEFT_ROLES="<角色列表读取失败>"
fi
have "$LEFT_ROLES" "" CM08 "无 capmx 角色残留"
LEFT_CT="$(docker ps -a --format '{{.Names}}' 2>/dev/null | grep -E '^hundred-artisans-u-capmx[0-9a-f]{8}(ro|dev|rel)$' || true)"
have "$LEFT_CT" "" CM08 "无 capmx 容器残留"
LEFT_VOL=""
for uid in "$RO_ID" "$DEV_ID" "$REL_ID"; do
  [ -n "$uid" ] || continue
  if docker volume inspect "hundred-artisans-home-$uid" >/dev/null 2>&1; then
    LEFT_VOL="$LEFT_VOL hundred-artisans-home-$uid"
  fi
done
have "$LEFT_VOL" "" CM08 "无 capmx home 卷残留"

# 释放串行锁并验证：关闭 fd 9 即解锁。不用 flock -n 探测——等待中的实例可能在
# 关闭瞬间接管锁，从而把「已释放」误报成失败。这里只验证本进程的 fd 9 确实关闭。
exec 9>&- 2>/dev/null || true
if ( : >&9 ) 2>/dev/null; then
  fail CM08 "capmx.lock 文件描述符 9 未关闭"
else
  pass CM08 "capmx.lock 已释放（fd 9 已关闭）"
fi

if summary; then
  echo "CAPMX_ALL_PASS"
  exit 0
fi
echo "CAPMX_HAS_FAILURES"
exit 1
REMOTE

# ---- 渲染：头部注入本机算好的值，正文 + helper 原样拼接 -------------------------
{
  printf '#!/bin/bash\n'
  printf 'BASE_URL=%q\n' "$BASE_URL"
  printf 'HEALTH_URL=%q\n' "$HEALTH_URL"
  printf 'STAGE_DIR=%q\n' "$STAGE_DIR"
  printf 'SUBDIR=%q\n' "$SUBDIR"
  printf 'RUNTIME_IMAGE=%q\n' "$RUNTIME_IMAGE"
  printf 'RO_USER=%q\n' "$RO_USER"
  printf 'DEV_USER=%q\n' "$DEV_USER"
  printf 'REL_USER=%q\n' "$REL_USER"
  printf 'ROLE_PARENT=%q\n' "$ROLE_PARENT"
  printf 'ROLE_RO=%q\n' "$ROLE_RO"
  printf 'ROLE_DEV=%q\n' "$ROLE_DEV"
  printf 'ROLE_REL=%q\n' "$ROLE_REL"
  printf 'ADMIN_PW_NAME=%q\n' "$(basename "$ADMIN_PW_LOCAL")"
  printf 'RO_PW_NAME=%q\n' "$(basename "$RO_PW_LOCAL")"
  printf 'DEV_PW_NAME=%q\n' "$(basename "$DEV_PW_LOCAL")"
  printf 'REL_PW_NAME=%q\n' "$(basename "$REL_PW_LOCAL")"
  cat "$ROOT/scripts/dev/lib/e2e-remote-helpers.sh"
  printf '\n'
  cat "$WORK/remote_capmx.sh"
} > "$WORK/remote_capmx.rendered.sh"
chmod 700 "$WORK/remote_capmx.rendered.sh"

bash -n "$WORK/remote_capmx.rendered.sh" || {
  echo "FAIL: 生成的远端脚本语法错误" >&2
  exit 1
}
grep -q '^BASE_URL=.*http' "$WORK/remote_capmx.rendered.sh" || {
  echo "FAIL: 远端脚本缺少 BASE_URL" >&2
  exit 1
}
grep -q 'CAPMX_ALL_PASS' "$WORK/remote_capmx.rendered.sh" || {
  echo "FAIL: 远端脚本缺少成功标记" >&2
  exit 1
}

echo "== 在 $HOST 上执行能力矩阵 E2E（${BASE_URL}，run=${RUN_ID}） =="
OUT="$(remote_ok "$HOST" sudo "$WORK/remote_capmx.rendered.sh")" || true
printf '%s\n' "$OUT"
if ! printf '%s\n' "$OUT" | grep -q '^CAPMX_ALL_PASS$'; then
  echo "存在失败用例或前置不可用，见上方 FAIL 行。" >&2
  exit 1
fi
echo "能力矩阵用例全部通过（run=${RUN_ID}）。"
