#!/usr/bin/env bash
# e2e-sso.sh — SSO（OIDC）专项 E2E（S00–S11）。
#
# 与 e2e-kb.sh / e2e-user-scenarios.sh 一样：本机只做编排（生成远端脚本、经
# JumpServer 上传/执行），真正的断言在 dev 机（默认 34.192）上以 sudo 运行，
# 走 36.241:18084 的真实链路。
#
# 覆盖场景：
#   S00 前置：迁移 013、HA_SSO_ALLOW_HTTP、管理员登录、角色
#   S01 在网关容器内启动 mock OIDC（随机端口，坐 127.0.0.1）
#   S02 创建身份源（列表/轮换不回显 secret、审计无 secret 字段、连通性测试）
#   S03 匿名 /api/auth/sso/providers 列出启用身份源
#   S04 完整授权码流程（start → authorize → callback → 会话），自动建号角色正确；
#       二次登录复用同一账号；重放回调被拒
#   S05 关闭自动建号时未关联用户被拒（sso_account_not_linked，保留 redirect）
#   S06 state 缺 cookie / 篡改被拒（重放见 S04）
#   S07 停用后 start 404 且匿名列表隐藏；再启用
#   S08 非管理员 403；缺 CSRF 403
#   S09 删除有关联 identity 的身份源 409；无关联的可删
#   S10 停用用户 SSO 拒绝
#   S11 清理（用户/身份源/mock）并核对审计
#
# mock OIDC 由 scripts/dev/tools/mock-oidc-server.mjs 提供，docker cp 进网关容器后
# 以 `docker exec -d` 启动；运行时镜像没有 curl，authorize/_config 通过
# scripts/dev/tools/mock-oidc-drive.mjs 在容器内用 Node fetch 驱动。
#
# 不打印任何密码、口令或会话材料；所有临时值只存在于变量与 0700 目录文件。
#
# 用法：
#   scripts/dev/e2e-sso.sh
#
# 可覆盖环境变量（与既有 E2E 一致）：
#   BASE_URL=http://198.51.100.20:18084   HOST=198.51.100.10
#   SUBDIR=hundred-artisans                             ADMIN_PW_FILE=~/.hundred-artisans-plan02-admin.pw
#   CONTAINER=hundred-artisans-plan02-gateway      DEPLOY_TOOLS_DIR=<enterprise>/scripts/deploy
#
# 前置：
#   - dev 已部署含迁移 013 的 gateway（hundred-artisans-gateway:local）；
#   - dev compose .env 已设 HA_SSO_ALLOW_HTTP=1（mock IdP 是 http）；
#   - 管理员密码文件为完成首次改密后的密码；dev 至少有种子角色（优先「开发」）；
#   - 与 e2e-user-scenarios.sh / e2e-kb.sh / e2e-tenant.sh / e2e-capability-matrix.sh
#     **不得并发**，请在既有套件结束后排队执行。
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
STAGE="e2e-sso-$(openssl rand -hex 4)"
STAGE_DIR="/tmp/$SUBDIR/$STAGE"
STAGE_REL="$SUBDIR/$STAGE"
STAGE_PENDING=0

# 跨轮次唯一：slug 固定格式、用户名取 preferred_username 以便自动建号可预期。
RUN_ID="e2e-sso-$(date +%Y%m%d%H%M%S)-$(openssl rand -hex 3)"
SLUG="e2e-sso-$(openssl rand -hex 3)"
SLUG2="e2e-sso-b-$(openssl rand -hex 3)"
USER_AUTO="e2esso$(openssl rand -hex 3)"
USER_TEMP="e2esu$(openssl rand -hex 3)"

