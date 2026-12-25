#!/usr/bin/env bash
# e2e-ldap.sh — LDAP/AD 专项 E2E（L00–L13）。
#
# 与 e2e-sso.sh 相同：本机只做编排（生成远端脚本、经 JumpServer 上传/执行），
# 真正的断言在 dev 机（默认 34.192）上以 sudo 运行，走 36.241:18084 的真实链路。
#
# 覆盖场景：
#   L00 前置：迁移 014/015、ldap_* 列、mfa_challenges 上下文列、
#       HA_LDAP_ALLOW_PLAINTEXT=1、管理员登录、匿名 providers
#   L01 容器内启动 mock LDAP（明文 + 控制口；TLS 在 L12 重启后启用）
#   L02 管理：创建 LDAP 身份源、secret 不回显、测试连通性、轮换绑定密码、
#       PATCH type 400、停用隐藏入口且登录 404、再启用
#   L03 匿名 provider 列表含 {type:'ldap', slug, name}
#   L04 首次登录：自动建号、会话+CSRF、/api/auth/me、非管理员角色、
#       identity 行的 subject=规范 objectGUID、审计 method=ldap/autoProvisioned=1
#   L05 二次登录复用同一用户与 identity
#   L06 错误密码 5 次 401 后第 6 次 429 + Retry-After，不建用户
#   L07 空密码 401 且 mock 连接/用户绑定计数不变（未出网）
#   L08 歧义（mock 返回两条）401 通用错误、审计 ambiguous、不建用户
#   L09 未开自动建号 → 403 sso_account_not_linked，不建用户
#   L10 停用本地用户 → 403 sso_account_disabled；恢复
#   L11 LDAP + TOTP：管理员重置本地密码 → 本地登录/改密/绑定 TOTP →
#       LDAP 第一步 mfaRequired → 该挑战在 /api/auth/mfa/verify 被拒 →
#       第二步验码建会话、审计 mfa=totp、挑战一次性
#   L12 LDAPS：dev 主机生成 IP SAN 自签证书 → ldaps:// + CA PEM 创建、
#       test、登录成功；错误 CA → test ok=false / 登录 503
#   L13 清理：删除用户/身份源、杀 mock、核对无残留、审计无敏感值
#
# mock LDAP 由 scripts/dev/tools/mock-ldap-server.mjs 提供，docker cp 进网关
# 容器后以 `docker exec -d` 启动；运行时镜像没有 curl，控制口通过
# scripts/dev/tools/mock-ldap-drive.mjs 在容器内用 Node fetch 驱动。
# TOTP 取码由 scripts/dev/tools/totp-code.mjs 在网关容器内完成（宿主机没有
# node；密钥经 stdin 传入，不出现在命令行参数与 ps 里）。
#
# 不打印任何密码、口令或会话材料；所有临时值只存在于变量与 0700 目录文件。
#
# 用法：
#   scripts/dev/e2e-ldap.sh
#
# 可覆盖环境变量（与既有 E2E 一致）：
#   BASE_URL=http://198.51.100.20:18084   HOST=198.51.100.10
#   SUBDIR=hundred-artisans                             ADMIN_PW_FILE=~/.hundred-artisans-plan02-admin.pw
#   CONTAINER=hundred-artisans-plan02-gateway      DEPLOY_TOOLS_DIR=<enterprise>/scripts/deploy
#
# 前置：
#   - dev 已部署含迁移 014/015 的 gateway（hundred-artisans-gateway:local）；
#   - dev compose .env 已设 HA_LDAP_ALLOW_PLAINTEXT=1（mock 目录是明文）；
#   - 管理员密码文件为完成首次改密后的密码；dev 至少有种子角色（优先「开发」）；
#   - 与 e2e-user-scenarios.sh / e2e-kb.sh / e2e-tenant.sh / e2e-sso.sh 等
#     **不得并发**，请在既有套件结束后排队执行；
#   - 网关对 LDAP 登录有「按 IP 30 次/5 分钟」的滑动窗口，本套件单轮约 20 次
#     LDAP 登录。同一出口 IP 连续两轮需间隔 5 分钟以上，否则后半段会被
#     429 rate_limited 误伤（非功能缺陷）。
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
STAGE="e2e-ldap-$(openssl rand -hex 4)"
STAGE_DIR="/tmp/$SUBDIR/$STAGE"
STAGE_REL="$SUBDIR/$STAGE"
STAGE_PENDING=0

# 跨轮次唯一：slug/用户名固定格式，便于断言与清理。
RUN_ID="e2e-ldap-$(date +%Y%m%d%H%M%S)-$(openssl rand -hex 3)"
SLUG="e2e-ldap-$(openssl rand -hex 3)"
SLUG_NOAUTO="e2e-ldap-na-$(openssl rand -hex 3)"
SLUG_TLS="e2e-ldap-tls-$(openssl rand -hex 3)"
SLUG_BADCA="e2e-ldap-bad-$(openssl rand -hex 3)"
USER_LDAP="e2eldap$(openssl rand -hex 3)"
USER_TLS="e2eltls$(openssl rand -hex 3)"
USER_RL="e2erl$(openssl rand -hex 3)"
USER_EMPTY="e2eempty$(openssl rand -hex 3)"
USER_AMB="e2eamb$(openssl rand -hex 3)"
USER_NOLINK="e2enolink$(openssl rand -hex 3)"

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
  "$ROOT/scripts/dev/tools/mock-ldap-server.mjs" \
  "$ROOT/scripts/dev/tools/mock-ldap-drive.mjs" \
  "$ROOT/scripts/dev/tools/totp-code.mjs" >/dev/null

cat > "$WORK/remote_ldap.sh" <<'REMOTE'
set -uo pipefail   # 用例互相独立：单个失败不中断，最后统一汇总
ADMIN_PW_FILE="$STAGE_DIR/$ADMIN_PW_NAME"
WORK="$(mktemp -d)"; chmod 700 "$WORK"
API_BODY="$WORK/body.json"
ADMIN_JAR="$WORK/admin.jar"
JAR="$ADMIN_JAR"
ROLE_ID=""
PROVIDER_ID=""
PROVIDER_NOAUTO_ID=""
PROVIDER_TLS_ID=""
PROVIDER_BADCA_ID=""
USER_ID=""
USER_TLS_ID=""
MOCK_STARTED=0
MOCK_PORT=$(( 9400 + 0x$(openssl rand -hex 2) % 300 ))
MOCK_CONTROL_PORT=$(( MOCK_PORT + 1 ))
MOCK_TLS_PORT=$(( MOCK_PORT + 500 ))
MOCK_CONTROL="http://127.0.0.1:$MOCK_CONTROL_PORT"
TLS_KEY_FILE="$WORK/ldaps-key.pem"
TLS_CERT_FILE="$WORK/ldaps-cert.pem"
TOTP_FILE="$WORK/totp.secret"
GUID_HEX="0102030405060708090a0b0c0d0e0f10"
GUID_TEXT="04030201-0605-0807-090a-0b0c0d0e0f10"
SVC_SECRET="$(openssl rand -hex 16)"
SVC_SECRET2="$(openssl rand -hex 16)"
USER_PW="Ldap-$(openssl rand -hex 8)"
TEMP_PW="Temp-$(openssl rand -hex 8)"
LOCAL_PW="Local-$(openssl rand -hex 8)"
LOGIN_USER="$USER_LDAP"
RL_JAR="$WORK/ratelimit.jar"
JAR2="$WORK/second.jar"
LOCAL_JAR="$WORK/local.jar"
MFA_JAR="$WORK/mfa.jar"
EMPTY_JAR="$WORK/empty.jar"
AMB_JAR="$WORK/amb.jar"
NOLINK_JAR="$WORK/nolink.jar"
DISABLED_JAR="$WORK/disabled.jar"
TLS_JAR="$WORK/tls.jar"

