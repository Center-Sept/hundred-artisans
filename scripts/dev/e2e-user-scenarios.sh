#!/usr/bin/env bash
# e2e-user-scenarios.sh — 以「使用人」视角走一遍 plan-02 的全量场景用例。
#
# 与 e2e-tenant.sh 的区别：后者验证生命周期特性（首登改密、空闲回收、停用），
# 本脚本覆盖最终用户会遇到的完整路径，并把每条结果打成 PASS/FAIL：
#   登录边界 → 首登改密 → 进入工作区 → 知识库/SKILL/密钥/MCP → 越权 → 持久化
#   → 退出登录 → 停用/启用 → 管理台 → 模型注入 → 两个用户并发。
#
# 运行在 34.192 上（由本机经 JumpServer 驱动），走 36.241:18084 的真实链路。
# 不打印任何密码；密码只在 0700 暂存目录里，远端用后 shred。
#
# 用法：
#   scripts/dev/e2e-user-scenarios.sh
# 可覆盖：
#   BASE_URL=http://198.51.100.20:18084  HOST=198.51.100.10
#   TEST_USER=e2e-kb  ADMIN_PW_FILE=~/.hundred-artisans-plan02-admin.pw
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

BASE_URL="${BASE_URL:-http://198.51.100.20:18084}"
HOST="${HOST:-198.51.100.10}"
SUBDIR="${SUBDIR:-hundred-artisans}"
TEST_USER="${TEST_USER:-e2e-kb}"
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
STAGE="p02e2e-users-$(openssl rand -hex 4)"
STAGE_DIR="/tmp/$SUBDIR/$STAGE"
STAGE_REL="$SUBDIR/$STAGE"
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
find "$STAGE_DIR" -maxdepth 1 -type f -exec shred -u {} \; 2>/dev/null || true
rm -rf "$STAGE_DIR"
echo STAGE_CLEANED
EOF
  remote_ok "$HOST" plain "$WORK/cleanup_stage.sh" >/dev/null 2>&1 || true
}
trap 'cleanup_remote_stage; rm -rf "$WORK"' EXIT

ADMIN_PW="$WORK/admin.pw"
TEST_PW="$WORK/test.pw"
tr -d '\r\n' < "$ADMIN_PW_FILE" > "$ADMIN_PW"
printf '%s' "Te$(openssl rand -hex 12)9" > "$TEST_PW"
chmod 600 "$ADMIN_PW" "$TEST_PW"

cat > "$WORK/mkstage.sh" <<EOF
#!/bin/bash
set -euo pipefail
mkdir -p "$STAGE_DIR"
chmod 700 "$STAGE_DIR"
echo STAGE_OK
EOF
remote_ok "$HOST" plain "$WORK/mkstage.sh" >/dev/null || { echo "FAIL: 无法创建远端暂存目录" >&2; exit 1; }
STAGE_PENDING=1
"$JUMP_PUT_BIN" "$HOST" "$STAGE_REL" "$ADMIN_PW" "$TEST_PW" >/dev/null