remote_ok() { # <ip> <sudo|plain> <script>
  local ip="$1" mode="$2" script="$3" out
  # stderr 一并捕获：跳跃机/expect 层的错误（OTP 超时、资产搜索失败）必须出现在
  # E2E 日志里，否则远端脚本没跑起来时只会留下空白输出。
  if [ "$mode" = "sudo" ]; then
    out="$("$JUMP_RUN_BIN" "$ip" --sudo "$script" 2>&1)"
  else
    out="$("$JUMP_RUN_BIN" "$ip" "$script" 2>&1)"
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
"$JUMP_PUT_BIN" "$HOST" "$STAGE_REL" \
  "$ADMIN_PW" \
  "$ROOT/scripts/dev/tools/mock-oidc-server.mjs" \
  "$ROOT/scripts/dev/tools/mock-oidc-drive.mjs" >/dev/null

cat > "$WORK/remote_sso.sh" <<'REMOTE'
set -uo pipefail   # 用例互相独立：单个失败不中断，最后统一汇总
ADMIN_PW_FILE="$STAGE_DIR/$ADMIN_PW_NAME"
WORK="$(mktemp -d)"; chmod 700 "$WORK"
API_BODY="$WORK/body.json"
ADMIN_JAR="$WORK/admin.jar"
JAR="$ADMIN_JAR"
ROLE_ID=""
PROVIDER_ID=""
PROVIDER2_ID=""
USER_ID=""
TEMP_ID=""
MOCK_STARTED=0
PROVIDER1_CREATED=0
PROVIDER2_CREATED=0
MOCK_PORT=$(( 9100 + 0x$(openssl rand -hex 2) % 300 ))
MOCK_BASE="http://127.0.0.1:$MOCK_PORT"
SUBJECT="e2e-sub-$(openssl rand -hex 6)"
SUBJECT2="e2e-sub2-$(openssl rand -hex 6)"
FLOW1_JAR="$WORK/flow1.jar"
FLOW2_JAR="$WORK/flow2.jar"
FLOW3_JAR="$WORK/flow3.jar"
MISS_JAR="$WORK/miss.jar"
NOC_JAR="$WORK/noc.jar"
TAMP_JAR="$WORK/tamp.jar"
DIS_JAR="$WORK/dis.jar"
TEMP_JAR="$WORK/temp.jar"

get_pw() { tr -d '\r\n' < "$1"; }

header_location() { # <header-file>
  awk 'BEGIN{IGNORECASE=1} /^location:[ ]*/{sub(/\r$/,""); sub(/^[^:]*:[ ]*/,""); print; exit}' "${1-}" 2>/dev/null
}

# 容器内 mock 驱动（运行时镜像没有 curl）。
drive() { docker exec -i -e MOCK_OIDC_BASE="$MOCK_BASE" "$CONTAINER" node /tmp/mock-oidc-drive.mjs "$@"; }

# 只读 DB 标量查询；SQL 只含测试标识符，不含任何密码/secret。
db_scalar() { # <sql>
  docker exec "$CONTAINER" node -e "const D=require('better-sqlite3');const db=new D('/data/hundred-artisans.db',{readonly:true});const row=db.prepare(process.argv[1]).get();console.log(row?Object.values(row)[0]:'');db.close()" "$1" 2>/dev/null | tr -d '\r'
}

# GET（不跟 302），返回状态码，响应头写入 <header-file>。
http_get() { # <jar|-> <url> <header-file>
  local jar="$1" url="$2" hdr="$3"
  if [ "$jar" = "-" ]; then
    curl -sS -o /dev/null -D "$hdr" -w '%{http_code}' --max-time 30 "$url" 2>/dev/null
  else
    curl -sS -o /dev/null -D "$hdr" -w '%{http_code}' --max-time 30 -b "$jar" -c "$jar" "$url" 2>/dev/null
  fi
}

mock_config() { # <subject> <email> <name> <preferred-username>
  local cfg
  cfg="$(jq -cn --arg s "$1" --arg e "$2" --arg n "$3" --arg p "$4" \
    '{subject:$s,email:$e,name:$n,preferredUsername:$p}')"
  printf '%s' "$cfg" | drive config >/dev/null
}

# 失败/中断路径的兜底清理：只操作本轮创建的用户/身份源/mock，全部 best-effort。
cleanup() {
  JAR="$ADMIN_JAR"
  delete_user() { # <id> <username>
    [ -n "${1-}" ] || return 0
    api PATCH "/api/admin/users/$1" '{"status":"disabled"}' >/dev/null 2>&1 || true
    api DELETE "/api/admin/users/$1" "$(jq -cn --arg u "$2" '{confirm:$u}')" >/dev/null 2>&1 || true
  }
  delete_user "$TEMP_ID" "$USER_TEMP"
  delete_user "$USER_ID" "$USER_AUTO"
  # 身份源：有关联 identity 时删除会 409，best-effort 忽略。
  [ -n "$PROVIDER2_ID" ] && api DELETE "/api/admin/identity-providers/$PROVIDER2_ID" >/dev/null 2>&1 || true
  [ -n "$PROVIDER_ID" ] && api DELETE "/api/admin/identity-providers/$PROVIDER_ID" >/dev/null 2>&1 || true
  docker exec -i -e MOCK_OIDC_BASE="$MOCK_BASE" "$CONTAINER" \
    node /tmp/mock-oidc-drive.mjs kill >/dev/null 2>&1 || true
  docker exec -u 0 "$CONTAINER" rm -f /tmp/mock-oidc-server.mjs /tmp/mock-oidc-drive.mjs >/dev/null 2>&1 || true
  rm -rf "$WORK"
  shred -u "$ADMIN_PW_FILE" 2>/dev/null || true
}
trap cleanup EXIT
chmod 600 "$ADMIN_PW_FILE" 2>/dev/null || true

# ---- S00 前置：依赖、并发预检、串行锁、迁移与环境、管理员登录 ------------------
echo "== [S00] 前置检查 =="
for bin in jq python3 curl flock openssl docker; do
  command -v "$bin" >/dev/null 2>&1 || {
    echo "FAIL S00 缺少命令：$bin"
    exit 1
  }
done
if [ "$(id -u)" != "0" ]; then
  echo "FAIL S00 需要 root 权限（请经 jump-run --sudo 执行）"
  exit 1
fi

LOCK_DIR="/run/hundred-artisans-e2e-sso"
if [ -L "$LOCK_DIR" ]; then
  echo "FAIL S00 锁目录是符号链接：$LOCK_DIR"
  exit 1
fi
mkdir -p "$LOCK_DIR" || {
  echo "FAIL S00 无法创建锁目录：$LOCK_DIR"
  exit 1
}
chown root:root "$LOCK_DIR" 2>/dev/null || true
chmod 700 "$LOCK_DIR" 2>/dev/null || true
LOCK_FILE="$LOCK_DIR/sso.lock"
if [ -L "$LOCK_FILE" ] || { [ -e "$LOCK_FILE" ] && [ ! -f "$LOCK_FILE" ]; }; then
  echo "FAIL S00 锁文件不可信：$LOCK_FILE"
  exit 1
fi
exec 9>>"$LOCK_FILE" || {
  echo "FAIL S00 无法打开锁文件：$LOCK_FILE"
  exit 1
}
if ! flock -w 60 9; then
  echo "FAIL S00 等待 $LOCK_FILE 超时（另一个 e2e-sso 实例仍在运行）"
  exit 1
fi

case "$STAGE_DIR" in
  "/tmp/$SUBDIR"/e2e-sso-*) ;;
  *)
    echo "FAIL S00 暂存目录路径不符合预期：$STAGE_DIR"
    exit 1
    ;;