get_pw() { tr -d '\r\n' < "$1"; }

header_location() { # <header-file>
  awk 'BEGIN{IGNORECASE=1} /^location:[ ]*/{sub(/\r$/,""); sub(/^[^:]*:[ ]*/,""); print; exit}' "${1-}" 2>/dev/null
}

header_value() { # <header-file> <name>
  awk -v name="$2" 'BEGIN{IGNORECASE=1} index(tolower($0), tolower(name)":")==1 {sub(/\r$/,""); sub(/^[^:]*:[ ]*/,""); print; exit}' "${1-}" 2>/dev/null
}

# 只读 DB 标量查询；SQL 只含测试标识符，不含任何密码/secret。
db_scalar() { # <sql>
  docker exec "$CONTAINER" node -e "const D=require('better-sqlite3');const db=new D('/data/hundred-artisans.db',{readonly:true});const row=db.prepare(process.argv[1]).get();console.log(row?Object.values(row)[0]:'');db.close()" "$1" 2>/dev/null | tr -d '\r'
}

# 容器内 mock 驱动（运行时镜像没有 curl）。
drive() { docker exec -i -e MOCK_LDAP_CONTROL_BASE="$MOCK_CONTROL" "$CONTAINER" node /tmp/mock-ldap-drive.mjs "$@"; }

stats_file() { drive stats > "$WORK/mock.json" 2>/dev/null || printf '{}\n' > "$WORK/mock.json"; }
stat_value() { json_field "$WORK/mock.json" "$1" '0'; }

mock_config() { # <json>
  printf '%s' "$1" | drive config >/dev/null
}

# LDAP 登录（步骤一/步骤二同一端点）；响应头写入 $WORK/ldap.h。
ldap_login() { # <jar> <json-body>
  local jar="$1" body="$2"
  printf '%s' "$body" | curl -sS -o "$API_BODY" -D "$WORK/ldap.h" -w '%{http_code}' \
    --max-time 60 -b "$jar" -c "$jar" \
    -H 'content-type: application/json' \
    -X POST "$BASE_URL/api/auth/ldap/login" --data-binary @- 2>/dev/null
}

jar_has_session() { grep -q 'ha_session' "${1-}" 2>/dev/null; }

totp_code() { # <secret-file> <step-offset> — 在网关容器内算码，宿主机没有 node
  docker exec -i "$CONTAINER" node /tmp/totp-code.mjs - "$2" < "$1" 2>/dev/null
}

ge() { # <actual> <min> <scene> <desc>
  local actual="${1-0}" min="${2-0}" scene="${3-}" desc="${4-}"
  if [ "$actual" -ge "$min" ] 2>/dev/null; then
    pass "$scene" "$desc"
  else
    fail "$scene" "${desc}（实际=${actual}，期望≥${min}）"
  fi
}

mock_user_json() { # <username> <password> [dn-suffix] [objectGuid]
  # 输出单个 mock 用户对象；存在 objectGuid 时按 AD 二进制 GUID 返回。
  jq -cn --arg u "$1" --arg p "$2" --arg suffix "${3:-ou=people}" --arg guid "${4:-}" \
    '{dn:("uid="+$u+",ou="+$suffix+",dc=example,dc=com"),username:$u,password:$p,
      email:($u+"@example.com"),displayName:("E2E "+$u)}
     + (if $guid == "" then {} else {objectGuidHex:$guid} end)'
}

# 失败/中断路径的兜底清理：只操作本轮创建的用户/身份源/mock，全部 best-effort。
cleanup() {
  JAR="$ADMIN_JAR"
  delete_user() { # <id> <username>
    [ -n "${1-}" ] || return 0
    api PATCH "/api/admin/users/$1" '{"status":"disabled"}' >/dev/null 2>&1 || true
    api DELETE "/api/admin/users/$1" "$(jq -cn --arg u "$2" '{confirm:$u}')" >/dev/null 2>&1 || true
  }
  delete_user "$USER_TLS_ID" "$USER_TLS"
  delete_user "$USER_ID" "$LOGIN_USER"
  for id in "$PROVIDER_BADCA_ID" "$PROVIDER_TLS_ID" "$PROVIDER_NOAUTO_ID" "$PROVIDER_ID"; do
    [ -n "$id" ] && api DELETE "/api/admin/identity-providers/$id" >/dev/null 2>&1 || true
  done
  drive kill >/dev/null 2>&1 || true
  docker exec -u 0 "$CONTAINER" rm -f /tmp/mock-ldap-server.mjs /tmp/mock-ldap-drive.mjs \
    /tmp/totp-code.mjs /tmp/mock-ldap-key.pem /tmp/mock-ldap-cert.pem >/dev/null 2>&1 || true
  rm -rf "$WORK"
  shred -u "$ADMIN_PW_FILE" 2>/dev/null || true
}
trap cleanup EXIT
chmod 600 "$ADMIN_PW_FILE" 2>/dev/null || true

# ---- L00 前置：依赖、并发预检、串行锁、迁移与环境、管理员登录 ------------------
echo "== [L00] 前置检查 =="
for bin in jq python3 curl flock openssl docker; do
  command -v "$bin" >/dev/null 2>&1 || {
    echo "FAIL L00 缺少命令：$bin"
    exit 1
  }
done
if [ "$(id -u)" != "0" ]; then
  echo "FAIL L00 需要 root 权限（请经 jump-run --sudo 执行）"
  exit 1
fi

LOCK_DIR="/run/hundred-artisans-e2e-ldap"
if [ -L "$LOCK_DIR" ]; then
  echo "FAIL L00 锁目录是符号链接：$LOCK_DIR"
  exit 1
fi
mkdir -p "$LOCK_DIR" || {
  echo "FAIL L00 无法创建锁目录：$LOCK_DIR"
  exit 1
}
chown root:root "$LOCK_DIR" 2>/dev/null || true
chmod 700 "$LOCK_DIR" 2>/dev/null || true
LOCK_FILE="$LOCK_DIR/ldap.lock"
if [ -L "$LOCK_FILE" ] || { [ -e "$LOCK_FILE" ] && [ ! -f "$LOCK_FILE" ]; }; then
  echo "FAIL L00 锁文件不可信：$LOCK_FILE"
  exit 1
