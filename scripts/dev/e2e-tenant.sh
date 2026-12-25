#!/usr/bin/env bash
# e2e-tenant.sh — dev 端到端验收（本地编排，远端执行）。
#
# 走 36.241:18084 的真实链路（nginx → 34.192:18100/18101），在 34.192 上以 curl 验证：
#   阶段 A（登录/改密守卫）：
#     1. 管理员用**当前**密码登录；
#     2. **仅当** must_change_password=true 时才改密；改密成功后本地密码文件立即回写
#        （在跑后续步骤之前），must_change_password=false 时只验证登录、绝不改密。
#   阶段 B（功能/生命周期，使用阶段 A 之后的当前密码重新登录）：
#     3. 用户/租户列表（GET /api/admin/tenants 带运行状态）；
#     4. 管理员创建第二个用户（POST /api/admin/users，带 CSRF）；
#     5. 管理员访问 /t/<另一个人>/：403；
#     6. 管理员访问 /t/admin/：先 503 启动页，冷启动完成后 200（dsh 界面）；
#     7. 临时 IDLE_STOP_MINUTES=1：空闲租户被停止，再访问自愈；结束后恢复 30。
#     8. 停用第二个用户 → 其租户容器被停止、旧会话失效 → 重新启用后可再次登录并进入。
#
# 不打印、不写日志任何密码。密码只放在远端 /tmp 下 **0700 暂存目录** 的临时文件里，
# 远端脚本用后 shred；本地临时文件在 700 的 mktemp 目录里。
#
# 用法：
#   scripts/dev/e2e-tenant.sh
#
# 可覆盖环境变量：
#   BASE_URL=http://198.51.100.20:18084
#   HOST=198.51.100.10                 （执行 curl + docker 的 dev 机）
#   COMPOSE_DIR=/home/deploy/hundred-artisans-plan02
#   SECOND_USER=tenant2
#   ADMIN_PW_FILE=~/.hundred-artisans-plan02-admin.pw
#   DEPLOY_TOOLS_DIR=<enterprise>/scripts/deploy
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

BASE_URL="${BASE_URL:-http://198.51.100.20:18084}"
HOST="${HOST:-198.51.100.10}"
SUBDIR="${SUBDIR:-hundred-artisans}"
COMPOSE_DIR="${COMPOSE_DIR:-/home/deploy/hundred-artisans-plan02}"
SECOND_USER="${SECOND_USER:-tenant2}"
ADMIN_PW_FILE="${ADMIN_PW_FILE:-$HOME/.hundred-artisans-plan02-admin.pw}"

[ -f "$ADMIN_PW_FILE" ] || { echo "缺少管理员密码文件 ${ADMIN_PW_FILE}（先跑 deploy-gateway.sh）" >&2; exit 1; }

DEPLOY_TOOLS_DIR="${DEPLOY_TOOLS_DIR:-$ROOT/../scripts/deploy}"
if [ -f "$DEPLOY_TOOLS_DIR/lib/common.sh" ]; then
  # shellcheck source=/dev/null
  source "$DEPLOY_TOOLS_DIR/lib/common.sh"
  JUMP_PUT_BIN="${JUMP_PUT_BIN:-$JUMP_PUT}"
  JUMP_RUN_BIN="${JUMP_RUN_BIN:-$DEPLOY_TOOLS_DIR/tools/jump-run}"
else
  JUMP_PUT_BIN="${JUMP_PUT_BIN:-$HOME/.ssh/jump-sftp-put}"
  JUMP_RUN_BIN="${JUMP_RUN_BIN:?请设置 JUMP_RUN_BIN}"
fi

WORK="$(mktemp -d)"; chmod 700 "$WORK"

STAGE="p02e2e-$(openssl rand -hex 4)"
STAGE_DIR="/tmp/$SUBDIR/$STAGE"
STAGE_REL="$SUBDIR/$STAGE"
STAGE_PENDING=0

# jump-run 自身总是退出 0；真正的远端退出码在输出末尾的 [__RUN_END__ rc=N] 标记里。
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