esac
if [ -L "$STAGE_DIR" ] || [ ! -d "$STAGE_DIR" ]; then
  echo "FAIL S00 暂存目录不存在或是符号链接：$STAGE_DIR"
  exit 1
fi
if [ -L "$ADMIN_PW_FILE" ] || [ ! -f "$ADMIN_PW_FILE" ]; then
  echo "FAIL S00 管理员密码文件不存在或是符号链接：$ADMIN_PW_FILE"
  exit 1
fi
chmod 700 "$STAGE_DIR" 2>/dev/null || true
chmod 600 "$ADMIN_PW_FILE" 2>/dev/null || true
for f in mock-oidc-server.mjs mock-oidc-drive.mjs; do
  if [ ! -f "$STAGE_DIR/$f" ]; then
    echo "FAIL S00 暂存目录缺少 $f"
    exit 1
  fi
done

have "$(db_scalar "select count(*) as c from schema_migrations where version = '013-identity-providers.sql'")" \
  "1" S00 "迁移 013 已应用"
have "$(db_scalar "select name from sqlite_master where type='table' and name='identity_providers'")" \
  "identity_providers" S00 "identity_providers 表就位"
have "$(db_scalar "select name from sqlite_master where type='table' and name='user_identities'")" \
  "user_identities" S00 "user_identities 表就位"
have "$(db_scalar "select name from sqlite_master where type='table' and name='sso_login_states'")" \
  "sso_login_states" S00 "sso_login_states 表就位"

ENV_ALLOW="$(docker exec "$CONTAINER" printenv HA_SSO_ALLOW_HTTP 2>/dev/null | tr -d '\r' || true)"
have "$ENV_ALLOW" "1" S00 "容器内 HA_SSO_ALLOW_HTTP=1（mock IdP 是 http）"

ADMIN_PW="$(get_pw "$ADMIN_PW_FILE")"
C=$(login admin "$ADMIN_PW" "$ADMIN_JAR")
have "$C" "200" S00 "管理员登录成功"
if [ "$C" != "200" ]; then
  echo
  summary
  exit 1
fi

C=$(api GET /api/admin/roles)
have "$C" "200" S00 "角色列表可用"
ROLE_ID=$(jq -r '[.roles[] | select(.name == "开发")][0].id // empty' "$API_BODY" 2>/dev/null || true)
if [ -z "$ROLE_ID" ]; then
  ROLE_ID=$(jq -r '[.roles[] | select(.kind != "admin")][0].id // empty' "$API_BODY" 2>/dev/null || true)
  [ -n "$ROLE_ID" ] && echo "INFO [S00] 未找到「开发」角色，回退到首个非管理员角色 id=${ROLE_ID}"
fi
if [ -z "$ROLE_ID" ]; then
  fail S00 "没有可用的非管理员角色"
  echo
  summary
  exit 1
fi

C=$(curl -sS -o "$API_BODY" -w '%{http_code}' --max-time 30 "$BASE_URL/api/auth/sso/providers" 2>/dev/null)
have "$C" "200" S00 "匿名 SSO providers 接口可用（迁移 013 已上线）"

# ---- S01 启动 mock OIDC --------------------------------------------------------
echo "== [S01] 启动 mock OIDC =="
docker cp "$STAGE_DIR/mock-oidc-server.mjs" "$CONTAINER:/tmp/mock-oidc-server.mjs" >/dev/null
docker cp "$STAGE_DIR/mock-oidc-drive.mjs" "$CONTAINER:/tmp/mock-oidc-drive.mjs" >/dev/null
docker exec -u 0 "$CONTAINER" chmod 644 /tmp/mock-oidc-server.mjs /tmp/mock-oidc-drive.mjs
# 清掉上一轮可能残留的 mock（不同端口的多实例也要收掉）。
docker exec -i -e MOCK_OIDC_BASE="$MOCK_BASE" "$CONTAINER" \
  node /tmp/mock-oidc-drive.mjs kill >/dev/null 2>&1 || true