fi
exec 9>>"$LOCK_FILE" || {
  echo "FAIL L00 无法打开锁文件：$LOCK_FILE"
  exit 1
}
if ! flock -w 60 9; then
  echo "FAIL L00 等待 $LOCK_FILE 超时（另一个 e2e-ldap 实例仍在运行）"
  exit 1
fi

case "$STAGE_DIR" in
  "/tmp/$SUBDIR"/e2e-ldap-*) ;;
  *)
    echo "FAIL L00 暂存目录路径不符合预期：$STAGE_DIR"
    exit 1
    ;;
esac
if [ -L "$STAGE_DIR" ] || [ ! -d "$STAGE_DIR" ]; then
  echo "FAIL L00 暂存目录不存在或是符号链接：$STAGE_DIR"
  exit 1
fi
if [ -L "$ADMIN_PW_FILE" ] || [ ! -f "$ADMIN_PW_FILE" ]; then
  echo "FAIL L00 管理员密码文件不存在或是符号链接：$ADMIN_PW_FILE"
  exit 1
fi
chmod 700 "$STAGE_DIR" 2>/dev/null || true
chmod 600 "$ADMIN_PW_FILE" 2>/dev/null || true
for f in mock-ldap-server.mjs mock-ldap-drive.mjs totp-code.mjs; do
  if [ ! -f "$STAGE_DIR/$f" ]; then
    echo "FAIL L00 暂存目录缺少 $f"
    exit 1
  fi
done

have "$(db_scalar "select version from schema_migrations order by rowid desc limit 1")" \
  "015-mfa-challenge-context.sql" L00 "迁移头为 015"
have "$(db_scalar "select count(*) as c from schema_migrations where version = '014-identity-providers-ldap.sql'")" \
  "1" L00 "迁移 014 已应用"
have "$(db_scalar "select count(*) as c from pragma_table_info('identity_providers') where name = 'ldap_url'")" \
  "1" L00 "identity_providers.ldap_url 列就位"
have "$(db_scalar "select count(*) as c from pragma_table_info('identity_providers') where name = 'ldap_bind_secret_ciphertext'")" \
  "1" L00 "identity_providers 绑定密码密文列就位"
have "$(db_scalar "select count(*) as c from pragma_table_info('mfa_challenges') where name = 'method'")" \
  "1" L00 "mfa_challenges.method 列就位"
have "$(db_scalar "select count(*) as c from pragma_table_info('mfa_challenges') where name = 'provider_id'")" \
  "1" L00 "mfa_challenges.provider_id 列就位"

ENV_ALLOW="$(docker exec "$CONTAINER" printenv HA_LDAP_ALLOW_PLAINTEXT 2>/dev/null | tr -d '\r' || true)"
have "$ENV_ALLOW" "1" L00 "容器内 HA_LDAP_ALLOW_PLAINTEXT=1（mock 目录是明文）"

ADMIN_PW="$(get_pw "$ADMIN_PW_FILE")"
C=$(login admin "$ADMIN_PW" "$ADMIN_JAR")
have "$C" "200" L00 "管理员登录成功"
if [ "$C" != "200" ]; then
  echo
  summary
  exit 1
fi

C=$(api GET /api/admin/roles)
have "$C" "200" L00 "角色列表可用"
ROLE_ID=$(jq -r '[.roles[] | select(.name == "开发")][0].id // empty' "$API_BODY" 2>/dev/null || true)
if [ -z "$ROLE_ID" ]; then
  ROLE_ID=$(jq -r '[.roles[] | select(.kind != "admin")][0].id // empty' "$API_BODY" 2>/dev/null || true)
  [ -n "$ROLE_ID" ] && echo "INFO [L00] 未找到「开发」角色，回退到首个非管理员角色 id=${ROLE_ID}"
fi
if [ -z "$ROLE_ID" ]; then
  fail L00 "没有可用的非管理员角色"
  echo
  summary
  exit 1
fi

C=$(curl -sS -o "$API_BODY" -w '%{http_code}' --max-time 30 "$BASE_URL/api/auth/sso/providers" 2>/dev/null)
have "$C" "200" L00 "匿名 providers 接口可用"

# ---- L01 启动 mock LDAP --------------------------------------------------------
echo "== [L01] 启动 mock LDAP =="
docker cp "$STAGE_DIR/mock-ldap-server.mjs" "$CONTAINER:/tmp/mock-ldap-server.mjs" >/dev/null
docker cp "$STAGE_DIR/mock-ldap-drive.mjs" "$CONTAINER:/tmp/mock-ldap-drive.mjs" >/dev/null
docker cp "$STAGE_DIR/totp-code.mjs" "$CONTAINER:/tmp/totp-code.mjs" >/dev/null
docker exec -u 0 "$CONTAINER" chmod 644 /tmp/mock-ldap-server.mjs /tmp/mock-ldap-drive.mjs /tmp/totp-code.mjs
# 清掉上一轮可能残留的 mock（不同端口的多实例也要收掉）。
drive kill >/dev/null 2>&1 || true
docker exec -d -e MOCK_LDAP_PORT="$MOCK_PORT" \
  -e MOCK_LDAP_CONTROL_PORT="$MOCK_CONTROL_PORT" \
  "$CONTAINER" node /tmp/mock-ldap-server.mjs
for _ in $(seq 1 40); do
  if drive health >/dev/null 2>&1; then
    MOCK_STARTED=1
    break
  fi
  sleep 0.25
done
have "$MOCK_STARTED" "1" L01 "mock LDAP 已在容器内就绪（127.0.0.1:${MOCK_PORT}）"
stats_file
have "$(stat_value tls)" "false" L01 "初始只有明文监听（TLS 在 L12 启用）"

# ---- L02 身份源管理 ------------------------------------------------------------
echo "== [L02] 身份源管理 =="
C=$(api POST /api/admin/identity-providers "$(jq -cn \
  --arg s "$SLUG" --arg u "ldap://127.0.0.1:$MOCK_PORT" --arg sec "$SVC_SECRET" --argjson r "$ROLE_ID" \
  '{type:"ldap",slug:$s,name:"E2E Mock 目录",url:$u,baseDn:"dc=example,dc=com",
    bindDn:"cn=svc,dc=example,dc=com",bindSecret:$sec,userFilter:"(uid={username})",
    attrUsername:"uid",attrEmail:"mail",attrDisplayName:"displayName",
    autoProvision:true,defaultRoleId:$r}')")
have "$C" "201" L02 "创建 LDAP 身份源（自动建号 + 开发角色）"
PROVIDER_ID="$(json_field "$API_BODY" provider.id)"
if [ -n "$PROVIDER_ID" ]; then
  pass L02 "身份源 id=${PROVIDER_ID}"
else
  fail L02 "创建响应缺少身份源 id"
