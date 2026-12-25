#!/usr/bin/env bash
# 组合部署的静态校验：不需要 Docker daemon，也不启动任何容器。
#
# 优先用 `docker compose config --format json` 读取 compose 的最终形态（含默认值、
# 变量插值和规范化路径）；装了 compose 但没有 daemon 也能跑。没有 docker CLI 时退化
# 成对 docker-compose.yml 的文本断言。
#
# 断言（任一失败退出非 0）：
#   1. docker-proxy 不发布任何宿主端口，且只接入 control（internal）网络；
#   2. docker-proxy 挂载 /var/run/docker.sock（只读）；
#   3. docker-proxy 的 group_add 使用宿主机 socket 的 gid（DOCKER_SOCK_GID）；
#   4. gateway 不挂载 Docker socket；gateway 同时接入 control 与 front；admin-ui 只接 front；
#   5. gateway 的 container_name 与 docker-proxy 的 DOCKER_PROXY_GATEWAY_CONTAINER 一致；
#   6. gateway 依赖 docker-proxy（结构化检查 depends_on，不匹配同名 service key）；
#   7. gateway 只发布控制面端口：target=8080、host_ip=127.0.0.1、
#      published=${HA_GATEWAY_PORT:-8080}；admin-ui target=80、
#      published=${HA_ADMIN_UI_PORT:-8081}；不发布租户端口。
#   8. DOCKER_PROXY_URL 固定为 http://docker-proxy:23750；
#   9. docker-proxy healthcheck 里的令牌头名与 apps/docker-proxy/src/server.ts 的 TOKEN_HEADER 一致；
#  10. 租户容器由驱动创建，请求体不含 PortBindings/ExposedPorts/PublishAllPorts。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

COMPOSE_FILE="docker-compose.yml"
DRIVER_SRC="apps/gateway/src/runtime/docker-runtime.ts"
PROXY_SRC="apps/docker-proxy/src/server.ts"

# compose 变量插值所需的最小值；仅用于静态解析，不会连接 daemon。
# TENANT_PUBLIC_BASE_URL 必须是生产可接受的非回环地址（网关在 production 下会拒绝 loopback）。
export DOCKER_PROXY_TOKEN="${DOCKER_PROXY_TOKEN:-compose-check-token}"
export DOCKER_SOCK_GID="${DOCKER_SOCK_GID:-999}"
export TENANT_PUBLIC_BASE_URL="${TENANT_PUBLIC_BASE_URL:-https://dsh.example}"
export HA_GATEWAY_PORT="${HA_GATEWAY_PORT:-8080}"
export HA_ADMIN_UI_PORT="${HA_ADMIN_UI_PORT:-8081}"

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

pass() {
  printf 'ok: %s\n' "$*"
}

[ -f "$COMPOSE_FILE" ] || fail "找不到 $COMPOSE_FILE"
[ -f "$DRIVER_SRC" ] || fail "找不到 $DRIVER_SRC"
[ -f "$PROXY_SRC" ] || fail "找不到 $PROXY_SRC"

# 代理源码里的令牌头名（单一来源）。
TOKEN_HEADER="$(sed -nE "s/^const TOKEN_HEADER = '([^']+)'.*/\1/p" "$PROXY_SRC" | head -n 1)"
[ -n "$TOKEN_HEADER" ] || fail "无法从 $PROXY_SRC 解析 TOKEN_HEADER"

if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  TMP_JSON="$(mktemp)"
  trap 'rm -f "$TMP_JSON"' EXIT
  docker compose -f "$COMPOSE_FILE" config --format json >"$TMP_JSON" \
    || fail "docker compose config 失败（compose 语法或必填变量缺失）"

  node -e '
const fs = require("fs")
const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
const tokenHeader = process.argv[2]
const proxy = cfg.services["docker-proxy"]
const gateway = cfg.services.gateway
const admin = cfg.services["admin-ui"]
const problems = []
const check = (cond, msg) => { if (!cond) problems.push(msg) }
const nets = (svc) => Object.keys(svc.networks || {})
const hasNet = (svc, name) => Object.prototype.hasOwnProperty.call(svc.networks || {}, name)