docker exec -d -e MOCK_OIDC_PORT="$MOCK_PORT" -e MOCK_OIDC_ISSUER="$MOCK_BASE" \
  "$CONTAINER" node /tmp/mock-oidc-server.mjs
for _ in $(seq 1 40); do
  if docker exec -i -e MOCK_OIDC_BASE="$MOCK_BASE" "$CONTAINER" \
    node /tmp/mock-oidc-drive.mjs health >/dev/null 2>&1; then
    MOCK_STARTED=1
    break
  fi
  sleep 0.25
done
have "$MOCK_STARTED" "1" S01 "mock OIDC 已在容器内就绪（127.0.0.1:${MOCK_PORT}）"

# ---- S02 创建身份源 ------------------------------------------------------------
echo "== [S02] 身份源管理 =="
SECRET1="$(openssl rand -hex 16)"
C=$(api POST /api/admin/identity-providers "$(jq -cn \
  --arg s "$SLUG" --arg i "$MOCK_BASE" --arg sec "$SECRET1" --argjson r "$ROLE_ID" \
  '{slug:$s,name:"E2E Mock 企业登录",issuer:$i,clientId:"e2e-client",clientSecret:$sec,
    tokenAuthMethod:"client_secret_post",scopes:["openid","profile","email"],
    autoProvision:true,defaultRoleId:$r}')")
have "$C" "201" S02 "创建身份源（自动建号 + 开发角色）"
PROVIDER_ID="$(json_field "$API_BODY" provider.id)"
if [ -n "$PROVIDER_ID" ]; then
  PROVIDER1_CREATED=1
  pass S02 "身份源 id=${PROVIDER_ID}"
else
  fail S02 "创建响应缺少身份源 id"
fi
have "$(json_field "$API_BODY" provider.autoProvision)" "true" S02 "身份源开启自动建号"

C=$(api GET /api/admin/identity-providers)
have "$C" "200" S02 "身份源列表可用"
LIST_BODY="$(cat "$API_BODY")"
assert_contains "$LIST_BODY" "\"$SLUG\"" S02 "列表包含新建身份源"
assert_contains "$LIST_BODY" "\"issuer\":\"$MOCK_BASE\"" S02 "issuer 去尾斜杠保存"
case "$LIST_BODY" in
  # 注意 tokenAuthMethod 的合法值 client_secret_post 会出现在列表里，不能拿
  # `client_secret` 当泄漏标记；只看 camelCase 字段名、密文列与 secret 值本身。
  *clientSecret*|*ciphertext*|*"$SECRET1"*)
    fail S02 "列表不回显 client secret（发现字段或值）" ;;
  *)
    pass S02 "列表不回显 client secret（无字段、无值）" ;;
esac
have "$(db_scalar "select count(*) as c from identity_providers where slug = '$SLUG' and enabled = 1")" \
  "1" S02 "数据库身份源已启用"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'identity_provider.create' and target = '$SLUG'")" \
  "1" S02 "审计记录 identity_provider.create"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'identity_provider.create' and target = '$SLUG' and (detail_json like '%clientSecret%' or detail_json like '%ciphertext%')")" \
  "0" S02 "审计 detail 不含 secret 字段"

C=$(api POST "/api/admin/identity-providers/$PROVIDER_ID/test")
have "$C" "200" S02 "连通性测试接口可用"
have "$(json_field "$API_BODY" ok)" "true" S02 "discovery 连通 mock IdP"

SECRET1B="$(openssl rand -hex 16)"
C=$(api POST "/api/admin/identity-providers/$PROVIDER_ID/rotate-secret" \
  "$(jq -cn --arg sec "$SECRET1B" '{clientSecret:$sec}')")
have "$C" "200" S02 "轮换 client secret"
ROTATE_BODY="$(cat "$API_BODY")"
case "$ROTATE_BODY" in
  *"$SECRET1B"*|*clientSecret*) fail S02 "轮换响应不回显新 secret" ;;
  *) pass S02 "轮换响应不回显新 secret" ;;
esac
have "$(db_scalar "select count(*) as c from audit_events where kind = 'identity_provider.secret.rotate' and target = '$SLUG' and (detail_json like '%clientSecret%' or detail_json like '%ciphertext%')")" \
  "0" S02 "轮换审计不含 secret"

# ---- S03 匿名 provider 列表 ----------------------------------------------------
echo "== [S03] 匿名 provider 列表 =="
C=$(curl -sS -o "$API_BODY" -w '%{http_code}' --max-time 30 "$BASE_URL/api/auth/sso/providers" 2>/dev/null)
have "$C" "200" S03 "匿名列表 200"
assert_contains "$(cat "$API_BODY")" "\"$SLUG\"" S03 "匿名列表包含启用身份源"
have "$(json_field "$API_BODY" available)" "true" S03 "available=true"