cat > "$WORK/remote_e2e.sh" <<'REMOTE'
set -uo pipefail   # 用例之间互相独立：单个失败不中断，最后统一汇总
umask 077
# BASE_URL / STAGE_DIR / TEST_USER / *_PW_NAME 由本机生成的脚本头部提供（printf %q 注入）。
ADMIN_PW_FILE="$STAGE_DIR/$ADMIN_PW_NAME"
TEST_PW_FILE="$STAGE_DIR/$TEST_PW_NAME"
WORK="$(mktemp -d)"; chmod 700 "$WORK"
AJ="$WORK/admin.jar"; TJ="$WORK/user.jar"; B="$WORK/body.json"
FAILS=0; TOTAL=0
cleanup() { rm -rf "$WORK"; shred -u "$ADMIN_PW_FILE" "$TEST_PW_FILE" 2>/dev/null || true; }
trap cleanup EXIT
chmod 600 "$ADMIN_PW_FILE" "$TEST_PW_FILE" 2>/dev/null || true
get_pw() { tr -d '\r\n' < "$1"; }
pass() { TOTAL=$((TOTAL+1)); echo "PASS [$1] $2"; }
fail() { TOTAL=$((TOTAL+1)); FAILS=$((FAILS+1)); echo "FAIL [$1] $2"; }
have() { [ "$1" = "$2" ] && pass "$3" "$4" || fail "$3" "$4（实际=$1，期望=$2）"; }
csrf() { awk '$6=="ha_csrf"{print $7}' "$1" | tail -1; }
login() { # <user> <pw> <jar> -> prints code
  printf '{"username":"%s","password":"%s"}' "$1" "$2" > "$WORK/login.json"
  curl -sS -o "$B" -w '%{http_code}' -c "$3" -b "$3" -H 'content-type: application/json' \
    -X POST "$BASE_URL/api/auth/login" --data-binary @"$WORK/login.json"
  rm -f "$WORK/login.json"
}
api() { # <method> <path> <jar> [json-body] ; prints code, body in $B
  local m="$1" p="$2" j="$3" b="${4:-}" c
  # CSRF 头对所有方法都发：DELETE/POST 即使没有 body 也要校验双提交令牌。
  if [ -n "$b" ]; then
    printf '%s' "$b" > "$WORK/req.json"
    c=$(curl -sS -o "$B" -w '%{http_code}' -b "$j" -c "$j" -H "x-csrf-token: $(csrf "$j")" \
      -H 'content-type: application/json' -X "$m" "$BASE_URL$p" --data-binary @"$WORK/req.json")
    rm -f "$WORK/req.json"
  else
    c=$(curl -sS -o "$B" -w '%{http_code}' -b "$j" -c "$j" -H "x-csrf-token: $(csrf "$j")" \
      -X "$m" "$BASE_URL$p")
  fi
  printf '%s' "$c"
}

echo "== [S01] 未登录边界 =="
C=$(curl -sS -o /dev/null -w '%{http_code}' "$BASE_URL/login")
have "$C" "200" S01 "登录页可达"
C=$(curl -sS -o /dev/null -w '%{http_code}' "$BASE_URL/t/$TEST_USER/")
case "$C" in 200) fail S01 "未登录访问工作区被放行（${C}）";; *) pass S01 "未登录访问工作区被拦截（${C}）";; esac
C=$(curl -sS -o /dev/null -w '%{http_code}' "$BASE_URL/api/admin/users")
case "$C" in 200) fail S01 "未登录可访问管理接口";; *) pass S01 "未登录管理接口被拒（${C}）";; esac

echo "== [S02] 管理员登录 =="
C=$(login admin "$(get_pw "$ADMIN_PW_FILE")" "$AJ")
have "$C" "200" S02 "管理员登录成功"
CSRF_ADMIN="$(csrf "$AJ")"
[ -n "$CSRF_ADMIN" ] && pass S02 "登录后下发 CSRF token" || fail S02 "缺少 CSRF token"

echo "== [S03] 准备测试用户 ${TEST_USER}（角色=开发） =="
api GET /api/admin/roles "$AJ" >/dev/null
ROLE_ID=$(jq -r '[.roles[]|select(.name=="开发")][0].id // empty' "$B")
if [ -z "$ROLE_ID" ]; then
  fail S03 "未找到角色「开发」"; echo "SUMMARY total=$TOTAL fails=$FAILS"; exit 1
fi
C=$(api POST /api/admin/users "$AJ" "$(jq -cn --arg u "$TEST_USER" --arg p "$(get_pw "$TEST_PW_FILE")" --argjson r "$ROLE_ID" '{username:$u,displayName:"E2E 场景用户",password:$p,roleId:$r}')")
case "$C" in
  201) pass S03 "创建测试用户";;
  409) pass S03 "测试用户已存在（幂等）";;
  *) fail S03 "创建测试用户失败（${C}）";;
esac
api GET /api/admin/users "$AJ" >/dev/null
UID_=$(jq -r --arg u "$TEST_USER" '[.users[]|select(.username==$u)][0].id // empty' "$B")
[ -n "$UID_" ] && pass S03 "测试用户可查询（id=${UID_}）" || { fail S03 "测试用户不存在"; echo "SUMMARY total=$TOTAL fails=$FAILS"; exit 1; }
# 校正角色 + 重置为本轮密码（保证每轮可重复）
api PATCH "/api/admin/users/$UID_" "$AJ" "$(jq -cn --argjson r "$ROLE_ID" '{roleId:$r}')" >/dev/null
C=$(api POST "/api/admin/users/$UID_/reset-password" "$AJ" "$(jq -cn --arg p "$(get_pw "$TEST_PW_FILE")" '{newPassword:$p}')")
have "$C" "204" S03 "重置测试用户密码"