# 暂存目录在阶段 B 之前是待用状态；脚本中途退出（上传失败、阶段 A 失败等）时兜底清理。
# 正常路径由阶段 A 的 abort trap / 阶段 B 的 trap 删除，STAGE_PENDING=0。
cleanup_remote_stage() {
  [ "$STAGE_PENDING" = "1" ] || return 0
  cat > "$WORK/cleanup_stage.sh" <<EOF
#!/bin/bash
set -euo pipefail
stage="$STAGE_DIR"
[ -d "\$stage" ] || exit 0
find "\$stage" -maxdepth 1 -type f -exec shred -u {} \; 2>/dev/null || true
rm -rf "\$stage"
echo STAGE_CLEANED
EOF
  remote_ok "$HOST" plain "$WORK/cleanup_stage.sh" >/dev/null 2>&1 || true
}

trap 'cleanup_remote_stage; rm -rf "$WORK"' EXIT

# 上传目标：先建 0700 暂存目录，再 sftp 进去。jump-sftp-put 会把文件落成 664，
# 但目录 0700 已阻止其他用户遍历/读取；远端脚本读前再 chmod 600。
mkdir_remote_stage() {
  cat > "$WORK/mkstage.sh" <<EOF
#!/bin/bash
set -euo pipefail
mkdir -p "$STAGE_DIR"
chmod 700 "$STAGE_DIR"
echo STAGE_OK
EOF
  remote_ok "$HOST" plain "$WORK/mkstage.sh" || { echo "FAIL: 无法创建远端暂存目录" >&2; exit 1; }
  STAGE_PENDING=1
}
upload_stage() {
  echo "== 上传文件到 $HOST:$STAGE_DIR/ =="
  "$JUMP_PUT_BIN" "$HOST" "$STAGE_REL" "$@"
}

OLD_PW_FILE="$WORK/admin-old.pw"
NEW_PW_FILE="$WORK/admin-new.pw"
CUR_PW_FILE="$WORK/admin-current.pw"
SECOND_PW_FILE="$WORK/tenant2.pw"
tr -d '\r\n' < "$ADMIN_PW_FILE" > "$OLD_PW_FILE"
printf '%s' "Td$(openssl rand -hex 12)9" > "$NEW_PW_FILE"
printf '%s' "Tn$(openssl rand -hex 12)7" > "$SECOND_PW_FILE"
chmod 600 "$OLD_PW_FILE" "$NEW_PW_FILE" "$SECOND_PW_FILE"

mkdir_remote_stage

# ---- 阶段 A：登录 + «仅当需要时» 改密 ----------------------------------------
cat > "$WORK/remote_rotate.sh" <<'REMOTE'
#!/bin/bash
set -euo pipefail
umask 077
BASE_URL="${BASE_URL:?}"
STAGE_DIR="${STAGE_DIR:?}"
OLD_PW_FILE="$STAGE_DIR/__OLDPW__"
NEW_PW_FILE="$STAGE_DIR/__NEWPW__"
JAR="$(mktemp)"; BODY="$(mktemp)"; LOGIN_JSON="$(mktemp)"; CHPW_JSON="$(mktemp)"
STAGE_OK=0
cleanup() {
  rm -f "$JAR" "$BODY" "$LOGIN_JSON" "$CHPW_JSON"
  shred -u "$OLD_PW_FILE" "$NEW_PW_FILE" 2>/dev/null || rm -f "$OLD_PW_FILE" "$NEW_PW_FILE"
  # 阶段 A 未完整成功：阶段 B 不会运行，连暂存目录一起删（成功时保留给阶段 B）。
  if [ "$STAGE_OK" != "1" ]; then rm -rf "$STAGE_DIR"; fi
}
trap cleanup EXIT
chmod 600 "$OLD_PW_FILE" "$NEW_PW_FILE" 2>/dev/null || true
get_pw() { tr -d '\r\n' < "$1"; }

echo "== [A1] 管理员登录 =="
printf '{"username":"admin","password":"%s"}' "$(get_pw "$OLD_PW_FILE")" > "$LOGIN_JSON"
CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -c "$JAR" -b "$JAR" \
  -H 'content-type: application/json' -X POST "$BASE_URL/api/auth/login" \
  --data-binary @"$LOGIN_JSON")
echo "login => $CODE"
echo "user => $(jq -c '.user | {id,username,mustChangePassword}' "$BODY")"
[ "$CODE" = "200" ] || { echo "FAIL: 管理员登录失败" >&2; exit 1; }
rm -f "$LOGIN_JSON"