# ---- S04 完整授权码流程 --------------------------------------------------------
echo "== [S04] 完整授权码流程（自动建号） =="
printf '%s' "$(jq -cn --arg s "$SUBJECT" --arg e "$USER_AUTO@example.com" \
  --arg n "E2E SSO 用户" --arg p "$USER_AUTO" \
  '{subject:$s,email:$e,name:$n,preferredUsername:$p}')" | drive config >/dev/null
assert_ok "${PIPESTATUS[1]}" S04 "配置 mock 登录身份"

C=$(http_get "$FLOW1_JAR" "$BASE_URL/api/auth/sso/$SLUG/start?redirect=%2Fusers" "$WORK/start1.h")
have "$C" "302" S04 "start 返回 302"
AUTH_URL="$(header_location "$WORK/start1.h")"
case "$AUTH_URL" in
  "$MOCK_BASE"/authorize*) pass S04 "start 跳到 mock IdP 授权端点" ;;
  *) fail S04 "start 跳到 mock IdP 授权端点" ;;
esac
CALLBACK_URL="$(printf '%s' "$AUTH_URL" | drive authorize)"
case "$CALLBACK_URL" in
  "$BASE_URL"/api/auth/sso/"$SLUG"/callback*) pass S04 "mock 授权后回调网关" ;;
  *) fail S04 "mock 授权后回调网关" ;;
esac

C=$(http_get "$FLOW1_JAR" "$CALLBACK_URL" "$WORK/cb1.h")
have "$C" "302" S04 "callback 返回 302"
have "$(header_location "$WORK/cb1.h")" "/users" S04 "普通用户保留同源安全 redirect"

C=$(api_jar "$FLOW1_JAR" GET /api/auth/me)
have "$C" "200" S04 "SSO 会话可访问 /api/auth/me"
have "$(json_field "$API_BODY" user.username)" "$USER_AUTO" S04 "自动建号用户名取 preferred_username"
have "$(json_field "$API_BODY" user.roleId)" "$ROLE_ID" S04 "自动建号角色来自 defaultRoleId"
have "$(json_field "$API_BODY" user.isAdmin)" "false" S04 "自动建号不是管理员"
USER_ID="$(json_field "$API_BODY" user.id)"
have "$(db_scalar "select count(*) as c from users where username = '$USER_AUTO'")" \
  "1" S04 "用户表恰有一条自动建号"
have "$(db_scalar "select count(*) as c from user_identities where subject = '$SUBJECT' and provider_id = $PROVIDER_ID")" \
  "1" S04 "外部身份绑定已写入"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'auth.login' and target = '$USER_AUTO' and json_extract(detail_json,'$.method') = 'sso' and json_extract(detail_json,'$.autoProvisioned') = 1")" \
  "1" S04 "审计 auth.login 标记 method=sso / autoProvisioned"

# 二次登录复用同一账号，不重复建号。
printf '%s' "$(jq -cn --arg s "$SUBJECT" --arg e "$USER_AUTO@example.com" \
  --arg n "E2E SSO 用户" --arg p "$USER_AUTO" \
  '{subject:$s,email:$e,name:$n,preferredUsername:$p}')" | drive config >/dev/null
assert_ok "${PIPESTATUS[1]}" S04 "二次登录配置 mock 身份"
C=$(http_get "$FLOW2_JAR" "$BASE_URL/api/auth/sso/$SLUG/start?redirect=%2Fusers" "$WORK/start2.h")
have "$C" "302" S04 "二次 start 302"
AUTH_URL2="$(header_location "$WORK/start2.h")"
CALLBACK_URL2="$(printf '%s' "$AUTH_URL2" | drive authorize)"
C=$(http_get "$FLOW2_JAR" "$CALLBACK_URL2" "$WORK/cb2.h")
have "$C" "302" S04 "二次 callback 302"
C=$(api_jar "$FLOW2_JAR" GET /api/auth/me)
have "$C" "200" S04 "二次登录会话可用"
have "$(json_field "$API_BODY" user.id)" "$USER_ID" S04 "二次登录复用同一账号"
have "$(db_scalar "select count(*) as c from users where username = '$USER_AUTO'")" \
  "1" S04 "二次登录不重复建号"

# 重放同一回调（state 已消费、state cookie 已清）必须被拒。
C=$(http_get "$FLOW1_JAR" "$CALLBACK_URL" "$WORK/replay.h")
have "$C" "302" S04 "重放回调仍 302 回登录页"
REPLAY_LOC="$(header_location "$WORK/replay.h")"
case "$REPLAY_LOC" in
  *"sso_error=sso_invalid_state"*) pass S04 "重放回调被拒（sso_invalid_state）" ;;
  *) fail S04 "重放回调被拒（sso_invalid_state）" ;;
esac