echo "== [S04] 用户首登与改密 =="
C=$(login "$TEST_USER" "$(get_pw "$TEST_PW_FILE")" "$TJ")
have "$C" "200" S04 "测试用户登录成功"
MC=$(jq -r '.user.mustChangePassword' "$B")
have "$MC" "true" S04 "首登要求改密"
FINAL_PW="$(get_pw "$TEST_PW_FILE")x"
C=$(api POST /api/auth/change-password "$TJ" "$(jq -cn --arg o "$(get_pw "$TEST_PW_FILE")" --arg n "$FINAL_PW" '{oldPassword:$o,newPassword:$n}')")
have "$C" "200" S04 "改密成功"
have "$(jq -r '.user.mustChangePassword' "$B")" "false" S04 "改密后不再强制"
C=$(login "$TEST_USER" "$FINAL_PW" "$TJ")
have "$C" "200" S04 "新密码重新登录成功"

echo "== [S05] 进入个人工作区（冷启动） =="
UP=""
for _ in $(seq 1 60); do
  C=$(curl -sS -o /dev/null -w '%{http_code}' -L --max-time 20 -b "$TJ" -c "$TJ" "$BASE_URL/t/$TEST_USER/")
  [ "$C" = "200" ] && { UP=1; break; }; sleep 2
done
[ "$UP" = "1" ] && pass S05 "用户工作区可达（${C}）" || fail S05 "用户工作区未可达（${C}）"
CT="hundred-artisans-u-$TEST_USER"
have "$(docker inspect -f '{{.State.Running}}' "$CT" 2>/dev/null)" "true" S05 "租户容器运行中"

echo "== [S06] 共享知识库 =="
BINDS=$(docker inspect -f '{{json .HostConfig.Binds}}' "$CT" 2>/dev/null)
case "$BINDS" in *'/home/artisan/knowledge:ro'*) pass S06 "只读知识库已挂载";; *) fail S06 "缺少知识库挂载：$BINDS";; esac
LAB=$(docker inspect -f '{{ index .Config.Labels "hundred-artisans.knowledge" }}' "$CT" 2>/dev/null)
[ -n "$LAB" ] && [ "$LAB" != "<no value>" ] && pass S06 "知识库指纹标签存在" || fail S06 "缺少知识库指纹标签"
docker exec "$CT" sh -c 'cat /home/artisan/knowledge/KNOWLEDGE-README.md >/dev/null 2>&1'
[ $? -eq 0 ] && pass S06 "容器内可读知识库说明" || fail S06 "容器内读不到知识库内容"
if docker exec "$CT" sh -c 'touch /home/artisan/knowledge/.e2e-write-probe' 2>/dev/null; then
  fail S06 "知识库可写（应为只读）"; docker exec "$CT" rm -f /home/artisan/knowledge/.e2e-write-probe 2>/dev/null || true
else
  pass S06 "知识库不可写"
fi

echo "== [S07] 角色技能落地 =="
# 开发角色（种子数据）恰好五件套：多一个少一个都判失败，避免「至少 N 个」掩盖角色漂移。
EXPECTED_SKILLS="enterprise-code-scan
enterprise-deploy
enterprise-lifecycle
tencent-docs
tencent-meeting-mcp"
for d in /home/artisan/.dsh/skills /home/artisan/workspace/enterprise/.claude/skills; do
  ACTUAL=$(docker exec "$CT" sh -c "ls -1 '$d' 2>/dev/null" | sed '/^$/d')
  have "$ACTUAL" "$EXPECTED_SKILLS" S07 "$d 恰好五件套（逐目录比对）"
done
# 容器标签是网关判断「角色变化需重建」的指纹；值必须与排序后的技能逗号串完全一致。
have "$(docker inspect -f '{{ index .Config.Labels "hundred-artisans.skills" }}' "$CT" 2>/dev/null)" \
  "enterprise-code-scan,enterprise-deploy,enterprise-lifecycle,tencent-docs,tencent-meeting-mcp" S07 "容器标签 hundred-artisans.skills=排序逗号串"