fi
have "$(json_field "$API_BODY" provider.type)" "ldap" L02 "身份源 type=ldap"
have "$(json_field "$API_BODY" provider.bindDn)" "cn=svc,dc=example,dc=com" L02 "bindDn 回显（账号标识）"
CREATE_BODY="$(cat "$API_BODY")"
case "$CREATE_BODY" in
  *bindSecret*|*ciphertext*|*"$SVC_SECRET"*)
    fail L02 "创建响应不回显绑定密码（发现字段或值）" ;;
  *)
    pass L02 "创建响应不回显绑定密码（无字段、无值）" ;;
esac
have "$(db_scalar "select count(*) as c from audit_events where kind = 'identity_provider.create' and target = '$SLUG'")" \
  "1" L02 "审计记录 identity_provider.create"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'identity_provider.create' and target = '$SLUG' and (detail_json like '%$SVC_SECRET%' or detail_json like '%bindSecret%' or detail_json like '%ciphertext%' or detail_json like '%BEGIN CERTIFICATE%' or before_json like '%$SVC_SECRET%' or after_json like '%$SVC_SECRET%' or before_json like '%bindSecret%' or after_json like '%bindSecret%')")" \
  "0" L02 "创建审计不含绑定密码/密文/CA"

C=$(api GET /api/admin/identity-providers)
have "$C" "200" L02 "身份源列表可用"
LIST_BODY="$(cat "$API_BODY")"
assert_contains "$LIST_BODY" "\"$SLUG\"" L02 "列表包含新建身份源"
assert_contains "$LIST_BODY" "\"type\":\"ldap\"" L02 "列表包含 ldap 类型"
case "$LIST_BODY" in
  *bindSecret*|*ciphertext*|*"$SVC_SECRET"*)
    fail L02 "列表不回显绑定密码（发现字段或值）" ;;
  *)
    pass L02 "列表不回显绑定密码（无字段、无值）" ;;
esac

# 先让 mock 接受服务账号密码，连通性测试才有可绑定的服务 DN。
mock_config "$(jq -cn --arg svcSec "$SVC_SECRET" \
  '{serviceBind:{dn:"cn=svc,dc=example,dc=com",secret:$svcSec},users:[],searchResultCode:0,userBindResultCode:null,noResponse:false}')"
C=$(api POST "/api/admin/identity-providers/$PROVIDER_ID/test")
have "$C" "200" L02 "连通性测试接口可用"
have "$(json_field "$API_BODY" ok)" "true" L02 "服务绑定 + Base DN 搜索连通"
have "$(json_field "$API_BODY" urlHost)" "127.0.0.1:$MOCK_PORT" L02 "测试结果回显目录 host"
have "$(json_field "$API_BODY" tls)" "false" L02 "明文目录 tls=false"

C=$(api POST "/api/admin/identity-providers/$PROVIDER_ID/rotate-bind-secret" \
  "$(jq -cn --arg sec "$SVC_SECRET2" '{bindSecret:$sec}')")
have "$C" "200" L02 "轮换绑定密码"
ROTATE_BODY="$(cat "$API_BODY")"
case "$ROTATE_BODY" in
  *"$SVC_SECRET2"*|*bindSecret*) fail L02 "轮换响应不回显新绑定密码" ;;
  *) pass L02 "轮换响应不回显新绑定密码" ;;
esac
have "$(db_scalar "select count(*) as c from audit_events where kind = 'identity_provider.bind_secret.rotate' and target = '$SLUG' and (detail_json like '%$SVC_SECRET2%' or detail_json like '%bindSecret%' or detail_json like '%ciphertext%' or before_json like '%$SVC_SECRET2%' or after_json like '%$SVC_SECRET2%')")" \
  "0" L02 "轮换审计不含绑定密码"
# mock 侧同步新密码，后续登录才可通过服务绑定。
mock_config "$(jq -cn --arg svcSec "$SVC_SECRET2" \
  '{serviceBind:{dn:"cn=svc,dc=example,dc=com",secret:$svcSec},users:[],searchResultCode:0,userBindResultCode:null,noResponse:false}')"

C=$(api PATCH "/api/admin/identity-providers/$PROVIDER_ID" '{"type":"oidc"}')
have "$C" "400" L02 "PATCH type 被拒"
have "$(json_field "$API_BODY" error)" "invalid_request" L02 "PATCH type 错误码 invalid_request"

C=$(api PATCH "/api/admin/identity-providers/$PROVIDER_ID" '{"enabled":false}')
have "$C" "200" L02 "停用身份源"
C=$(curl -sS -o "$API_BODY" -w '%{http_code}' --max-time 30 "$BASE_URL/api/auth/sso/providers" 2>/dev/null)
have "$C" "200" L02 "停用后匿名列表仍可用"
case "$(cat "$API_BODY")" in
  *"$SLUG"*) fail L02 "停用后匿名列表隐藏入口" ;;
  *) pass L02 "停用后匿名列表隐藏入口" ;;
esac
stats_file
DIS_CONN=$(stat_value connections)
DIS_UB=$(stat_value userBinds)
C=$(ldap_login "$DISABLED_JAR" "$(jq -cn --arg s "$SLUG" --arg u "$USER_LDAP" --arg p "$USER_PW" \
  '{slug:$s,username:$u,password:$p}')")
have "$C" "404" L02 "停用后 LDAP 登录 404"
have "$(json_field "$API_BODY" error)" "not_found" L02 "停用后错误码 not_found"
stats_file
have "$(stat_value userBinds)" "$DIS_UB" L02 "停用后未触达目录（用户绑定计数不变）"
C=$(api PATCH "/api/admin/identity-providers/$PROVIDER_ID" '{"enabled":true}')
have "$C" "200" L02 "重新启用身份源"
C=$(curl -sS -o "$API_BODY" -w '%{http_code}' --max-time 30 "$BASE_URL/api/auth/sso/providers" 2>/dev/null)
assert_contains "$(cat "$API_BODY")" "\"$SLUG\"" L02 "重新启用后匿名列表恢复入口"

# ---- L03 匿名 provider 列表 ----------------------------------------------------
echo "== [L03] 匿名 provider 列表 =="
cp "$API_BODY" "$WORK/providers.json"
have "$(json_pick "$WORK/providers.json" providers slug "$SLUG" type)" "ldap" L03 "条目类型为 ldap"
have "$(json_pick "$WORK/providers.json" providers slug "$SLUG" name)" "E2E Mock 目录" L03 "条目名称正确"
have "$(json_pick "$WORK/providers.json" providers slug "$SLUG" slug)" "$SLUG" L03 "条目 slug 正确"

# ---- L04 首次登录：自动建号 ----------------------------------------------------
echo "== [L04] 首次登录（自动建号） =="
mock_config "$(jq -cn --arg svcSec "$SVC_SECRET2" --argjson user "$(mock_user_json "$USER_LDAP" "$USER_PW" '' "$GUID_HEX")" \
  '{serviceBind:{dn:"cn=svc,dc=example,dc=com",secret:$svcSec},users:[$user],searchResultCode:0,userBindResultCode:null,noResponse:false}')"