# ---- S05 关闭自动建号：未关联用户被拒 ------------------------------------------
echo "== [S05] 关闭自动建号时未关联用户被拒 =="
SECRET2="$(openssl rand -hex 16)"
C=$(api POST /api/admin/identity-providers "$(jq -cn \
  --arg s "$SLUG2" --arg i "$MOCK_BASE" --arg sec "$SECRET2" \
  '{slug:$s,name:"E2E Mock 企业登录（不建号）",issuer:$i,clientId:"e2e-client2",
    clientSecret:$sec,tokenAuthMethod:"client_secret_post",autoProvision:false}')")
have "$C" "201" S05 "创建不自动建号的身份源"
PROVIDER2_ID="$(json_field "$API_BODY" provider.id)"
[ -n "$PROVIDER2_ID" ] && PROVIDER2_CREATED=1
have "$(json_field "$API_BODY" provider.autoProvision)" "false" S05 "身份源未开自动建号"

printf '%s' "$(jq -cn --arg s "$SUBJECT2" --arg e "e2e-noauto@example.com" \
  --arg n "E2E 未关联用户" --arg p "e2enoauto" \
  '{subject:$s,email:$e,name:$n,preferredUsername:$p}')" | drive config >/dev/null
assert_ok "${PIPESTATUS[1]}" S05 "配置未关联用户的 mock 身份"
C=$(http_get "$FLOW3_JAR" "$BASE_URL/api/auth/sso/$SLUG2/start?redirect=%2Fusers" "$WORK/start3.h")
have "$C" "302" S05 "start 302"
AUTH_URL3="$(header_location "$WORK/start3.h")"
CALLBACK_URL3="$(printf '%s' "$AUTH_URL3" | drive authorize)"
C=$(http_get "$FLOW3_JAR" "$CALLBACK_URL3" "$WORK/cb3.h")
have "$C" "302" S05 "callback 302 回登录页"
LOC3="$(header_location "$WORK/cb3.h")"
case "$LOC3" in
  *"sso_error=sso_account_not_linked"*) pass S05 "未关联用户被拒（sso_account_not_linked）" ;;
  *) fail S05 "未关联用户被拒（sso_account_not_linked）" ;;
esac
case "$LOC3" in
  *"redirect=%2Fusers"*) pass S05 "错误回跳保留 redirect" ;;
  *) fail S05 "错误回跳保留 redirect" ;;
esac
C=$(api_jar "$FLOW3_JAR" GET /api/auth/me)
have "$C" "401" S05 "被拒后没有会话"

# ---- S06 state 防护 ------------------------------------------------------------
echo "== [S06] state 防护 =="
C=$(http_get "$MISS_JAR" "$BASE_URL/api/auth/sso/$SLUG/start?redirect=%2Fusers" "$WORK/miss-start.h")
have "$C" "302" S06 "缺 cookie 用例 start 302"
AUTH_MISS="$(header_location "$WORK/miss-start.h")"
CB_MISS="$(printf '%s' "$AUTH_MISS" | drive authorize)"
# 换一个没有 state cookie 的 jar 访问回调。
C=$(http_get "$NOC_JAR" "$CB_MISS" "$WORK/miss-cb.h")
have "$C" "302" S06 "缺 state cookie 的回调 302"
case "$(header_location "$WORK/miss-cb.h")" in
  *"sso_error=sso_invalid_state"*) pass S06 "缺 state cookie 被拒（sso_invalid_state）" ;;
  *) fail S06 "缺 state cookie 被拒（sso_invalid_state）" ;;
esac

C=$(http_get "$TAMP_JAR" "$BASE_URL/api/auth/sso/$SLUG/start?redirect=%2Fusers" "$WORK/tamp-start.h")
have "$C" "302" S06 "篡改用例 start 302"
AUTH_TAMP="$(header_location "$WORK/tamp-start.h")"
CB_TAMP="$(printf '%s' "$AUTH_TAMP" | drive authorize)"
CB_TAMPERED="$(printf '%s' "$CB_TAMP" | sed -E 's/([?&]state=)[^&]*/\1tampered-state/')"
C=$(http_get "$TAMP_JAR" "$CB_TAMPERED" "$WORK/tamp-cb.h")
have "$C" "302" S06 "篡改 state 的回调 302"
case "$(header_location "$WORK/tamp-cb.h")" in
  *"sso_error=sso_invalid_state"*) pass S06 "篡改 state 被拒（sso_invalid_state）" ;;
  *) fail S06 "篡改 state 被拒（sso_invalid_state）" ;;
esac

# ---- S07 停用身份源 ------------------------------------------------------------
echo "== [S07] 停用身份源 =="
C=$(api PATCH "/api/admin/identity-providers/$PROVIDER_ID" '{"enabled":false}')
have "$C" "200" S07 "停用身份源"
have "$(json_field "$API_BODY" provider.enabled)" "false" S07 "响应 enabled=false"
C=$(http_get - "$BASE_URL/api/auth/sso/$SLUG/start" "$WORK/dis-start.h")
have "$C" "404" S07 "停用后 start 返回 404"
C=$(curl -sS -o "$API_BODY" -w '%{http_code}' --max-time 30 "$BASE_URL/api/auth/sso/providers" 2>/dev/null)
have "$C" "200" S07 "停用后匿名列表仍可用"
case "$(cat "$API_BODY")" in
  *"$SLUG"*) fail S07 "匿名列表不再包含停用身份源" ;;
  *) pass S07 "匿名列表不再包含停用身份源" ;;