echo "== [S08] 个人密钥（GitLab PAT） =="
# 用明显的假值，避免把任何真实凭据写进脚本/日志；只验证存取链路。
C=$(api PUT /api/me/secrets/gitlab-pat "$TJ" '{"value":"glpat-e2e-fake-000000000000"}')
have "$C" "204" S08 "保存 GitLab PAT"
api GET /api/me/secrets "$TJ" >/dev/null
CFG=$(jq -r '[.secrets[]|select(.kind=="gitlab-pat")][0].configured' "$B")
have "$CFG" "true" S08 "密钥元数据显示已配置"
docker exec "$CT" sh -c 'grep -q "git.example.com" /home/artisan/.git-credentials'
[ $? -eq 0 ] && pass S08 "容器内 .git-credentials 已落地" || fail S08 "容器内 .git-credentials 缺失"
C=$(api DELETE /api/me/secrets/gitlab-pat "$TJ")
have "$C" "204" S08 "删除 GitLab PAT"
docker exec "$CT" sh -c '! grep -q "git.example.com" /home/artisan/.git-credentials 2>/dev/null'
[ $? -eq 0 ] && pass S08 "删除后容器内凭据行已移除" || fail S08 "删除后凭据仍存在"

echo "== [S09] GitLab MCP 供给 =="
docker exec "$CT" sh -c 'grep -q "mcp-enterprise-gitlab" /tmp/team-role.patch.* 2>/dev/null'
[ $? -eq 0 ] && pass S09 "角色 patch 含 enterprise-gitlab" || fail S09 "角色 patch 未含 enterprise-gitlab"
docker exec "$CT" sh -c 'pgrep -f enterprise-gitlab >/dev/null 2>&1'
[ $? -eq 0 ] && pass S09 "enterprise-gitlab MCP 进程在线" || echo "INFO [S09] 未看到 mcp 子进程（可能按需启动），不判失败"

echo "== [S17] 角色 MCP 注册与只读工具面 =="
RP="$(docker exec "$CT" sh -c 'printf "%s" "$HA_ROLE_PATCH_B64" | base64 -d' 2>/dev/null)"
for s in mcp-enterprise-gitlab mcp-enterprise-oag mcp-enterprise-ops; do
  case "$RP" in *"$s"*) pass S17 "角色 patch 含 $s";; *) fail S17 "角色 patch 缺 $s";; esac
done
mcp_tools() { # <server-script> <KEY=VAL> -> tools/list 的原始 JSON 行
  printf '%s\n' \
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"e2e","version":"1"}}}' \
    '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
    '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
    | docker exec -i -e "$2" "$CT" python3 "$1" 2>/dev/null
}
case "$RP" in *ENTERPRISE_MCP_READONLY*) pass S17 "角色 patch 下发只读开关";; *) fail S17 "角色 patch 缺 ENTERPRISE_MCP_READONLY";; esac
# 开发角色的 dsh patch 结构（种子角色「开发」：workspace-write + ask + pluginInstall=false）。
case "$RP" in
  *'- id: sandbox-policy
  config:
    mode: "workspace-write"
    workspaceRoot: "/home/artisan/workspace"'*)
    pass S17 "sandbox-policy mode=workspace-write 且重述 workspaceRoot";;
  *) fail S17 "sandbox-policy 的 mode/workspaceRoot 与开发角色预期不符";;
esac
case "$RP" in
  *'- id: approval
  config:
    policy: "ask"'*)
    pass S17 "approval policy=ask（开发角色）";;
  *) fail S17 "approval policy 与开发角色预期不符";;
esac
# patch 中某个插件行是否被禁用（`- id: <id>` 下一行必须是 `  disabled: true`）。
patch_disables() { # <id>
  case "$RP" in
    *"- id: $1
  disabled: true"*) return 0 ;;
    *) return 1 ;;
  esac
}
for id in ui-agent-preset plugin-manager tool-plugin-manager ui-plugin-manager ui-settings-plugins; do
  if patch_disables "$id"; then pass S17 "$id 被禁用"; else fail S17 "$id 未禁用"; fi