MC=$(jq -r '.user.mustChangePassword' "$BODY")
if [ "$MC" = "true" ]; then
  echo "== [A2] 首登改密（mustChangePassword=true，仅这一次） =="
  printf '{"oldPassword":"%s","newPassword":"%s"}' "$(get_pw "$OLD_PW_FILE")" "$(get_pw "$NEW_PW_FILE")" > "$CHPW_JSON"
  CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -c "$JAR" -b "$JAR" \
    -H 'content-type: application/json' -X POST "$BASE_URL/api/auth/change-password" \
    --data-binary @"$CHPW_JSON")
  echo "change-password => $CODE $(jq -c '.user | {username,mustChangePassword}' "$BODY" 2>/dev/null || true)"
  [ "$CODE" = "200" ] || { echo "FAIL: 改密失败" >&2; exit 1; }
  [ "$(jq -r '.user.mustChangePassword' "$BODY")" = "false" ] || { echo "FAIL: 改密后 mustChangePassword 仍为 true" >&2; exit 1; }
  rm -f "$CHPW_JSON"
  echo "ROTATE_DONE=yes"
else
  # 守卫：mustChangePassword=false 说明密码已是最终值；任何情况下都不得再改密。
  echo "mustChangePassword=false，只验证登录，不改密"
  echo "ROTATE_DONE=no"
fi
# 标记阶段 A 成功：暂存目录留给阶段 B；任何中途失败都会在上面的 trap 删除它。
STAGE_OK=1
echo "E2E_ROTATE_OK"
REMOTE

render_remote() { # <template> <out> k v [k v ...]
  local template="$1" out="$2"; shift 2
  python3 - "$template" "$out" "$@" <<'PY'
import sys
template, out = sys.argv[1], sys.argv[2]
pairs = sys.argv[3:]
text = open(template, encoding='utf-8').read()
for i in range(0, len(pairs), 2):
    text = text.replace(pairs[i], pairs[i + 1])
open(out, 'w', encoding='utf-8').write(text)
PY
}

render_remote "$WORK/remote_rotate.sh" "$WORK/remote_rotate.rendered.sh" \
  '__OLDPW__' "$(basename "$OLD_PW_FILE")" \
  '__NEWPW__' "$(basename "$NEW_PW_FILE")" \
  'BASE_URL="${BASE_URL:?}"' "BASE_URL=\"$BASE_URL\"" \
  'STAGE_DIR="${STAGE_DIR:?}"' "STAGE_DIR=\"$STAGE_DIR\""

upload_stage "$OLD_PW_FILE" "$NEW_PW_FILE"
echo "== 阶段 A：在 $HOST 上登录并（必要时）改密 =="
A_OUT="$(remote_ok "$HOST" sudo "$WORK/remote_rotate.rendered.sh")" || true
printf '%s\n' "$A_OUT"

# 只要日志里出现 ROTATE_DONE=yes（它在 change-password 校验成功后才打印），
# 就立即回写本地密码文件——即使连接随后中断、或后续标记缺失。
ROTATE_DONE="$(printf '%s\n' "$A_OUT" | awk -F= '/^ROTATE_DONE=/{print $2; exit}')"
if [ "$ROTATE_DONE" = "yes" ]; then
  # 关键：改密调用一成功就**立即**回写本地文件，再跑任何后续步骤。
  # 后续阶段即使失败，本地文件也仍是当前有效密码。
  cat "$NEW_PW_FILE" > "$ADMIN_PW_FILE"
  chmod 600 "$ADMIN_PW_FILE"
  echo "已把新管理员密码回写到 ${ADMIN_PW_FILE}（600，未回显）"
fi

if ! printf '%s\n' "$A_OUT" | grep -q '^E2E_ROTATE_OK$'; then
  echo "阶段 A 未完整成功；本地密码文件已按 ROTATE_DONE 决定是否回写。" >&2
  exit 1
fi
if [ "$ROTATE_DONE" = "no" ]; then
  echo "未发生改密，本地密码文件保持不变"
elif [ "$ROTATE_DONE" != "yes" ]; then
  echo "阶段 A 输出缺少 ROTATE_DONE。" >&2
  exit 1
fi