esac
have "$(db_scalar "select count(*) as c from audit_events where kind = 'identity_provider.disable' and target = '$SLUG'")" \
  "1" S07 "审计记录 identity_provider.disable"
C=$(api PATCH "/api/admin/identity-providers/$PROVIDER_ID" '{"enabled":true}')
have "$C" "200" S07 "重新启用身份源"
have "$(json_field "$API_BODY" provider.enabled)" "true" S07 "响应 enabled=true"

# ---- S08 权限与 CSRF -----------------------------------------------------------
echo "== [S08] 权限与 CSRF =="
INIT_PW="Pe$(openssl rand -hex 12)9"
FINAL_PW="${INIT_PW}x"
C=$(api POST /api/admin/users "$(jq -cn --arg u "$USER_TEMP" --arg p "$INIT_PW" \
  --argjson r "$ROLE_ID" --arg d "E2E SSO 权限用户" \
  '{username:$u,displayName:$d,password:$p,roleId:$r}')")
have "$C" "201" S08 "创建临时普通用户"
TEMP_ID="$(json_field "$API_BODY" user.id)"
C=$(login "$USER_TEMP" "$INIT_PW" "$TEMP_JAR")
have "$C" "200" S08 "普通用户首登"
C=$(change_password "$INIT_PW" "$FINAL_PW" "$TEMP_JAR")
have "$C" "200" S08 "普通用户改密"
C=$(api_jar "$TEMP_JAR" GET /api/admin/identity-providers)
have "$C" "403" S08 "非管理员访问身份源管理 403"

C=$(curl -sS -o "$API_BODY" -w '%{http_code}' --max-time 30 -b "$ADMIN_JAR" \
  -H 'content-type: application/json' -X POST \
  "$BASE_URL/api/admin/identity-providers" \
  --data-binary '{"slug":"csrf-probe"}' 2>/dev/null)
have "$C" "403" S08 "缺少 x-csrf-token 的管理写操作 403"
have "$(json_field "$API_BODY" error)" "csrf" S08 "错误码为 csrf"

# ---- S09 删除保护 --------------------------------------------------------------
echo "== [S09] 删除保护 =="
C=$(api DELETE "/api/admin/identity-providers/$PROVIDER_ID")
have "$C" "409" S09 "有 external identity 的身份源删除被拒"
have "$(json_field "$API_BODY" error)" "identity_provider_in_use" S09 "错误码为 identity_provider_in_use"
C=$(api DELETE "/api/admin/identity-providers/$PROVIDER2_ID")
have "$C" "204" S09 "无关联身份源可删除"
PROVIDER2_CREATED=0
C=$(api GET /api/admin/identity-providers)
have "$C" "200" S09 "删除后列表可用"
case "$(cat "$API_BODY")" in
  *"$SLUG2"*) fail S09 "列表不再包含已删除身份源" ;;
  *) pass S09 "列表不再包含已删除身份源" ;;
esac
have "$(db_scalar "select count(*) as c from audit_events where kind = 'identity_provider.delete' and target = '$SLUG2'")" \
  "1" S09 "审计记录 identity_provider.delete"

# ---- S10 停用用户 --------------------------------------------------------------
echo "== [S10] 停用用户 SSO 拒绝 =="
C=$(api PATCH "/api/admin/users/$USER_ID" '{"status":"disabled"}')
have "$C" "200" S10 "停用自动建号用户"
printf '%s' "$(jq -cn --arg s "$SUBJECT" --arg e "$USER_AUTO@example.com" \
  --arg n "E2E SSO 用户" --arg p "$USER_AUTO" \
  '{subject:$s,email:$e,name:$n,preferredUsername:$p}')" | drive config >/dev/null
assert_ok "${PIPESTATUS[1]}" S10 "配置停用用户的 mock 身份"
C=$(http_get "$DIS_JAR" "$BASE_URL/api/auth/sso/$SLUG/start?redirect=%2Fusers" "$WORK/dis-user-start.h")
have "$C" "302" S10 "停用用户 start 302"
AUTH_DIS="$(header_location "$WORK/dis-user-start.h")"
CB_DIS="$(printf '%s' "$AUTH_DIS" | drive authorize)"
C=$(http_get "$DIS_JAR" "$CB_DIS" "$WORK/dis-user-cb.h")
have "$C" "302" S10 "停用用户 callback 302"
case "$(header_location "$WORK/dis-user-cb.h")" in
  *"sso_error=sso_account_disabled"*) pass S10 "停用用户被拒（sso_account_disabled）" ;;
  *) fail S10 "停用用户被拒（sso_account_disabled）" ;;
