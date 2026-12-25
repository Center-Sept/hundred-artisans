#!/usr/bin/env bash
# dsh 运行时特性探针（只读、可重复执行，不修改仓库、不装全局包）
#
# 用法:
#   docs/runtime/probe.sh                # 使用默认 PROBE_ROOT=/tmp/hundred-artisans-probe
#   PROBE_ROOT=/tmp/hundred-artisans-probe docs/runtime/probe.sh
#
# 前置: 在 PROBE_ROOT 内已执行过
#   npm install --no-audit --no-fund @deepseek-ai/dsh@0.2.2-rc.5
#
# 行为: 用独立的 DSH_HOME 在 127.0.0.1:3199 启动 dsh web，探测 HTTP/WS 鉴权、
#       外部 authority 信任 fence（--trusted-host 生效性）、--public-url 前缀形态
#       （含缺省斜杠）、真实 plugins bundle、DSH_HOME 落点、启动耗时与 RSS；
#       结束后 kill 本脚本启动的进程，并删除 WORK/DSH_HOME（含 Cookie jar/头部文件）。
#       输出中的启动令牌与 Cookie 值一律替换为 <redacted>；令牌不进入任何进程 argv。
#
# 环境: 已在 macOS (Darwin arm64) 的 loopback 上实测；Linux/容器内需另行验证。

set -u
umask 077

PROBE_ROOT="${PROBE_ROOT:-/tmp/hundred-artisans-probe}"
PROBE_BASE="/tmp/hundred-artisans-probe"
PORT="${PROBE_PORT:-3199}"
HOST="127.0.0.1"
EXTERNAL_AUTHORITY="${PROBE_TRUSTED_HOST:-app.example:$PORT}"
UNTRUSTED_AUTHORITY="evil.example:$PORT"
NODE24_BIN="$HOME/.nvm/versions/node/v24.23.0/bin"

export PATH="$NODE24_BIN:$PATH"

die() { printf 'FATAL: %s\n' "$*" >&2; exit 1; }

# 规范化路径：拒绝含 '..'，要求路径存在，用 cd+pwd -P 取真实路径（解符号链接，macOS /tmp→/private/tmp）
canon_dir() {
  local p="$1"
  case "$p" in *..*) return 1 ;; esac
  [ -d "$p" ] || return 1
  ( cd "$p" 2>/dev/null && pwd -P )
}

PROBE_ROOT_REAL="$(canon_dir "$PROBE_ROOT")" \
  || die "PROBE_ROOT 不存在、不是目录或含 '..': ${PROBE_ROOT}（请先在真实路径安装 dsh）"
PROBE_BASE_REAL="$(canon_dir "$PROBE_BASE")" \
  || die "probe 基准目录不存在: $PROBE_BASE"