# ---- 阶段 B：功能与生命周期（用当前密码重新登录，绝不改密） -------------------
tr -d '\r\n' < "$ADMIN_PW_FILE" > "$CUR_PW_FILE"
chmod 600 "$CUR_PW_FILE"

cat > "$WORK/remote_e2e.sh" <<'REMOTE'
#!/bin/bash
set -euo pipefail
umask 077
BASE_URL="${BASE_URL:?}"
COMPOSE_DIR="${COMPOSE_DIR:?}"
SECOND_USER="${SECOND_USER:?}"
STAGE_DIR="${STAGE_DIR:?}"
ADMIN_PW_FILE="$STAGE_DIR/__CURPW__"
SECOND_PW_FILE="$STAGE_DIR/__SECONDPW__"
JAR="$(mktemp)"; BODY="$(mktemp)"; LOGIN_JSON="$(mktemp)"
T2_JAR=""; T2_BODY=""
cleanup() {
  rm -f "$JAR" "$BODY" "$LOGIN_JSON" ${T2_JAR:+"$T2_JAR"} ${T2_BODY:+"$T2_BODY"}
  shred -u /tmp/login.json /tmp/chpw.json /tmp/adduser.json /tmp/addrole.json /tmp/patchuser.json 2>/dev/null || true
  shred -u "$ADMIN_PW_FILE" "$SECOND_PW_FILE" 2>/dev/null || rm -f "$ADMIN_PW_FILE" "$SECOND_PW_FILE"
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT
chmod 600 "$ADMIN_PW_FILE" "$SECOND_PW_FILE" 2>/dev/null || true

get_pw() { tr -d '\r\n' < "$1"; }
csrf() { awk '$6=="ha_csrf"{print $7}' "$JAR" | tail -1; }

# 新登录（全新 Cookie，没有 dsh 会话 Cookie）访问 /t/admin/ 必须最终 200。
# 这一步专门覆盖网关启动令牌缓存：容器重启后 dsh 打印新令牌，旧缓存必须失效。
fresh_session_reaches_200() {
  local label="$1" jar body code ok=""
  jar="$(mktemp)"; body="$(mktemp)"
  printf '{"username":"admin","password":"%s"}' "$(get_pw "$ADMIN_PW_FILE")" > "$LOGIN_JSON"
  code=$(curl -sS -o "$body" -w '%{http_code}' -c "$jar" -b "$jar" \
    -H 'content-type: application/json' -X POST "$BASE_URL/api/auth/login" \
    --data-binary @"$LOGIN_JSON")
  rm -f "$LOGIN_JSON"
  if [ "$code" != "200" ]; then rm -f "$jar" "$body"; echo "FAIL: $label 新会话登录失败" >&2; exit 1; fi
  for _ in $(seq 1 60); do
    code=$(curl -sS -o "$body" -w '%{http_code}' -L --max-time 20 -b "$jar" -c "$jar" "$BASE_URL/t/admin/")
    [ "$code" = "200" ] && { ok=1; break; }
    sleep 2
  done
  rm -f "$jar" "$body"
  [ "$ok" = "1" ] || { echo "FAIL: $label 新会话未达 200（可能仍在用过期启动令牌）" >&2; exit 1; }
  echo "$label 新会话 /t/admin/ => 200"
}

echo "== [B1] 管理员登录（当前密码；本阶段不改密） =="
printf '{"username":"admin","password":"%s"}' "$(get_pw "$ADMIN_PW_FILE")" > "$LOGIN_JSON"
CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -c "$JAR" -b "$JAR" \
  -H 'content-type: application/json' -X POST "$BASE_URL/api/auth/login" \
  --data-binary @"$LOGIN_JSON")
echo "login => $CODE"
echo "user => $(jq -c '.user | {id,username,mustChangePassword}' "$BODY")"
[ "$CODE" = "200" ] || { echo "FAIL: 管理员登录失败（当前密码不正确）" >&2; exit 1; }
rm -f "$LOGIN_JSON"
# 守卫：验证阶段 mustChangePassword 必须已是 false；若是 true 说明状态异常，直接失败，
# 绝不在这里改密（改密只允许发生在阶段 A 且仅当 mustChangePassword=true）。
[ "$(jq -r '.user.mustChangePassword' "$BODY")" = "false" ] \
  || { echo "FAIL: 验证阶段意外出现 mustChangePassword=true，拒绝改密" >&2; exit 1; }