esac

# ---- S11 清理与审计核对 --------------------------------------------------------
echo "== [S11] 清理与审计核对 =="
C=$(api PATCH "/api/admin/users/$TEMP_ID" '{"status":"disabled"}')
have "$C" "200" S11 "停用临时普通用户"
C=$(api DELETE "/api/admin/users/$TEMP_ID" "$(jq -cn --arg u "$USER_TEMP" '{confirm:$u}')")
have "$C" "204" S11 "删除临时普通用户"
TEMP_ID=""
C=$(api PATCH "/api/admin/users/$USER_ID" '{"status":"disabled"}')
C=$(api DELETE "/api/admin/users/$USER_ID" "$(jq -cn --arg u "$USER_AUTO" '{confirm:$u}')")
have "$C" "204" S11 "删除自动建号用户"
USER_ID=""
have "$(db_scalar "select count(*) as c from user_identities where provider_id = $PROVIDER_ID")" \
  "0" S11 "删除用户后 external identity 级联清除"
C=$(api DELETE "/api/admin/identity-providers/$PROVIDER_ID")
have "$C" "204" S11 "无关联身份后删除身份源"
PROVIDER1_CREATED=0
have "$(db_scalar "select count(*) as c from identity_providers where slug = '$SLUG'")" \
  "0" S11 "身份源行已删除"

docker exec -i -e MOCK_OIDC_BASE="$MOCK_BASE" "$CONTAINER" \
  node /tmp/mock-oidc-drive.mjs kill >/dev/null 2>&1 || true
docker exec -u 0 "$CONTAINER" rm -f /tmp/mock-oidc-server.mjs /tmp/mock-oidc-drive.mjs >/dev/null 2>&1 || true
MOCK_STARTED=0
pass S11 "mock OIDC 与容器内临时文件已清理"

have "$(db_scalar "select count(*) as c from audit_events where kind = 'identity_provider.create' and target in ('$SLUG','$SLUG2')")" \
  "2" S11 "审计 create 2 条"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'identity_provider.enable' and target = '$SLUG'")" \
  "1" S11 "审计 enable 1 条"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'identity_provider.disable' and target = '$SLUG'")" \
  "1" S11 "审计 disable 1 条"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'identity_provider.delete' and target in ('$SLUG','$SLUG2')")" \
  "2" S11 "审计 delete 2 条"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'identity_provider.test' and target = '$SLUG'")" \
  "1" S11 "审计 test 1 条"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'auth.login' and target = '$USER_AUTO' and json_extract(detail_json,'$.method') = 'sso'")" \
  "2" S11 "审计 SSO 登录成功 2 条"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'auth.login.failed' and json_extract(detail_json,'$.method') = 'sso' and json_extract(detail_json,'$.providerId') = $PROVIDER_ID")" \
  "4" S11 "审计 SSO 登录失败 4 条（重放/缺 cookie/篡改/停用）"
have "$(db_scalar "select count(*) as c from audit_events where (kind like 'identity_provider.%' or kind like 'auth.login%') and (detail_json like '%clientSecret%' or detail_json like '%ciphertext%' or detail_json like '%code_verifier%' or detail_json like '%id_token%')")" \
  "0" S11 "审计全量不含 secret/code/token 字段"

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
  printf 'SLUG=%q\n' "$SLUG"
  printf 'SLUG2=%q\n' "$SLUG2"
  printf 'USER_AUTO=%q\n' "$USER_AUTO"
  printf 'USER_TEMP=%q\n' "$USER_TEMP"
  printf 'CONTAINER=%q\n' "$CONTAINER"
  cat "$ROOT/scripts/dev/lib/e2e-remote-helpers.sh"
  printf '\n'
  cat "$WORK/remote_sso.sh"
} > "$WORK/e2e-sso.remote.sh"
chmod 700 "$WORK/e2e-sso.remote.sh"
bash -n "$WORK/e2e-sso.remote.sh" || {
  echo "FAIL: 生成的远端脚本语法错误" >&2
  exit 1
}
grep -q '^BASE_URL=.*http' "$WORK/e2e-sso.remote.sh" || {
  echo "FAIL: 远端脚本缺少 BASE_URL" >&2
  exit 1
}
grep -q 'E2E_ALL_PASS' "$WORK/e2e-sso.remote.sh" || {
  echo "FAIL: 远端脚本缺少成功标记" >&2
  exit 1
}

echo "== 在 $HOST 上执行 SSO E2E（${BASE_URL}，run=${RUN_ID}） =="
OUT="$(remote_ok "$HOST" sudo "$WORK/e2e-sso.remote.sh")" || true
printf '%s\n' "$OUT"
if ! printf '%s\n' "$OUT" | grep -q '^E2E_ALL_PASS$'; then
  echo "存在失败用例或前置不可用，见上方 FAIL 行。" >&2
  exit 1
fi
echo "SSO 用例全部通过（run=${RUN_ID}）。"