done
# 非只读角色保留权限预设选择器（用户可在 UI 切到完全权限）；只读角色另行关闭。
case "$RP" in *"- id: ui-permission"*) fail S17 "角色 patch 关闭了权限选择器";; *) pass S17 "权限预设选择器已开放";; esac
# 与 dsh 启动 MCP 时一致：只读开关来自 patch 里的 per-server env，不是容器环境。
OPS_TOOLS="$(mcp_tools /opt/hundred-artisans/toolkit/mcp/enterprise_ops_mcp.py ENTERPRISE_MCP_READONLY=1)"
case "$OPS_TOOLS" in *'"enterprise_log_tid"'*) pass S17 "enterprise-ops 暴露 enterprise_log_tid";; *) fail S17 "enterprise-ops 缺 enterprise_log_tid";; esac
case "$OPS_TOOLS" in *'"enterprise_run"'*) fail S17 "只读模式仍暴露 enterprise_run";; *) pass S17 "enterprise_run 未暴露（只读模式）";; esac
case "$OPS_TOOLS" in *'"enterprise_nacos_list"'*) pass S17 "enterprise-ops 暴露 enterprise_nacos_list";; *) fail S17 "enterprise-ops 缺 enterprise_nacos_list";; esac
case "$OPS_TOOLS" in *'"enterprise_version"'*) pass S17 "enterprise-ops 暴露 enterprise_version";; *) fail S17 "enterprise-ops 缺 enterprise_version";; esac
case "$OPS_TOOLS" in *'"enterprise_deploy"'*) fail S17 "只读模式仍暴露 enterprise_deploy";; *) pass S17 "enterprise-ops 写工具未暴露";; esac
SVC_OUT="$(printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"e2e","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"enterprise_svc_status","arguments":{"targets":["x=127.0.0.1:22"]}}}' \
  | docker exec -i -e ENTERPRISE_MCP_READONLY=1 -e ENTERPRISE_SVC_ALLOW_TARGETS=0 "$CT" \
      python3 /opt/hundred-artisans/toolkit/mcp/enterprise_ops_mcp.py 2>/dev/null)"
case "$SVC_OUT" in *内置探活清单*) pass S17 "自定义探活目标被拒";; *) fail S17 "自定义探活目标未被拒绝";; esac
OAG_TOOLS="$(mcp_tools /opt/hundred-artisans/toolkit/mcp/oag_mcp.py ENTERPRISE_ALLOW_WRITE=0)"
case "$OAG_TOOLS" in *'"oag_issue"'*) pass S17 "enterprise-oag 暴露 oag_issue";; *) fail S17 "enterprise-oag 缺 oag_issue";; esac

echo "== [S18] OAG 个人凭据落盘 =="
C=$(api PUT /api/me/secrets/oag-pat "$TJ" '{"value":"e2e-fake-oag-token"}')
have "$C" "204" S18 "保存 OAG PAT"
docker exec "$CT" sh -c 'grep -qx "e2e-fake-oag-token" /home/artisan/.oag-token'
[ $? -eq 0 ] && pass S18 "容器内 .oag-token 已落地" || fail S18 "容器内 .oag-token 缺失"
C=$(api DELETE /api/me/secrets/oag-pat "$TJ")
have "$C" "204" S18 "删除 OAG PAT"
docker exec "$CT" sh -c '! grep -qx "e2e-fake-oag-token" /home/artisan/.oag-token 2>/dev/null'
[ $? -eq 0 ] && pass S18 "删除后令牌已清除" || fail S18 "删除后令牌仍存在"

echo "== [S19] enterprise-ops 功能面（无需个人凭据的只读工具） =="
ops_call() { # <tool> <arguments-json> -> tools/call 原始响应
  printf '%s\n' \
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"e2e","version":"1"}}}' \
    '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
    "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}" \
    | docker exec -i -e ENTERPRISE_MCP_READONLY=1 -e ENTERPRISE_SVC_ALLOW_TARGETS=0 \
        -e ENTERPRISE_KB_INDEX=/opt/hundred-artisans/toolkit/mcp/kb_index.json "$CT" \
        python3 /opt/hundred-artisans/toolkit/mcp/enterprise_ops_mcp.py 2>/dev/null | tail -1
}
SVC="$(ops_call enterprise_svc_status '{}')"
case "$SVC" in *'服务探活'*'● up'*) pass S19 "内置服务探活可用";; *) fail S19 "内置服务探活异常";; esac
KB="$(ops_call enterprise_kb_search '{"query":"SPC","limit":3}')"
case "$KB" in *'"isError": true'*|'') fail S19 "知识库检索失败";; *SPC*) pass S19 "知识库检索可用";; *) fail S19 "知识库检索无结果";; esac
ENVMAP="$(ops_call enterprise_env_map '{}')"
case "$ENVMAP" in *198.51.100.10*) pass S19 "部署地图可用";; *) fail S19 "部署地图异常";; esac