check(proxy, "缺少 docker-proxy 服务")
if (proxy) {
  // 1. 不发布宿主端口，只接 control。
  check(!proxy.ports || proxy.ports.length === 0, "docker-proxy 不应发布任何宿主端口")
  check(proxy.network_mode !== "host", "docker-proxy 不应使用 host 网络")
  check(nets(proxy).length === 1 && hasNet(proxy, "control"),
    "docker-proxy 必须只接入 control 网络，实际: " + nets(proxy).join(","))
  check(cfg.networks && cfg.networks.control && cfg.networks.control.internal === true,
    "control 网络必须 internal: true")

  // 2. socket 只读挂载。
  const sock = (proxy.volumes || []).find((v) => v.source === "/var/run/docker.sock")
  check(sock && sock.target === "/var/run/docker.sock", "docker-proxy 必须挂载 /var/run/docker.sock")
  check(sock && sock.read_only === true, "docker-proxy 的 socket 挂载应为只读（:ro）")

  // 3. group_add 取 DOCKER_SOCK_GID。
  check(Array.isArray(proxy.group_add) && proxy.group_add.includes(process.env.DOCKER_SOCK_GID),
    "docker-proxy 的 group_add 未使用 DOCKER_SOCK_GID")

  // 5. 名称一致性。
  check(proxy.environment && proxy.environment.DOCKER_PROXY_GATEWAY_CONTAINER === gateway.container_name,
    "docker-proxy 的 DOCKER_PROXY_GATEWAY_CONTAINER 与 gateway 的 container_name 不一致")

  // 8. 代理地址固定。
  check(gateway.environment && gateway.environment.DOCKER_PROXY_URL === "http://docker-proxy:23750",
    "DOCKER_PROXY_URL 必须为 http://docker-proxy:23750")

  // 9. healthcheck 令牌头名跟随 TOKEN_HEADER。
  const hc = (proxy.healthcheck && proxy.healthcheck.test) || []
  const hcText = hc.join(" ")
  check(hcText.includes(tokenHeader) && hcText.includes("process.env.DOCKER_PROXY_TOKEN"),
    "docker-proxy healthcheck 的令牌头名必须等于 server.ts 的 TOKEN_HEADER (" + tokenHeader + ")")
}

check(gateway, "缺少 gateway 服务")
if (gateway) {
  // 4. 无 socket；control + front。
  const gatewaySock = (gateway.volumes || []).some(
    (v) => v.source === "/var/run/docker.sock" || v.target === "/var/run/docker.sock")
  check(!gatewaySock, "gateway 不应挂载 Docker socket（必须经 docker-proxy）")
  check(hasNet(gateway, "control") && hasNet(gateway, "front"),
    "gateway 必须同时接入 control 与 front 网络，实际: " + nets(gateway).join(","))

  // 6. 依赖 docker-proxy。
  const deps = gateway.depends_on || {}
  check(Object.prototype.hasOwnProperty.call(deps, "docker-proxy"), "gateway 必须 depends_on docker-proxy")

  // 7. 控制面端口：target/host_ip/published 分开断言，允许覆盖宿主端口。
  const gatewayPort = process.env.HA_GATEWAY_PORT || "8080"
  const tenantPort = Number((gateway.environment && gateway.environment.TENANT_PORT) || "3080")
  const gports = gateway.ports || []
  check(gports.length === 1, "gateway 应只发布一个控制面端口，实际: " + gports.length)
  for (const p of gports) {
    check(String(p.target) === "8080", "gateway 发布端口的容器侧必须是 8080，实际: " + p.target)
    check(p.host_ip === "127.0.0.1", "gateway 的控制面端口必须绑定 127.0.0.1，实际: " + p.host_ip)
    check(String(p.published) === gatewayPort, "gateway 发布端口应为 HA_GATEWAY_PORT=" + gatewayPort + "，实际: " + p.published)
    check(Number(p.target) !== tenantPort, "gateway 不应发布租户端口 " + tenantPort)
  }
}

check(admin, "缺少 admin-ui 服务")
if (admin) {
  // 4. admin-ui 只在 front。
  check(nets(admin).length === 1 && hasNet(admin, "front"),
    "admin-ui 必须只接入 front 网络，实际: " + nets(admin).join(","))
  // 7. 管理页宿主端口可覆盖。
  const adminPort = process.env.HA_ADMIN_UI_PORT || "8081"
  const aports = admin.ports || []
  check(aports.length === 1, "admin-ui 应只发布一个端口，实际: " + aports.length)
  for (const p of aports) {
    check(String(p.target) === "80", "admin-ui 发布端口的容器侧必须是 80，实际: " + p.target)
    check(String(p.published) === adminPort, "admin-ui 发布端口应为 HA_ADMIN_UI_PORT=" + adminPort + "，实际: " + p.published)
  }
}

if (problems.length > 0) {
  for (const msg of problems) console.error("FAIL: " + msg)
  process.exit(1)
}
' "$TMP_JSON" "$TOKEN_HEADER" || exit 1

  pass "docker-proxy 无宿主端口、仅接 control(internal)、socket 只读挂载、group_add=DOCKER_SOCK_GID"
  pass "gateway 无 socket 挂载、接 control+front、container_name 与代理允许名单一致、depends_on docker-proxy"
  pass "gateway/admin-ui 发布端口 target 与 published 正确（允许端口覆盖），未发布租户端口"
  pass "DOCKER_PROXY_URL 固定、healthcheck 令牌头名与 TOKEN_HEADER 一致"