assert_ok "$?" L04 "配置 mock 用户与 objectGUID"

C=$(ldap_login "$WORK/first.jar" "$(jq -cn --arg s "$SLUG" --arg u "$USER_LDAP" --arg p "$USER_PW" \
  '{slug:$s,username:$u,password:$p}')")
have "$C" "200" L04 "LDAP 登录成功"
have "$(json_field "$API_BODY" user.username)" "$USER_LDAP" L04 "自动建号用户名取目录用户名"
have "$(json_field "$API_BODY" user.isAdmin)" "false" L04 "自动建号不是管理员"
have "$(json_field "$API_BODY" user.roleId)" "$ROLE_ID" L04 "自动建号角色来自 defaultRoleId"
have "$(json_field "$API_BODY" landingPath)" "/home" L04 "普通用户默认落地 /home"
USER_ID="$(json_field "$API_BODY" user.id)"
if jar_has_session "$WORK/first.jar"; then
  pass L04 "登录下发会话 Cookie"
else
  fail L04 "登录下发会话 Cookie"
fi

C=$(curl -sS -o "$API_BODY" -w '%{http_code}' --max-time 30 -b "$WORK/first.jar" \
  "$BASE_URL/api/auth/me" 2>/dev/null)
have "$C" "200" L04 "会话可访问 /api/auth/me"
have "$(json_field "$API_BODY" user.username)" "$USER_LDAP" L04 "/api/auth/me 返回同一用户"

have "$(db_scalar "select count(*) as c from users where username = '$USER_LDAP'")" \
  "1" L04 "用户表恰有一条自动建号"
have "$(db_scalar "select count(*) as c from user_identities where subject = '$GUID_TEXT' and provider_id = $PROVIDER_ID")" \
  "1" L04 "外部身份绑定 subject=规范 objectGUID"
have "$(db_scalar "select count(*) as c from user_identities where user_id = $USER_ID and provider_id = $PROVIDER_ID")" \
  "1" L04 "identity 行绑定到该用户"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'auth.login' and target = '$USER_LDAP' and json_extract(detail_json,'$.method') = 'ldap' and json_extract(detail_json,'$.autoProvisioned') = 1")" \
  "1" L04 "审计 auth.login 标记 method=ldap / autoProvisioned"

# ---- L05 二次登录复用 ----------------------------------------------------------
echo "== [L05] 二次登录复用 =="
C=$(ldap_login "$JAR2" "$(jq -cn --arg s "$SLUG" --arg u "$USER_LDAP" --arg p "$USER_PW" \
  '{slug:$s,username:$u,password:$p}')")
have "$C" "200" L05 "二次 LDAP 登录成功"
have "$(json_field "$API_BODY" user.id)" "$USER_ID" L05 "二次登录复用同一账号"
have "$(db_scalar "select count(*) as c from users where username = '$USER_LDAP'")" \
  "1" L05 "二次登录不重复建号"

# ---- L06 错误密码限流 ----------------------------------------------------------
echo "== [L06] 错误密码 5 次后限流 =="
mock_config "$(jq -cn --arg svcSec "$SVC_SECRET2" --argjson user "$(mock_user_json "$USER_RL" "$USER_PW")" \
  '{serviceBind:{dn:"cn=svc,dc=example,dc=com",secret:$svcSec},users:[$user],searchResultCode:0,userBindResultCode:null,noResponse:false}')"
for i in 1 2 3 4 5; do
  C=$(ldap_login "$RL_JAR" "$(jq -cn --arg s "$SLUG" --arg u "$USER_RL" --arg p "Wrong-pass-$i" \
    '{slug:$s,username:$u,password:$p}')")
  have "$C" "401" L06 "错误密码第 $i 次返回 401"
  if [ "$i" = "1" ]; then
    have "$(json_field "$API_BODY" error)" "invalid_credentials" L06 "错误密码错误码固定"
    if jar_has_session "$RL_JAR"; then
      fail L06 "失败登录不下发会话"
    else
      pass L06 "失败登录不下发会话"
    fi
  fi
done
C=$(ldap_login "$RL_JAR" "$(jq -cn --arg s "$SLUG" --arg u "$USER_RL" --arg p "Wrong-pass-6" \
  '{slug:$s,username:$u,password:$p}')")
have "$C" "429" L06 "第 6 次尝试返回 429"
have "$(json_field "$API_BODY" error)" "too_many_attempts" L06 "限流错误码 too_many_attempts"
RETRY_AFTER="$(header_value "$WORK/ldap.h" retry-after)"
if [ -n "$RETRY_AFTER" ]; then
  pass L06 "429 带 Retry-After"
else
  fail L06 "429 带 Retry-After"
fi
have "$(db_scalar "select count(*) as c from users where username = '$USER_RL'")" \
  "0" L06 "错误密码不建用户"

# ---- L07 空密码不出网 ----------------------------------------------------------
echo "== [L07] 空密码不出网 =="
stats_file
EMPTY_CONN=$(stat_value connections)
EMPTY_UB=$(stat_value userBinds)
C=$(ldap_login "$EMPTY_JAR" "$(jq -cn --arg s "$SLUG" --arg u "$USER_EMPTY" '{slug:$s,username:$u,password:""}')")
have "$C" "401" L07 "空密码返回 401"
have "$(json_field "$API_BODY" error)" "invalid_credentials" L07 "空密码错误码固定"
stats_file
have "$(stat_value connections)" "$EMPTY_CONN" L07 "空密码未建立连接"
have "$(stat_value userBinds)" "$EMPTY_UB" L07 "空密码未发起用户绑定"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'auth.login.failed' and target = '$USER_EMPTY' and json_extract(detail_json,'$.reason') = 'empty_password'")" \
  "1" L07 "审计 reason=empty_password"

# ---- L08 歧义 fail closed ------------------------------------------------------
echo "== [L08] 搜索结果歧义 =="
mock_config "$(jq -cn --arg svcSec "$SVC_SECRET2" \
  --argjson a "$(mock_user_json "$USER_AMB" "$USER_PW" 'ou=people')" \
  --argjson b "$(mock_user_json "$USER_AMB" "$USER_PW" 'other')" \
  '{serviceBind:{dn:"cn=svc,dc=example,dc=com",secret:$svcSec},users:[$a,$b],searchResultCode:0,userBindResultCode:null,noResponse:false}')"
stats_file
AMB_UB=$(stat_value userBinds)
C=$(ldap_login "$AMB_JAR" "$(jq -cn --arg s "$SLUG" --arg u "$USER_AMB" --arg p "$USER_PW" \
  '{slug:$s,username:$u,password:$p}')")
have "$C" "401" L08 "歧义返回 401"
have "$(json_field "$API_BODY" error)" "invalid_credentials" L08 "歧义错误码不泄露细节"
stats_file
have "$(stat_value userBinds)" "$AMB_UB" L08 "歧义在用户绑定前 fail closed"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'auth.login.failed' and target = '$USER_AMB' and json_extract(detail_json,'$.reason') = 'ambiguous'")" \
  "1" L08 "审计 reason=ambiguous"