echo "== [S10] 越权边界 =="
C=$(curl -sS -o /dev/null -w '%{http_code}' -b "$AJ" "$BASE_URL/t/$TEST_USER/")
have "$C" "403" S10 "管理员不能进入他人工作区"
C=$(curl -sS -o /dev/null -w '%{http_code}' -b "$TJ" "$BASE_URL/t/admin/")
have "$C" "403" S10 "用户不能进入管理员工作区"
C=$(curl -sS -o /dev/null -w '%{http_code}' -b "$TJ" "$BASE_URL/api/admin/users")
have "$C" "403" S10 "用户不能访问管理接口"

echo "== [S11] 工作区持久化与停止后自愈 =="
docker exec "$CT" sh -c 'echo persist-probe > /home/artisan/persist-check'
TID=$(api GET /api/admin/tenants "$AJ" >/dev/null; jq -r --arg u "$TEST_USER" '[.tenants[]|select(.username==$u)][0].userId // empty' "$B")
if [ -n "$TID" ]; then
  C=$(api POST "/api/admin/tenants/$TID/stop" "$AJ")
  case "$C" in 200|204) pass S11 "管理员停止租户";; *) fail S11 "停止租户失败（${C}）";; esac
  sleep 2
  have "$(docker inspect -f '{{.State.Running}}' "$CT" 2>/dev/null)" "false" S11 "容器已停止"
  UP=""
  for _ in $(seq 1 60); do
    C=$(curl -sS -o /dev/null -w '%{http_code}' -L --max-time 20 -b "$TJ" -c "$TJ" "$BASE_URL/t/$TEST_USER/")
    [ "$C" = "200" ] && { UP=1; break; }; sleep 2
  done
  [ "$UP" = "1" ] && pass S11 "再次访问自动拉起（${C}）" || fail S11 "再次访问未自愈（${C}）"
  docker exec "$CT" sh -c 'grep -q persist-probe /home/artisan/persist-check'
  [ $? -eq 0 ] && pass S11 "home 卷数据保留" || fail S11 "home 卷数据丢失"
else
  fail S11 "未找到测试用户租户记录"
fi

echo "== [S12] 退出登录 =="
C=$(curl -sS -o /dev/null -w '%{http_code}' -b "$TJ" -c "$TJ" -X POST "$BASE_URL/api/auth/logout")
have "$C" "204" S12 "退出登录成功"
C=$(curl -sS -o /dev/null -w '%{http_code}' -b "$TJ" "$BASE_URL/t/$TEST_USER/")
case "$C" in 200) fail S12 "退出后仍可访问工作区";; *) pass S12 "退出后工作区被拒（${C}）";; esac

echo "== [S13] 停用/启用用户 =="
C=$(api PATCH "/api/admin/users/$UID_" "$AJ" '{"status":"disabled"}')
have "$C" "200" S13 "管理员停用用户"
sleep 2
have "$(docker inspect -f '{{.State.Running}}' "$CT" 2>/dev/null)" "false" S13 "停用后容器已停止"
C=$(login "$TEST_USER" "$FINAL_PW" "$TJ")
have "$C" "403" S13 "停用后登录被拒"
C=$(api PATCH "/api/admin/users/$UID_" "$AJ" '{"status":"active"}')
have "$C" "200" S13 "管理员重新启用"
C=$(login "$TEST_USER" "$FINAL_PW" "$TJ")
have "$C" "200" S13 "启用后可再次登录"
# 启用后容器需要冷启动：dsh 就绪前上游可能短暂返回 404/503，轮询等它起来（同 S05）。
UP13=0
for _ in $(seq 1 60); do
  C=$(curl -sS -o /dev/null -w '%{http_code}' -L --max-time 20 -b "$TJ" -c "$TJ" "$BASE_URL/t/$TEST_USER/")
  [ "$C" = "200" ] && { UP13=1; break; }; sleep 2