else
  # 无 docker CLI：纯文本断言，只覆盖 compose 文件里能静态确认的约定。
  BLOCK_PROXY="$(mktemp)"; BLOCK_GATEWAY="$(mktemp)"; BLOCK_ADMIN="$(mktemp)"
  trap 'rm -f "$BLOCK_PROXY" "$BLOCK_GATEWAY" "$BLOCK_ADMIN"' EXIT
  awk '/^  docker-proxy:/{f=1} /^  gateway:/{f=0} f' "$COMPOSE_FILE" >"$BLOCK_PROXY"
  awk '/^  gateway:/{f=1} /^  admin-ui:/{f=0} f' "$COMPOSE_FILE" >"$BLOCK_GATEWAY"
  awk '/^  admin-ui:/{f=1} /^networks:/{f=0} f' "$COMPOSE_FILE" >"$BLOCK_ADMIN"

  grep -q '/var/run/docker.sock:/var/run/docker.sock:ro' "$COMPOSE_FILE" \
    || fail "docker-proxy 必须只读挂载 /var/run/docker.sock"
  pass "socket 只读挂载存在"

  grep -q 'DOCKER_SOCK_GID' "$BLOCK_PROXY" \
    || fail "docker-proxy 的 group_add 必须使用 DOCKER_SOCK_GID"
  pass "group_add 使用 DOCKER_SOCK_GID"

  if grep -q '^    ports:' "$BLOCK_PROXY"; then
    fail "docker-proxy 不应声明 ports"
  fi
  pass "docker-proxy 无 ports"

  # 网络成员：proxy 只 control；gateway control+front；admin-ui 只 front。
  grep -A2 '^    networks:' "$BLOCK_PROXY" | grep -q '^      - control$' \
    || fail "docker-proxy 必须接入 control 网络"
  grep -q '^      - front$' "$BLOCK_PROXY" && fail "docker-proxy 不应接入 front 网络"
  grep -A2 '^    networks:' "$BLOCK_GATEWAY" | grep -q '^      - control$' \
    || fail "gateway 必须接入 control 网络"
  grep -A2 '^    networks:' "$BLOCK_GATEWAY" | grep -q '^      - front$' \
    || fail "gateway 必须接入 front 网络"
  grep -A2 '^    networks:' "$BLOCK_ADMIN" | grep -q '^      - front$' \
    || fail "admin-ui 必须接入 front 网络"
  grep -q '^  control:' "$COMPOSE_FILE" || fail "缺少 control 网络"
  grep -A1 '^  control:' "$COMPOSE_FILE" | grep -q 'internal: true' \
    || fail "control 网络必须 internal: true"
  pass "control(internal)/front 网络成员正确"

  grep -q 'container_name: hundred-artisans-gateway' "$COMPOSE_FILE" \
    || fail "gateway 缺少 container_name: hundred-artisans-gateway"
  grep -q 'DOCKER_PROXY_GATEWAY_CONTAINER: hundred-artisans-gateway' "$BLOCK_PROXY" \
    || fail "docker-proxy 的 DOCKER_PROXY_GATEWAY_CONTAINER 必须为 hundred-artisans-gateway"
  pass "gateway container_name 与代理允许名单一致"

  # 结构化 depends_on：只在 gateway 段的 depends_on 子块里找 docker-proxy。
  awk '/^    depends_on:/{d=1;next} d&&/^    [A-Za-z]/{d=0} d' "$BLOCK_GATEWAY" \
    | grep -q '^      docker-proxy:' || fail "gateway 必须 depends_on docker-proxy"
  pass "gateway depends_on docker-proxy（结构化）"

  if grep -q '/var/run/docker.sock' "$BLOCK_GATEWAY"; then
    fail "gateway 不应挂载 Docker socket"
  fi
  pass "gateway 无 socket 挂载"

  # 端口：容器侧 target 与宿主侧 published 分开看。
  grep -q '127.0.0.1:${HA_GATEWAY_PORT:-8080}:8080' "$COMPOSE_FILE" \
    || fail "gateway 必须发布 127.0.0.1:${HA_GATEWAY_PORT:-8080}:8080"
  grep -q '${HA_ADMIN_UI_PORT:-8081}:80' "$COMPOSE_FILE" \
    || fail "admin-ui 必须发布 ${HA_ADMIN_UI_PORT:-8081}:80"
  pass "gateway/admin-ui 发布端口使用 HA_*_PORT 覆盖变量"

  grep -q 'DOCKER_PROXY_URL: http://docker-proxy:23750' "$BLOCK_GATEWAY" \
    || fail "DOCKER_PROXY_URL 必须为 http://docker-proxy:23750"
  pass "DOCKER_PROXY_URL 固定"

  grep -q "'${TOKEN_HEADER}':process.env.DOCKER_PROXY_TOKEN" "$COMPOSE_FILE" \
    || fail "healthcheck 令牌头名必须等于 server.ts 的 TOKEN_HEADER (${TOKEN_HEADER})"
  pass "healthcheck 令牌头名与 TOKEN_HEADER 一致"
fi

# 10（补充）：租户容器由驱动创建，请求体不能有端口绑定。
if grep -Eq 'PortBindings|ExposedPorts|PublishAllPorts' "$DRIVER_SRC"; then
  fail "租户容器创建请求体不得包含 PortBindings/ExposedPorts/PublishAllPorts"
fi
grep -q 'NetworkMode: networkName' "$DRIVER_SRC" \
  || fail "租户容器应通过 NetworkMode 接入租户网络"
pass "租户容器创建请求体无端口绑定，仅通过 NetworkMode 接入网络"

printf '\ncompose 静态校验全部通过\n'