have "$(db_scalar "select count(*) as c from users where username = '$USER_AMB'")" \
  "0" L08 "歧义不建用户"

# ---- L09 未开自动建号 ----------------------------------------------------------
echo "== [L09] 未开自动建号 =="
C=$(api POST /api/admin/identity-providers "$(jq -cn \
  --arg s "$SLUG_NOAUTO" --arg u "ldap://127.0.0.1:$MOCK_PORT" --arg sec "$SVC_SECRET2" \
  '{type:"ldap",slug:$s,name:"E2E Mock 目录（不建号）",url:$u,baseDn:"dc=example,dc=com",
    bindDn:"cn=svc,dc=example,dc=com",bindSecret:$sec,userFilter:"(uid={username})",
    attrUsername:"uid",autoProvision:false}')")
have "$C" "201" L09 "创建未开自动建号的身份源"
PROVIDER_NOAUTO_ID="$(json_field "$API_BODY" provider.id)"
have "$(json_field "$API_BODY" provider.autoProvision)" "false" L09 "autoProvision=false"

mock_config "$(jq -cn --arg svcSec "$SVC_SECRET2" --argjson user "$(mock_user_json "$USER_NOLINK" "$USER_PW")" \
  '{serviceBind:{dn:"cn=svc,dc=example,dc=com",secret:$svcSec},users:[$user],searchResultCode:0,userBindResultCode:null,noResponse:false}')"
C=$(ldap_login "$NOLINK_JAR" "$(jq -cn --arg s "$SLUG_NOAUTO" --arg u "$USER_NOLINK" --arg p "$USER_PW" \
  '{slug:$s,username:$u,password:$p}')")
have "$C" "403" L09 "未关联账号返回 403"
have "$(json_field "$API_BODY" error)" "sso_account_not_linked" L09 "错误码 sso_account_not_linked"
have "$(db_scalar "select count(*) as c from users where username = '$USER_NOLINK'")" \
  "0" L09 "未开自动建号不建用户"
C=$(api DELETE "/api/admin/identity-providers/$PROVIDER_NOAUTO_ID")
have "$C" "204" L09 "删除未开自动建号的身份源"
PROVIDER_NOAUTO_ID=""

# ---- L10 停用本地用户 ----------------------------------------------------------
echo "== [L10] 停用本地用户 =="
mock_config "$(jq -cn --arg svcSec "$SVC_SECRET2" --argjson user "$(mock_user_json "$USER_LDAP" "$USER_PW" '' "$GUID_HEX")" \
  '{serviceBind:{dn:"cn=svc,dc=example,dc=com",secret:$svcSec},users:[$user],searchResultCode:0,userBindResultCode:null,noResponse:false}')"
C=$(api PATCH "/api/admin/users/$USER_ID" '{"status":"disabled"}')
have "$C" "200" L10 "停用本地用户"
C=$(ldap_login "$DISABLED_JAR" "$(jq -cn --arg s "$SLUG" --arg u "$USER_LDAP" --arg p "$USER_PW" \
  '{slug:$s,username:$u,password:$p}')")
have "$C" "403" L10 "停用用户 LDAP 登录被拒"
have "$(json_field "$API_BODY" error)" "sso_account_disabled" L10 "错误码 sso_account_disabled"
C=$(api PATCH "/api/admin/users/$USER_ID" '{"status":"active"}')
have "$C" "200" L10 "恢复本地用户"

# ---- L11 LDAP + TOTP 两步 ------------------------------------------------------
echo "== [L11] LDAP + TOTP 两步验证 =="
C=$(api POST "/api/admin/users/$USER_ID/reset-password" \
  "$(jq -cn --arg p "$TEMP_PW" '{newPassword:$p}')")
have "$C" "204" L11 "管理员重置本地密码（强制改密）"
C=$(login "$USER_LDAP" "$TEMP_PW" "$LOCAL_JAR")
have "$C" "200" L11 "本地临时密码登录成功"
C=$(change_password "$TEMP_PW" "$LOCAL_PW" "$LOCAL_JAR")
have "$C" "200" L11 "本地改密完成"
C=$(api_jar "$LOCAL_JAR" GET /api/auth/mfa)
have "$C" "200" L11 "MFA 状态可读"
have "$(json_field "$API_BODY" available)" "true" L11 "MFA 可用"
C=$(api_jar "$LOCAL_JAR" POST /api/auth/mfa/enroll '{}')
have "$C" "200" L11 "开始 TOTP 绑定"
json_field "$API_BODY" secret > "$TOTP_FILE"
chmod 600 "$TOTP_FILE"
SECRET_LEN=$(tr -d '\r\n' < "$TOTP_FILE" | wc -c | tr -d ' ')
ge "$SECRET_LEN" 16 L11 "绑定返回非空 base32 密钥（不回显）"
CODE0="$(totp_code "$TOTP_FILE" 0)"
C=$(api_jar "$LOCAL_JAR" POST /api/auth/mfa/confirm "$(jq -cn --arg c "$CODE0" '{code:$c}')")
have "$C" "200" L11 "确认 TOTP 绑定"
ge "$(json_len "$API_BODY" recoveryCodes)" 1 L11 "下发恢复码"

C=$(ldap_login "$MFA_JAR" "$(jq -cn --arg s "$SLUG" --arg u "$USER_LDAP" --arg p "$USER_PW" \
  '{slug:$s,username:$u,password:$p}')")
have "$C" "200" L11 "LDAP 密码通过后要求第二步"
have "$(json_field "$API_BODY" mfaRequired)" "true" L11 "mfaRequired=true"
CHALLENGE="$(json_field "$API_BODY" challengeToken)"
if [ -n "$CHALLENGE" ]; then
  pass L11 "返回一次性挑战令牌"
else
  fail L11 "返回一次性挑战令牌"
fi
if jar_has_session "$MFA_JAR"; then
  fail L11 "第二步未完成前不下发会话"
else
  pass L11 "第二步未完成前不下发会话"
fi

# 该挑战不能从本地登录入口兑换：method 不匹配，且不消耗尝试次数。
C=$(printf '%s' "$(jq -cn --arg t "$CHALLENGE" '{challengeToken:$t,code:"000000"}')" | \
  curl -sS -o "$API_BODY" -w '%{http_code}' --max-time 30 \
    -H 'content-type: application/json' -X POST \
    "$BASE_URL/api/auth/mfa/verify" --data-binary @- 2>/dev/null)
have "$C" "401" L11 "LDAP 挑战在本地 /mfa/verify 被拒"
have "$(json_field "$API_BODY" error)" "invalid_code" L11 "跨入口兑换错误码固定"

CODE1="$(totp_code "$TOTP_FILE" 1)"
BODY2="$(jq -cn --arg s "$SLUG" --arg t "$CHALLENGE" --arg c "$CODE1" \
  '{slug:$s,challengeToken:$t,code:$c}')"