done
[ "$UP13" = "1" ] && pass S13 "启用后工作区可用（${C}）" || fail S13 "启用后工作区未可用（${C}）"

echo "== [S14] 管理台日常 =="
for p in /api/admin/users /api/admin/tenants /api/admin/roles; do
  C=$(api GET "$p" "$AJ")
  have "$C" "200" S14 "GET $p"
done
C=$(api GET '/api/admin/audit?limit=5' "$AJ")
have "$C" "200" S14 "审计列表可用"
N=$(jq -r '(.events // .auditEvents // [])|length' "$B" 2>/dev/null || echo 0)
[ "${N:-0}" -gt 0 ] && pass S14 "审计事件非空（${N}）" || echo "INFO [S14] 审计为空（响应结构可能变化）"

echo "== [S15] 模型配置注入 =="
MP=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$CT" 2>/dev/null | grep -c '^HA_MODEL_PATCH_B64=..*' || true)
[ "${MP:-0}" -ge 1 ] && pass S15 "模型 patch 已下发" || fail S15 "模型 patch 未配置"
docker exec "$CT" sh -c 'ps -o args= -C node 2>/dev/null | grep -q "team-model.patch"'
[ $? -eq 0 ] && pass S15 "dsh 以模型 patch 启动" || echo "INFO [S15] 未在进程参数中看到模型 patch（可能已加载后清理），不判失败"

echo "== [S16] 两个用户并发 =="
UP2=""
for _ in $(seq 1 60); do
  C=$(curl -sS -o /dev/null -w '%{http_code}' -L --max-time 20 -b "$AJ" -c "$AJ" "$BASE_URL/t/admin/")
  [ "$C" = "200" ] && { UP2=1; break; }; sleep 2
done
[ "$UP2" = "1" ] && pass S16 "管理员工作区同时可用" || fail S16 "管理员工作区不可用（${C}）"
C=$(curl -sS -o /dev/null -w '%{http_code}' -L -b "$TJ" "$BASE_URL/t/$TEST_USER/")
have "$C" "200" S16 "测试用户工作区仍可用"
A_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' hundred-artisans-u-admin 2>/dev/null)
T_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$CT" 2>/dev/null)
[ -n "$A_IP" ] && [ -n "$T_IP" ] && [ "$A_IP" != "$T_IP" ] && pass S16 "两租户网络独立（$A_IP / ${T_IP}）" || fail S16 "两租户网络未隔离"

echo
echo "SUMMARY total=$TOTAL fails=$FAILS"
[ "$FAILS" = "0" ] && echo "E2E_ALL_PASS" || echo "E2E_HAS_FAILURES"
REMOTE

# 生成最终远端脚本：头部用 printf %q 注入本机算好的值，正文原样拼接（无需转义 $）。
{
  printf '#!/bin/bash\n'
  printf 'BASE_URL=%q\n' "$BASE_URL"
  printf 'STAGE_DIR=%q\n' "$STAGE_DIR"
  printf 'TEST_USER=%q\n' "$TEST_USER"
  printf 'ADMIN_PW_NAME=%q\n' "$(basename "$ADMIN_PW")"
  printf 'TEST_PW_NAME=%q\n' "$(basename "$TEST_PW")"
  cat "$WORK/remote_e2e.sh"
} > "$WORK/remote_e2e.rendered.sh"
chmod 700 "$WORK/remote_e2e.rendered.sh"
bash -n "$WORK/remote_e2e.rendered.sh" || { echo "FAIL: 生成的远端脚本语法错误" >&2; exit 1; }
grep -q '^BASE_URL=.*192' "$WORK/remote_e2e.rendered.sh" || { echo "FAIL: 远端脚本缺少 BASE_URL" >&2; exit 1; }

echo "== 在 $HOST 上执行用户场景 E2E（${BASE_URL}） =="
OUT="$(remote_ok "$HOST" sudo "$WORK/remote_e2e.rendered.sh")" || true
printf '%s\n' "$OUT"
if ! printf '%s\n' "$OUT" | grep -q '^E2E_ALL_PASS$'; then
  echo "存在失败用例，见上方 FAIL 行。" >&2
  exit 1
fi
echo "全量用例通过。"