echo "== [B2] 用户/租户列表 =="
CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -b "$JAR" "$BASE_URL/api/admin/users")
echo "GET /api/admin/users => $CODE users=$(jq -r '.users|length' "$BODY")"
CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -b "$JAR" "$BASE_URL/api/admin/tenants")
echo "GET /api/admin/tenants => $CODE"
echo "tenants => $(jq -c '[.tenants[] | {username,state}]' "$BODY")"
[ "$CODE" = "200" ] || { echo "FAIL: tenants 接口不可用" >&2; exit 1; }
ADMIN_ID=$(jq -r '.tenants[0].userId' "$BODY")
CSRF="$(csrf)"
[ -n "$CSRF" ] || { echo "FAIL: 未拿到 CSRF token" >&2; exit 1; }

# 给第二个用户分配一个非 admin 角色（kind=category）；绝不让测试账号拿到管理员角色。
TENANT_ROLE_ID=$(curl -sS -b "$JAR" "$BASE_URL/api/admin/roles" | jq -r '[.roles[]|select(.kind=="category")][0].id // empty')
if [ -z "$TENANT_ROLE_ID" ]; then
  printf '{"parentId":null,"name":"dev-users","kind":"category"}' > /tmp/addrole.json
  CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -b "$JAR" -H "x-csrf-token: $CSRF" \
    -H 'content-type: application/json' -X POST "$BASE_URL/api/admin/roles" \
    --data-binary @/tmp/addrole.json)
  echo "POST /api/admin/roles => $CODE $(jq -c '.role // .error' "$BODY" 2>/dev/null || true)"
  TENANT_ROLE_ID=$(jq -r '.role.id // empty' "$BODY")
  shred -u /tmp/addrole.json 2>/dev/null || rm -f /tmp/addrole.json
fi
[ -n "$TENANT_ROLE_ID" ] || { echo "FAIL: 无法准备非 admin 角色" >&2; exit 1; }

echo "== [B3] 创建第二个用户 $SECOND_USER（非 admin 角色） =="
printf '{"username":"%s","displayName":"Tenant Two","password":"%s","roleId":%s}' \
  "$SECOND_USER" "$(get_pw "$SECOND_PW_FILE")" "$TENANT_ROLE_ID" > /tmp/adduser.json
CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -b "$JAR" -H "x-csrf-token: $CSRF" \
  -H 'content-type: application/json' -X POST "$BASE_URL/api/admin/users" \
  --data-binary @/tmp/adduser.json)
echo "POST /api/admin/users => $CODE $(jq -c '.user // .error' "$BODY" 2>/dev/null || true)"
case "$CODE" in
  201) echo "创建成功";;
  409) echo "已存在（幂等），校正角色";;
  *) echo "FAIL: 创建第二个用户失败" >&2; exit 1;;
esac
shred -u /tmp/adduser.json 2>/dev/null || rm -f /tmp/adduser.json
# 幂等校正：无论新建还是已存在，都确保该用户不属于 admin 角色。
TENANT_USER_ID=$(curl -sS -b "$JAR" "$BASE_URL/api/admin/users" | jq -r --arg u "$SECOND_USER" '.users[]|select(.username==$u)|.id' | head -1)
printf '{"roleId":%s}' "$TENANT_ROLE_ID" > /tmp/patchuser.json
curl -sS -o "$BODY" -w 'PATCH role => %{http_code}\n' -b "$JAR" -H "x-csrf-token: $CSRF" \
  -H 'content-type: application/json' -X PATCH "$BASE_URL/api/admin/users/$TENANT_USER_ID" \
  --data-binary @/tmp/patchuser.json
shred -u /tmp/patchuser.json 2>/dev/null || rm -f /tmp/patchuser.json
CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -b "$JAR" "$BASE_URL/api/admin/tenants")
echo "tenants => $(jq -c '[.tenants[] | {username,state}]' "$BODY")"