case "$PROBE_ROOT_REAL" in
  "$PROBE_BASE_REAL"|"$PROBE_BASE_REAL"/*) ;;
  *) die "PROBE_ROOT 必须位于 $PROBE_BASE_REAL 之内（实际: ${PROBE_ROOT_REAL}）" ;;
esac
# 后续一律使用规范化后的真实路径
PROBE_ROOT="$PROBE_ROOT_REAL"
DSH_BIN="$PROBE_ROOT/node_modules/.bin/dsh"
DSH_HOME_DIR="$PROBE_ROOT/home"
WORK="$PROBE_ROOT/run"

# 只允许删除规范化后位于 PROBE_BASE_REAL 之内的路径
safe_rm() {
  local p="$1" real
  case "$p" in *..*) die "refuse rm -rf with '..': $p" ;; esac
  if [ -d "$p" ]; then
    real="$(cd "$p" 2>/dev/null && pwd -P)" || die "无法规范化: $p"
  elif [ -e "$p" ]; then
    real="$(cd "$(dirname "$p")" 2>/dev/null && pwd -P)/$(basename "$p")" || die "无法规范化父目录: $p"
  else
    # 不存在：规范化父目录后拼接，父目录必须在基准内
    real="$(cd "$(dirname "$p")" 2>/dev/null && pwd -P)/$(basename "$p")" || return 0
  fi
  case "$real" in
    "$PROBE_BASE_REAL"|"$PROBE_BASE_REAL"/*) ;;
    *) die "refuse to rm -rf outside $PROBE_BASE_REAL: $real" ;;
  esac
  rm -rf -- "$p"
}

redact() {
  # token=<值> 与 dsh-auth-...=<值> 的取值替换为 <redacted>
  sed -E 's/(token=)[^&"[:space:]]+/\1<redacted>/g; s/(dsh-auth-[A-Za-z0-9_-]+=)[^;[:space:]]+/\1<redacted>/g'
}

[ -x "$DSH_BIN" ] || die "未找到 ${DSH_BIN}；请先在 $PROBE_ROOT 安装 @deepseek-ai/dsh"
command -v node >/dev/null || die "PATH 中没有 node（需要 >=24.9）"

NODE_VER="$(node -v)"
DSH_VER="$(node "$DSH_BIN" --version 2>/dev/null || echo unknown)"

safe_rm "$WORK"
safe_rm "$DSH_HOME_DIR"   # 冷启动：round A 首次启动耗时
mkdir -p "$WORK" "$DSH_HOME_DIR"
chmod 700 "$PROBE_ROOT" "$WORK" "$DSH_HOME_DIR"

echo "### environment"
echo "node=$NODE_VER dsh=$DSH_VER host=$(uname -srm) probe_root=$PROBE_ROOT port=$PORT"
echo "trusted_host=$EXTERNAL_AUTHORITY untrusted_host=$UNTRUSTED_AUTHORITY"
echo

SERVER_PID=""

stop_server() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$SERVER_PID" 2>/dev/null || break
      sleep 0.3
    done
    kill -9 "$SERVER_PID" 2>/dev/null || true
  fi
  SERVER_PID=""
}

cleanup() {
  stop_server
  # 删除本次产生的日志、Cookie jar、头部文件与 DSH_HOME（凭据）
  safe_rm "$WORK"
  safe_rm "$DSH_HOME_DIR"
}
trap cleanup EXIT INT TERM

wait_ready() {
  local start="$1" i code
  for i in $(seq 1 240); do
    code="$(curl -s -o /dev/null -w '%{http_code}' "http://$HOST:$PORT/" 2>/dev/null || true)"
    if [ -n "$code" ] && [ "$code" != "000" ]; then
      echo "$(( $(date +%s) - start ))"
      return 0
    fi
    kill -0 "$SERVER_PID" 2>/dev/null || { echo "-1"; return 1; }
    sleep 0.5
  done
  echo "-1"
  return 1
}

parse_server_url() {
  # 从启动日志取打印的 URL（含 token）；最多等 5s
  local log="$1" i line
  for i in $(seq 1 50); do
    line="$(grep -aoE 'https?://[^[:space:]]+token=[^[:space:]]+' "$log" 2>/dev/null | tail -1)"
    if [ -n "$line" ]; then printf '%s' "$line"; return 0; fi
    sleep 0.1
  done
}

# 启动前检查端口：只报告并给出可执行动作，绝不杀非本脚本进程
check_port_free() {
  local pids info
  pids="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | tr '\n' ' ' | sed 's/ *$//')"
  [ -z "$pids" ] && return 0
  info="$(ps -o pid=,command= -p "${pids// /,}" 2>/dev/null | sed 's/^ *//' | tr '\n' ';')"
  die "端口 $PORT 已被占用（非本脚本启动）: PID=[$pids] 命令=[$info]。请先 kill ${pids}，或设置 PROBE_PORT 换端口后重试。"
}