C=$(ldap_login "$MFA_JAR" "$BODY2")
if [ "$C" != "200" ]; then
  # 30 秒边界可能让 offset=1 落到窗口外，用 offset=2 重试一次。
  CODE2="$(totp_code "$TOTP_FILE" 2)"
  BODY2="$(jq -cn --arg s "$SLUG" --arg t "$CHALLENGE" --arg c "$CODE2" \
    '{slug:$s,challengeToken:$t,code:$c}')"
  C=$(ldap_login "$MFA_JAR" "$BODY2")
fi
have "$C" "200" L11 "LDAP 第二步验码成功"
have "$(json_field "$API_BODY" user.username)" "$USER_LDAP" L11 "第二步登录用户正确"
if jar_has_session "$MFA_JAR"; then
  pass L11 "第二步完成后下发会话"
else
  fail L11 "第二步完成后下发会话"
fi
C=$(curl -sS -o "$API_BODY" -w '%{http_code}' --max-time 30 -b "$MFA_JAR" \
  "$BASE_URL/api/auth/me" 2>/dev/null)
have "$C" "200" L11 "TOTP 两步会话可访问 /api/auth/me"

# 同一挑战二次提交必须失败（一次性）。
C=$(ldap_login "$MFA_JAR" "$BODY2")
have "$C" "401" L11 "挑战一次性（重复提交被拒）"
have "$(json_field "$API_BODY" error)" "invalid_code" L11 "重复提交错误码固定"
have "$(db_scalar "select count(*) as c from mfa_challenges where method = 'ldap' and provider_id = $PROVIDER_ID and consumed_at is not null")" \
  "1" L11 "mfa_challenges 绑定 method=ldap/provider_id"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'auth.login' and target = '$USER_LDAP' and json_extract(detail_json,'$.method') = 'ldap' and json_extract(detail_json,'$.mfa') = 'totp'")" \
  "1" L11 "审计 auth.login 标记 mfa=totp"

# ---- L12 LDAPS + CA ------------------------------------------------------------
echo "== [L12] LDAPS + CA =="
cat > "$WORK/ldaps.cnf" <<'CNF'
[req]
prompt = no
distinguished_name = dn
x509_extensions = v3
[dn]
CN = 127.0.0.1
[v3]
subjectAltName = IP:127.0.0.1
basicConstraints = critical,CA:TRUE
keyUsage = digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
CNF
openssl req -x509 -newkey rsa:2048 -sha256 -nodes \
  -keyout "$TLS_KEY_FILE" -out "$TLS_CERT_FILE" -days 1 -config "$WORK/ldaps.cnf" 2>/dev/null
have "$?" "0" L12 "生成 IP SAN 自签证书"
openssl req -x509 -newkey rsa:2048 -sha256 -nodes \
  -keyout "$WORK/wrongca.key" -out "$WORK/wrongca.pem" -days 1 -subj '/CN=wrong-ca' 2>/dev/null
have "$?" "0" L12 "生成错误 CA"

docker cp "$TLS_KEY_FILE" "$CONTAINER:/tmp/mock-ldap-key.pem" >/dev/null
docker cp "$TLS_CERT_FILE" "$CONTAINER:/tmp/mock-ldap-cert.pem" >/dev/null
docker exec -u 0 "$CONTAINER" chmod 644 /tmp/mock-ldap-key.pem /tmp/mock-ldap-cert.pem
# 重启 mock，启用 TLS 监听（明文与控制口端口不变）。
drive kill >/dev/null 2>&1 || true
docker exec -d -e MOCK_LDAP_PORT="$MOCK_PORT" \
  -e MOCK_LDAPS_PORT="$MOCK_TLS_PORT" \
  -e MOCK_LDAP_CONTROL_PORT="$MOCK_CONTROL_PORT" \
  -e MOCK_LDAPS_KEY_FILE=/tmp/mock-ldap-key.pem \
  -e MOCK_LDAPS_CERT_FILE=/tmp/mock-ldap-cert.pem \
  "$CONTAINER" node /tmp/mock-ldap-server.mjs
MOCK_STARTED=0
for _ in $(seq 1 40); do
  if drive health >/dev/null 2>&1; then
    MOCK_STARTED=1
    break
  fi
  sleep 0.25
done
have "$MOCK_STARTED" "1" L12 "mock LDAP 重启（含 TLS）"
stats_file
have "$(stat_value tls)" "true" L12 "TLS 监听已启用"

mock_config "$(jq -cn --arg svcSec "$SVC_SECRET2" --argjson user "$(mock_user_json "$USER_TLS" "$USER_PW")" \
  '{serviceBind:{dn:"cn=svc,dc=example,dc=com",secret:$svcSec},users:[$user],searchResultCode:0,userBindResultCode:null,noResponse:false}')"

C=$(api POST /api/admin/identity-providers "$(jq -cn \
  --arg s "$SLUG_TLS" --arg u "ldaps://127.0.0.1:$MOCK_TLS_PORT" --arg sec "$SVC_SECRET2" \
  --arg ca "$(cat "$TLS_CERT_FILE")" --argjson r "$ROLE_ID" \
  '{type:"ldap",slug:$s,name:"E2E Mock LDAPS",url:$u,baseDn:"dc=example,dc=com",
    bindDn:"cn=svc,dc=example,dc=com",bindSecret:$sec,userFilter:"(uid={username})",
    attrUsername:"uid",attrEmail:"mail",attrDisplayName:"displayName",caPem:$ca,
    autoProvision:true,defaultRoleId:$r}')")
have "$C" "201" L12 "创建 LDAPS 身份源（CA PEM）"
PROVIDER_TLS_ID="$(json_field "$API_BODY" provider.id)"
C=$(api POST "/api/admin/identity-providers/$PROVIDER_TLS_ID/test")
have "$C" "200" L12 "LDAPS 连通性测试接口可用"
have "$(json_field "$API_BODY" ok)" "true" L12 "CA 校验通过"
have "$(json_field "$API_BODY" tls)" "true" L12 "测试结果 tls=true"

C=$(ldap_login "$TLS_JAR" "$(jq -cn --arg s "$SLUG_TLS" --arg u "$USER_TLS" --arg p "$USER_PW" \
  '{slug:$s,username:$u,password:$p}')")
have "$C" "200" L12 "LDAPS 登录成功"
have "$(json_field "$API_BODY" user.username)" "$USER_TLS" L12 "LDAPS 自动建号用户正确"
USER_TLS_ID="$(json_field "$API_BODY" user.id)"
have "$(db_scalar "select count(*) as c from user_identities where user_id = $USER_TLS_ID and provider_id = $PROVIDER_TLS_ID")" \
  "1" L12 "LDAPS identity 绑定写入"