echo "== [B3b] 停用用户 → 租户容器停止 → 重新启用后可再次使用 =="
T2_JAR="$(mktemp)"; T2_BODY="$(mktemp)"
# tenant2 可能已存在且密码是上一轮随机值：先由管理员把它重置为本轮密码（幂等），
# 再完成一次首登改密（reset 会置 must_change_password=1，改密后才能进 /t/）。
printf '{"newPassword":"%s"}' "$(get_pw "$SECOND_PW_FILE")" > /tmp/resetuser.json
CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -b "$JAR" -H "x-csrf-token: $CSRF" \
  -H 'content-type: application/json' -X POST "$BASE_URL/api/admin/users/$TENANT_USER_ID/reset-password" \
  --data-binary @/tmp/resetuser.json)
shred -u /tmp/resetuser.json 2>/dev/null || rm -f /tmp/resetuser.json
echo "reset tenant2 password => $CODE"
[ "$CODE" = "204" ] || { echo "FAIL: 重置第二个用户密码失败" >&2; exit 1; }

printf '{"username":"%s","password":"%s"}' "$SECOND_USER" "$(get_pw "$SECOND_PW_FILE")" > "$LOGIN_JSON"
CODE=$(curl -sS -o "$T2_BODY" -w '%{http_code}' -c "$T2_JAR" -b "$T2_JAR" \
  -H 'content-type: application/json' -X POST "$BASE_URL/api/auth/login" \
  --data-binary @"$LOGIN_JSON")
rm -f "$LOGIN_JSON"
echo "tenant2 login => $CODE"
[ "$CODE" = "200" ] || { echo "FAIL: 第二个用户登录失败" >&2; exit 1; }
if [ "$(jq -r '.user.mustChangePassword' "$T2_BODY")" = "true" ]; then
  T2_CHANGED="$(get_pw "$SECOND_PW_FILE")x"
  printf '{"oldPassword":"%s","newPassword":"%s"}' "$(get_pw "$SECOND_PW_FILE")" "$T2_CHANGED" > /tmp/t2chpw.json
  CODE=$(curl -sS -o "$T2_BODY" -w '%{http_code}' -c "$T2_JAR" -b "$T2_JAR" \
    -H 'content-type: application/json' -X POST "$BASE_URL/api/auth/change-password" \
    --data-binary @/tmp/t2chpw.json)
  shred -u /tmp/t2chpw.json 2>/dev/null || rm -f /tmp/t2chpw.json
  echo "tenant2 first-login change-password => $CODE"
  [ "$CODE" = "200" ] || { echo "FAIL: 第二个用户改密失败" >&2; exit 1; }
else
  T2_CHANGED="$(get_pw "$SECOND_PW_FILE")"
fi
printf '%s' "$T2_CHANGED" > "$STAGE_DIR/__T2CURPW__"
chmod 600 "$STAGE_DIR/__T2CURPW__"
T2_CUR_PW_FILE="$STAGE_DIR/__T2CURPW__"

# 先让第二个用户的容器真正跑起来（首次访问 /t/ 按需拉起）。
T2_UP=""
for _ in $(seq 1 60); do
  CODE=$(curl -sS -o "$T2_BODY" -w '%{http_code}' -L --max-time 20 -b "$T2_JAR" -c "$T2_JAR" "$BASE_URL/t/$SECOND_USER/")
  [ "$CODE" = "200" ] && { T2_UP=1; break; }
  sleep 2
done
[ "$T2_UP" = "1" ] || { echo "FAIL: 第二个用户租户未启动" >&2; exit 1; }
RUNNING=$(docker inspect -f '{{.State.Running}}' "hundred-artisans-u-$SECOND_USER")
echo "tenant2 container running => $RUNNING"
[ "$RUNNING" = "true" ] || { echo "FAIL: tenant2 容器未运行" >&2; exit 1; }

printf '{"status":"disabled"}' > /tmp/patchuser.json
CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -b "$JAR" -H "x-csrf-token: $CSRF" \
  -H 'content-type: application/json' -X PATCH "$BASE_URL/api/admin/users/$TENANT_USER_ID" \
  --data-binary @/tmp/patchuser.json)
shred -u /tmp/patchuser.json 2>/dev/null || rm -f /tmp/patchuser.json
echo "PATCH status=disabled => $CODE"
[ "$CODE" = "200" ] || { echo "FAIL: 停用用户失败" >&2; exit 1; }