start_server() {
  local tag="$1"; shift
  local log="$WORK/server-$tag.log"
  check_port_free
  : > "$log"
  DSH_HOME="$DSH_HOME_DIR" node "$DSH_BIN" web --no-open --host "$HOST" --port "$PORT" "$@" \
    >"$log" 2>&1 &
  SERVER_PID=$!
  START_TS=$(date +%s)
  READY_SECS="$(wait_ready "$START_TS")"
  if [ "$READY_SECS" = "-1" ]; then
    echo "启动失败或超时；日志尾部:"
    tail -30 "$log" | redact
    return 1
  fi
}

# 把含令牌的 URL 写进 0600 的 curl 配置文件，避免令牌进入 argv
write_curl_cfg() {
  # $1 = 目标配置文件, $2 = 完整 URL
  printf 'url = "%s"\n' "$2" > "$1"
  chmod 600 "$1"
}

dump_headers() {
  echo "  $1"
  grep -aiE '^(HTTP/|location:|set-cookie:|content-type:|cache-control:|referrer-policy:|www-authenticate:|sec-fetch-)' "$2" \
    | redact | sed 's/^/    /'
  echo "    body[0:200]=$(head -c 200 "$3" 2>/dev/null | tr '\n' ' ' | redact)"
}

# 从 jar 中取指定 cookie 名（dsh-auth-*）的 "name=value"
cookie_from_jar() {
  awk -F'\t' '{ for(i=1;i<=NF;i++) if ($i ~ /^dsh-auth-/) { print $i"="$ (i+1); exit } }' "$1" 2>/dev/null
}

probe_ws() {
  # $1=标题 $2=port $3=host header $4=origin header (可空) $5=cookie 文件(可空)
  local title="$1" port="$2" hosthdr="$3" origin="$4" cookiefile="$5"
  DSH_PROBE_TITLE="$title" DSH_PROBE_PORT="$port" DSH_PROBE_HOST="$hosthdr" \
    DSH_PROBE_ORIGIN="$origin" DSH_PROBE_COOKIEFILE="$cookiefile" node - <<'NODE' || true
const http = require('node:http')
const crypto = require('node:crypto')
const fs = require('node:fs')
const port = Number(process.env.DSH_PROBE_PORT)
const title = process.env.DSH_PROBE_TITLE
let cookie = ''
try { cookie = fs.readFileSync(process.env.DSH_PROBE_COOKIEFILE || '', 'utf8').trim() } catch {}
const headers = {
  Connection: 'Upgrade', Upgrade: 'websocket',
  'Sec-WebSocket-Version': '13',
  'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
  Host: process.env.DSH_PROBE_HOST || '',
}
if (process.env.DSH_PROBE_ORIGIN) headers.Origin = process.env.DSH_PROBE_ORIGIN
if (cookie) headers.Cookie = cookie
const req = http.request({ host: '127.0.0.1', port, path: '/api/remote.mux', method: 'GET', headers })
req.on('upgrade', (res, socket) => {
  console.log(`    ${title}: status=${res.statusCode} upgrade=${res.headers.upgrade || ''}`)
  socket.destroy(); process.exit(0)
})
req.on('response', res => {
  console.log(`    ${title}: status=${res.statusCode} (no upgrade)`)
  res.resume(); res.on('end', () => process.exit(0))
})
req.on('error', e => { console.log(`    ${title}: error=${e.code || e.message}`); process.exit(0) })
req.end()
NODE
}