C=$(api POST /api/admin/identity-providers "$(jq -cn \
  --arg s "$SLUG_BADCA" --arg u "ldaps://127.0.0.1:$MOCK_TLS_PORT" --arg sec "$SVC_SECRET2" \
  --arg ca "$(cat "$WORK/wrongca.pem")" '{type:"ldap",slug:$s,name:"E2E Mock 错误 CA",url:$u,
    baseDn:"dc=example,dc=com",bindDn:"cn=svc,dc=example,dc=com",bindSecret:$sec,
    userFilter:"(uid={username})",attrUsername:"uid",caPem:$ca,autoProvision:false}')")
have "$C" "201" L12 "创建错误 CA 身份源"
PROVIDER_BADCA_ID="$(json_field "$API_BODY" provider.id)"
C=$(api POST "/api/admin/identity-providers/$PROVIDER_BADCA_ID/test")
have "$C" "200" L12 "错误 CA 测试接口仍 200"
have "$(json_field "$API_BODY" ok)" "false" L12 "错误 CA 测试 ok=false"
C=$(ldap_login "$WORK/badca.jar" "$(jq -cn --arg s "$SLUG_BADCA" --arg u "$USER_TLS" --arg p "$USER_PW" \
  '{slug:$s,username:$u,password:$p}')")
have "$C" "503" L12 "错误 CA 登录 503"
have "$(json_field "$API_BODY" error)" "ldap_unavailable" L12 "错误 CA 错误码 ldap_unavailable"
C=$(api DELETE "/api/admin/identity-providers/$PROVIDER_BADCA_ID")
have "$C" "204" L12 "删除错误 CA 身份源"
PROVIDER_BADCA_ID=""

# ---- L13 清理与审计核对 --------------------------------------------------------
echo "== [L13] 清理与审计核对 =="
C=$(api PATCH "/api/admin/users/$USER_ID" '{"status":"disabled"}')
C=$(api DELETE "/api/admin/users/$USER_ID" "$(jq -cn --arg u "$USER_LDAP" '{confirm:$u}')")
have "$C" "204" L13 "删除 LDAP 自动建号用户"
USER_ID=""
C=$(api PATCH "/api/admin/users/$USER_TLS_ID" '{"status":"disabled"}')
C=$(api DELETE "/api/admin/users/$USER_TLS_ID" "$(jq -cn --arg u "$USER_TLS" '{confirm:$u}')")
have "$C" "204" L13 "删除 LDAPS 自动建号用户"
USER_TLS_ID=""
have "$(db_scalar "select count(*) as c from user_identities where provider_id in ($PROVIDER_ID, $PROVIDER_TLS_ID)")" \
  "0" L13 "删除用户后 external identity 级联清除"
C=$(api DELETE "/api/admin/identity-providers/$PROVIDER_TLS_ID")
have "$C" "204" L13 "删除 LDAPS 身份源"
PROVIDER_TLS_ID=""
C=$(api DELETE "/api/admin/identity-providers/$PROVIDER_ID")
have "$C" "204" L13 "删除 LDAP 身份源"
PROVIDER_ID=""
have "$(db_scalar "select count(*) as c from identity_providers where slug in ('$SLUG','$SLUG_TLS','$SLUG_NOAUTO','$SLUG_BADCA')")" \
  "0" L13 "本轮身份源行已全部删除"

drive kill >/dev/null 2>&1 || true
docker exec -u 0 "$CONTAINER" rm -f /tmp/mock-ldap-server.mjs /tmp/mock-ldap-drive.mjs \
  /tmp/totp-code.mjs /tmp/mock-ldap-key.pem /tmp/mock-ldap-cert.pem >/dev/null 2>&1 || true
MOCK_STARTED=0
pass L13 "mock LDAP 与容器内临时文件已清理"

have "$(db_scalar "select count(*) as c from audit_events where kind = 'auth.login.failed' and target = '$USER_RL' and json_extract(detail_json,'$.method') = 'ldap' and json_extract(detail_json,'$.reason') = 'rate_limited'")" \
  "1" L13 "审计 LDAP 限流失败 1 条"
have "$(db_scalar "select count(*) as c from audit_events where kind = 'auth.login.failed' and target = '$USER_LDAP' and json_extract(detail_json,'$.method') = 'ldap' and json_extract(detail_json,'$.reason') = 'disabled'")" \
  "1" L13 "审计 LDAP 停用拒绝 1 条"
have "$(db_scalar "select count(*) as c from audit_events where (kind like 'identity_provider.%' or kind like 'auth.login%') and (detail_json like '%$SVC_SECRET%' or detail_json like '%$SVC_SECRET2%' or detail_json like '%bindSecret%' or detail_json like '%ciphertext%' or detail_json like '%caPem%' or detail_json like '%BEGIN CERTIFICATE%' or before_json like '%$SVC_SECRET%' or before_json like '%$SVC_SECRET2%' or after_json like '%$SVC_SECRET%' or after_json like '%$SVC_SECRET2%' or before_json like '%bindSecret%' or after_json like '%bindSecret%' or before_json like '%BEGIN CERTIFICATE%' or after_json like '%BEGIN CERTIFICATE%')")" \
  "0" L13 "审计全量（含前后快照）不含绑定密码/密文/CA PEM"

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
  printf 'SLUG_NOAUTO=%q\n' "$SLUG_NOAUTO"
  printf 'SLUG_TLS=%q\n' "$SLUG_TLS"
  printf 'SLUG_BADCA=%q\n' "$SLUG_BADCA"
  printf 'USER_LDAP=%q\n' "$USER_LDAP"
  printf 'USER_TLS=%q\n' "$USER_TLS"
  printf 'USER_RL=%q\n' "$USER_RL"
  printf 'USER_EMPTY=%q\n' "$USER_EMPTY"
  printf 'USER_AMB=%q\n' "$USER_AMB"
  printf 'USER_NOLINK=%q\n' "$USER_NOLINK"
  printf 'CONTAINER=%q\n' "$CONTAINER"
  cat "$ROOT/scripts/dev/lib/e2e-remote-helpers.sh"
  printf '\n'
  cat "$WORK/remote_ldap.sh"
} > "$WORK/e2e-ldap.remote.sh"
chmod 700 "$WORK/e2e-ldap.remote.sh"
bash -n "$WORK/e2e-ldap.remote.sh" || {
  echo "FAIL: 生成的远端脚本语法错误" >&2
  exit 1
}
grep -q '^BASE_URL=.*http' "$WORK/e2e-ldap.remote.sh" || {
  echo "FAIL: 远端脚本缺少 BASE_URL" >&2
  exit 1
}
grep -q 'E2E_ALL_PASS' "$WORK/e2e-ldap.remote.sh" || {
  echo "FAIL: 远端脚本缺少成功标记" >&2
  exit 1
}

echo "== 在 $HOST 上执行 LDAP E2E（${BASE_URL}，run=${RUN_ID}） =="
OUT="$(remote_ok "$HOST" sudo "$WORK/e2e-ldap.remote.sh")" || true
printf '%s\n' "$OUT"
if ! printf '%s\n' "$OUT" | grep -q '^E2E_ALL_PASS$'; then
  echo "存在失败用例或前置不可用，见上方 FAIL 行。" >&2
  exit 1
fi