RUNNING=$(docker inspect -f '{{.State.Running}}' "hundred-artisans-u-$SECOND_USER")
echo "tenant2 container running after disable => $RUNNING"
[ "$RUNNING" = "false" ] || { echo "FAIL: 停用用户后租户容器仍在运行" >&2; exit 1; }
CODE=$(curl -sS -o "$T2_BODY" -w '%{http_code}' -b "$T2_JAR" "$BASE_URL/api/auth/me")
echo "disabled user session /api/auth/me => $CODE"
[ "$CODE" = "401" ] || { echo "FAIL: 停用后旧会话仍有效" >&2; exit 1; }

printf '{"status":"active"}' > /tmp/patchuser.json
CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -b "$JAR" -H "x-csrf-token: $CSRF" \
  -H 'content-type: application/json' -X PATCH "$BASE_URL/api/admin/users/$TENANT_USER_ID" \
  --data-binary @/tmp/patchuser.json)
shred -u /tmp/patchuser.json 2>/dev/null || rm -f /tmp/patchuser.json
echo "PATCH status=active => $CODE $(jq -c '.user.status // .error' "$BODY" 2>/dev/null || true)"
[ "$CODE" = "200" ] || { echo "FAIL: 重新启用失败" >&2; exit 1; }

printf '{"username":"%s","password":"%s"}' "$SECOND_USER" "$(get_pw "$T2_CUR_PW_FILE")" > "$LOGIN_JSON"
CODE=$(curl -sS -o "$T2_BODY" -w '%{http_code}' -c "$T2_JAR" -b "$T2_JAR" \
  -H 'content-type: application/json' -X POST "$BASE_URL/api/auth/login" \
  --data-binary @"$LOGIN_JSON")
rm -f "$LOGIN_JSON"
echo "tenant2 re-login => $CODE"
[ "$CODE" = "200" ] || { echo "FAIL: 重新启用后登录失败" >&2; exit 1; }
REUP=""
for _ in $(seq 1 60); do
  CODE=$(curl -sS -o "$T2_BODY" -w '%{http_code}' -L --max-time 20 -b "$T2_JAR" -c "$T2_JAR" "$BASE_URL/t/$SECOND_USER/")
  [ "$CODE" = "200" ] && { REUP=1; break; }
  sleep 2
done
rm -f "$T2_JAR" "$T2_BODY"
[ "$REUP" = "1" ] || { echo "FAIL: 重新启用后租户入口未恢复" >&2; exit 1; }
echo "重新启用后 /t/$SECOND_USER/ => 200"

echo "== [B4] 管理员访问别人的租户入口（应 403） =="
CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -b "$JAR" "$BASE_URL/t/$SECOND_USER/")
echo "/t/$SECOND_USER/ => $CODE $(cat "$BODY")"
[ "$CODE" = "403" ] || { echo "FAIL: 跨用户访问未返回 403" >&2; exit 1; }

echo "== [B5] 管理员打开自己的 dsh（首访 503 启动页，冷启动后 200） =="
CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -b "$JAR" -c "$JAR" "$BASE_URL/t/admin/")
STATE=$(grep -o 'data-tenant-state="[a-z]*"' "$BODY" 2>/dev/null | head -1 || true)
echo "首访 /t/admin/ => $CODE $STATE"
FINAL=""
for _ in $(seq 1 60); do
  CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -L --max-time 20 -b "$JAR" -c "$JAR" "$BASE_URL/t/admin/")
  if [ "$CODE" = "200" ]; then FINAL=200; break; fi
  sleep 2
done
echo "冷启动完成 /t/admin/ => ${FINAL:-未达 200}"
SIZE=$(wc -c < "$BODY" | tr -d ' ')
echo "dsh 首页字节数=$SIZE"
[ "$FINAL" = "200" ] && [ "$SIZE" -gt 100 ] || { echo "FAIL: dsh 界面未返回" >&2; exit 1; }
CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -b "$JAR" "$BASE_URL/api/admin/tenants")
echo "tenants => $(jq -c '[.tenants[] | {username,state}]' "$BODY")"

echo "== [B5b] 外部 docker restart 容器后，全新会话仍需 200（缓存令牌失效） =="
# 不经过网关驱动的 restart：容器 id 不变、StartedAt 变化，dsh 打印新令牌。
docker restart hundred-artisans-u-admin >/dev/null
fresh_session_reaches_200 "外部重启后"