probe_basic() {
  # $1=tag $2=token
  local tag="$1" token="$2"
  local jar="$WORK/cookies-$tag.txt"
  local cfg="$WORK/url-$tag.cfg"
  rm -f "$jar" "$cfg"

  echo "## $tag"

  # 根、/ui/、/index.html（无 Cookie）
  echo "  GET / (no cookie)"
  curl -sS -D "$WORK/$tag-root.h" -o "$WORK/$tag-root.b" "http://$HOST:$PORT/" || true
  dump_headers "root:" "$WORK/$tag-root.h" "$WORK/$tag-root.b"
  echo "  GET /ui/ (no cookie)"
  curl -sS -D "$WORK/$tag-ui.h" -o "$WORK/$tag-ui.b" "http://$HOST:$PORT/ui/" || true
  dump_headers "ui:" "$WORK/$tag-ui.h" "$WORK/$tag-ui.b"
  echo "  GET /index.html (no cookie)"
  curl -sS -D "$WORK/$tag-index.h" -o "$WORK/$tag-index.b" "http://$HOST:$PORT/index.html" || true
  dump_headers "index:" "$WORK/$tag-index.h" "$WORK/$tag-index.b"

  # 令牌交换（loopback；令牌经 0600 配置文件传入，不进 argv）
  write_curl_cfg "$cfg" "http://$HOST:$PORT/?token=$token"
  echo "  GET /?token=<redacted> (cookie exchange, origin root)"
  curl -sS -K "$cfg" -D "$WORK/$tag-token.h" -o "$WORK/$tag-token.b" -c "$jar" || true
  dump_headers "token-exchange:" "$WORK/$tag-token.h" "$WORK/$tag-token.b"

  echo "  GET / (with cookie)"
  curl -sS -D "$WORK/$tag-auth.h" -o "$WORK/$tag-auth.b" -b "$jar" "http://$HOST:$PORT/" || true
  dump_headers "root-with-cookie:" "$WORK/$tag-auth.h" "$WORK/$tag-auth.b"
  echo "  GET /index.html (with cookie)"
  curl -sS -D "$WORK/$tag-index-auth.h" -o "$WORK/$tag-index-auth.b" -b "$jar" "http://$HOST:$PORT/index.html" || true
  dump_headers "index-with-cookie:" "$WORK/$tag-index-auth.h" "$WORK/$tag-index-auth.b"

  echo "  POST /api/__probe__ (with cookie)"
  curl -sS -X POST -D "$WORK/$tag-api-auth.h" -o "$WORK/$tag-api-auth.b" -b "$jar" \
    -H 'content-type: application/json' --data '{}' "http://$HOST:$PORT/api/__probe__" || true
  dump_headers "api-with-cookie:" "$WORK/$tag-api-auth.h" "$WORK/$tag-api-auth.b"
  echo "  POST /api/__probe__ (no cookie)"
  curl -sS -X POST -D "$WORK/$tag-api-noauth.h" -o "$WORK/$tag-api-noauth.b" \
    -H 'content-type: application/json' --data '{}' "http://$HOST:$PORT/api/__probe__" || true
  dump_headers "api-no-cookie:" "$WORK/$tag-api-noauth.h" "$WORK/$tag-api-noauth.b"

  # 真实相对 bundle：从 index 取 href="plugins/??...&rev=..."
  local rel
  rel="$(grep -aoE 'href="plugins/\?\?[^"]+"' "$WORK/$tag-index-auth.b" 2>/dev/null | head -1 | sed -E 's/^href="//; s/"$//' | sed 's/&amp;/\&/g')"
  if [ -n "$rel" ]; then
    echo "  GET /$rel (real bundle, no cookie)"
    curl -sS --max-time 30 -D "$WORK/$tag-bundle.h" -o /dev/null "http://$HOST:$PORT/$rel" || true
    dump_headers "bundle:" "$WORK/$tag-bundle.h" /dev/null
  else
    echo "  (index 中未找到相对 plugins bundle 引用)"
  fi

  # WebSocket（loopback，与 cookie 同 authority）
  local cookie_hdr="$WORK/ws-cookie-$tag.txt"
  cookie_from_jar "$jar" > "$cookie_hdr"; chmod 600 "$cookie_hdr"
  probe_ws "WS /api/remote.mux (with cookie)" "$PORT" "$HOST:$PORT" "" "$cookie_hdr"
  probe_ws "WS /api/remote.mux (no cookie)" "$PORT" "$HOST:$PORT" "" ""
  rm -f "$cfg"
  echo
}

probe_authority_fence() {
  # 外部 authority：--trusted-host 是否真正生效；区分 fence(403) 与 auth(401)
  local tag="fence"
  local jar="$WORK/cookies-$tag.txt" cfg="$WORK/url-$tag.cfg" cookie_hdr="$WORK/ws-cookie-$tag.txt"
  local ext="$EXTERNAL_AUTHORITY" bad="$UNTRUSTED_AUTHORITY"

  echo "## authority fence (Host/Origin)"
  # 用可信外部 authority 做令牌交换，得到该 authority 的 Cookie
  write_curl_cfg "$cfg" "http://$HOST:$PORT/?token=$1"
  echo "  GET /?token=<redacted> with Host: $ext"
  curl -sS -K "$cfg" -D "$WORK/$tag-token.h" -o "$WORK/$tag-token.b" -c "$jar" \
    -H "Host: $ext" || true
  dump_headers "token-exchange(trusted-host):" "$WORK/$tag-token.h" "$WORK/$tag-token.b"

  echo "  GET / with Host: $ext (admitted authority, with cookie)"
  curl -sS -D "$WORK/$tag-ok.h" -o "$WORK/$tag-ok.b" -b "$jar" -H "Host: $ext" "http://$HOST:$PORT/" || true
  dump_headers "trusted-host-root:" "$WORK/$tag-ok.h" "$WORK/$tag-ok.b"

  echo "  GET / with Host: $bad (unlisted authority, with cookie)"
  curl -sS -D "$WORK/$tag-bad.h" -o "$WORK/$tag-bad.b" -b "$jar" -H "Host: $bad" "http://$HOST:$PORT/" || true
  dump_headers "untrusted-host-root:" "$WORK/$tag-bad.h" "$WORK/$tag-bad.b"

  echo "  POST /api/__probe__ with Host: $bad (unlisted authority, with cookie)"
  curl -sS -X POST -D "$WORK/$tag-bad-api.h" -o "$WORK/$tag-bad-api.b" -b "$jar" -H "Host: $bad" \
    -H 'content-type: application/json' --data '{}' "http://$HOST:$PORT/api/__probe__" || true
  dump_headers "untrusted-host-api:" "$WORK/$tag-bad-api.h" "$WORK/$tag-bad-api.b"

  # WS：为可信 authority 取 cookie
  cookie_from_jar "$jar" > "$cookie_hdr"; chmod 600 "$cookie_hdr"
  probe_ws "WS Host=$ext Origin=http://$ext (match)" "$PORT" "$ext" "http://$ext" "$cookie_hdr"
  probe_ws "WS Host=$ext Origin=http://$bad (mismatch)" "$PORT" "$ext" "http://$bad" "$cookie_hdr"
  probe_ws "WS Host=$bad Origin=http://$bad (untrusted host)" "$PORT" "$bad" "http://$bad" "$cookie_hdr"
  rm -f "$cfg"
  echo
}

probe_prefix() {
  # $1=token $2=prefix root（含末尾 /）
  local token="$1" prefix="$2"
  local cfg="$WORK/url-prefix.cfg"

  local ppath="${prefix#http://*/}"      # t/alice/
  local noslash="${ppath%/}"             # t/alice

  echo "## path prefix"
  echo "  GET /$ppath (with trailing slash, direct to listener)"
  curl -sS -D "$WORK/pf-slash.h" -o "$WORK/pf-slash.b" "http://$HOST:$PORT/$ppath" || true
  dump_headers "prefixed-with-slash:" "$WORK/pf-slash.h" "$WORK/pf-slash.b"

  echo "  GET /$noslash (no trailing slash, direct to listener)"
  curl -sS -D "$WORK/pf-noslash.h" -o "$WORK/pf-noslash.b" "http://$HOST:$PORT/$noslash" || true
  dump_headers "prefixed-no-slash:" "$WORK/pf-noslash.h" "$WORK/pf-noslash.b"

  # 重新验证：--public-url 生效时，剥前缀后的根路径令牌交换仍是 303 + 相对 Location ./
  write_curl_cfg "$cfg" "http://$HOST:$PORT/?token=$token"
  echo "  GET /?token=<redacted> (origin-root exchange, under --public-url)"
  curl -sS -K "$cfg" -D "$WORK/pf-exchange.h" -o "$WORK/pf-exchange.b" || true
  dump_headers "origin-root-token-exchange:" "$WORK/pf-exchange.h" "$WORK/pf-exchange.b"

  write_curl_cfg "$cfg" "http://$HOST:$PORT/$ppath?token=$token"
  echo "  GET /$ppath?token=<redacted> (prefixed, no strip)"
  curl -sS -K "$cfg" -D "$WORK/pf-token.h" -o "$WORK/pf-token.b" || true
  dump_headers "prefixed-token:" "$WORK/pf-token.h" "$WORK/pf-token.b"
  rm -f "$cfg"
  echo
}

#################### 安装前置说明 ####################
echo "### NOTE: 以下均为 macOS loopback 实测；Linux/容器 eth0 bind、只读 rootfs 首启、容器 RSS 未测"
echo

#################### 第一轮：默认形态 + 外部 authority ####################
echo "### round A: default (no --public-url), --trusted-host $EXTERNAL_AUTHORITY"
start_server A --trusted-host "$EXTERNAL_AUTHORITY" || exit 1
A_URL="$(parse_server_url "$WORK/server-A.log")"
[ -n "$A_URL" ] || { echo "无法解析启动令牌 URL，终止"; exit 1; }
A_TOKEN="$(printf '%s' "$A_URL" | sed -E 's/.*[?&]token=([^&]+).*/\1/')"
[ -n "$A_TOKEN" ] || { echo "令牌为空，终止"; exit 1; }
echo "  startup_ready_secs=$READY_SECS"
echo "  printed_url=$(printf '%s' "$A_URL" | redact)"
A_RSS="$(ps -o rss= -p "$SERVER_PID" 2>/dev/null | tr -d ' ')"
echo "  rss_kib=$A_RSS"
probe_basic A "$A_TOKEN"
probe_authority_fence "$A_TOKEN"
stop_server

echo "### DSH_HOME layout after round A"
find "$DSH_HOME_DIR" -maxdepth 3 -mindepth 1 2>/dev/null | sed "s#$PROBE_ROOT#<probe>#" | sort | head -60
echo

#################### 第二轮：带路径前缀的 --public-url ####################
echo "### round B: --public-url http://$HOST:$PORT/t/alice/"
start_server B --public-url "http://$HOST:$PORT/t/alice/" --trusted-host "$EXTERNAL_AUTHORITY" || exit 1
B_URL="$(parse_server_url "$WORK/server-B.log")"
[ -n "$B_URL" ] || { echo "无法解析启动令牌 URL，终止"; exit 1; }
B_TOKEN="$(printf '%s' "$B_URL" | sed -E 's/.*[?&]token=([^&]+).*/\1/')"
[ -n "$B_TOKEN" ] || { echo "令牌为空，终止"; exit 1; }
echo "  startup_ready_secs=$READY_SECS"
echo "  printed_url=$(printf '%s' "$B_URL" | redact)"
B_RSS="$(ps -o rss= -p "$SERVER_PID" 2>/dev/null | tr -d ' ')"
echo "  rss_kib=$B_RSS"
probe_prefix "$B_TOKEN" "http://$HOST:$PORT/t/alice/"
stop_server
echo

echo "### residual processes (probe-scoped)"
pgrep -fl 'hundred-artisans-probe|dsh web' 2>/dev/null | grep -v 'personal' || echo "  none"
echo "### done"