echo "== [B6] 空闲回收（临时 IDLE_STOP_MINUTES=1） =="
cd "$COMPOSE_DIR"
[[ "$(grep -c '^IDLE_STOP_MINUTES=30$' .env || true)" -eq 1 ]] || { echo "FAIL: .env 起始 IDLE_STOP_MINUTES 非 30" >&2; exit 1; }
restore() {
  sed -i 's/^IDLE_STOP_MINUTES=.*/IDLE_STOP_MINUTES=30/' .env
  docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d gateway --wait --wait-timeout 120 || true
}
trap 'restore; cleanup' EXIT
sed -i 's/^IDLE_STOP_MINUTES=.*/IDLE_STOP_MINUTES=1/' .env
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d gateway --wait --wait-timeout 120 >/dev/null
echo "gateway 已按 IDLE_STOP_MINUTES=1 重启"

state_of_admin() {
  curl -sS -b "$JAR" "$BASE_URL/api/admin/tenants" | jq -r --argjson id "$ADMIN_ID" '.tenants[]|select(.userId==$id)|.state'
}
STOPPED=""
for _ in $(seq 1 30); do
  S=$(state_of_admin || true)
  echo "  admin state => ${S:-?}"
  [ "$S" = "stopped" ] && { STOPPED=1; break; }
  sleep 10
done
[ "$STOPPED" = "1" ] || { echo "FAIL: 空闲租户未被停止" >&2; exit 1; }

CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -b "$JAR" -c "$JAR" "$BASE_URL/t/admin/")
STATE=$(grep -o 'data-tenant-state="[a-z]*"' "$BODY" 2>/dev/null | head -1 || true)
echo "停止后再访问 /t/admin/ => $CODE ${STATE}（预期 503 启动页）"
HEALED=""
for _ in $(seq 1 60); do
  CODE=$(curl -sS -o "$BODY" -w '%{http_code}' -L --max-time 20 -b "$JAR" -c "$JAR" "$BASE_URL/t/admin/")
  [ "$CODE" = "200" ] && { HEALED=1; break; }
  sleep 2
done
[ "$HEALED" = "1" ] || { echo "FAIL: 空闲停止后未自愈" >&2; exit 1; }
echo "自愈后 /t/admin/ => 200"

# 自愈后再开一个全新会话：必须同样能完成令牌交换并进入，而不是卡在 503 启动页。
fresh_session_reaches_200 "空闲自愈后"

restore
echo "== 已恢复 IDLE_STOP_MINUTES=30 =="
# 恢复步骤会重建网关容器：网关对租户网络的接入随之丢失，而租户仍是 running。
# 全新会话必须能自动补接入并进入（否则会一直 503 启动页）。
fresh_session_reaches_200 "IDLE 恢复后"
cleanup
trap - EXIT
echo "E2E_OK"
REMOTE

render_remote "$WORK/remote_e2e.sh" "$WORK/remote_e2e.rendered.sh" \
  '__CURPW__' "$(basename "$CUR_PW_FILE")" \
  '__SECONDPW__' "$(basename "$SECOND_PW_FILE")" \
  'BASE_URL="${BASE_URL:?}"' "BASE_URL=\"$BASE_URL\"" \
  'COMPOSE_DIR="${COMPOSE_DIR:?}"' "COMPOSE_DIR=\"$COMPOSE_DIR\"" \
  'SECOND_USER="${SECOND_USER:?}"' "SECOND_USER=\"$SECOND_USER\"" \
  'STAGE_DIR="${STAGE_DIR:?}"' "STAGE_DIR=\"$STAGE_DIR\""

upload_stage "$CUR_PW_FILE" "$SECOND_PW_FILE"
echo "== 阶段 B：在 $HOST 上执行功能与生命周期验收（sudo，可操作 compose） =="
E2E_OUT="$(remote_ok "$HOST" sudo "$WORK/remote_e2e.rendered.sh")" || true
printf '%s\n' "$E2E_OUT"
if printf '%s\n' "$E2E_OUT" | grep -q '^E2E_OK$'; then
  # 阶段 B 的远端 trap 已删除暂存目录；本地不再尝试远端清理。
  STAGE_PENDING=0
  echo "E2E 通过（本地管理员密码文件与远端一致：${ADMIN_PW_FILE}）"
else
  echo "E2E 阶段 B 失败；本地管理员密码文件保持阶段 A 之后的当前值。" >&2
  exit 1
fi
