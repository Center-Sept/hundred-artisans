#!/usr/bin/env bash
# ship-images.sh — 在本机（macOS arm64）构建 plan-02 的四个镜像，打包后经 JumpServer 送到
# dev 机（默认 198.51.100.10，aarch64），在远端 docker load 并做首次启动验收。
#
# 为什么这样做：
# - dev 机无外网（npmjs / Docker Hub / daocloud 全不可达），镜像只能本机构建后传过去；
# - 两台机器同为 aarch64，原生构建即可，不需要 QEMU/amd64；
# - 本机 Docker Hub 被墙，基础镜像从 docker.m.daocloud.io 拉取后 retag 成官方名。
#
# 内存纪律（主人要求）：colima 限 2 CPU / 3 GiB，镜像串行构建，构建结束后默认 colima stop。
#
# 用法：
#   scripts/dev/ship-images.sh                 # 构建 + 传输 + 远端 load/验收，结束后停 colima
#   KEEP_COLIMA=1 scripts/dev/ship-images.sh    # 保留 colima（本地还要跑 docker 时）
#
# 可覆盖的环境变量：
#   HOST=198.51.100.10   SUBDIR=hundred-artisans   APT_MIRROR=https://mirrors.aliyun.com
#   NPM_REGISTRY=https://registry.npmjs.org
#   IMAGES="gateway docker-proxy"               （只构建/传输这些镜像；默认四个全量）
#   DEPLOY_TOOLS_DIR=<enterprise>/scripts/deploy   （jump-run / jump-sftp-put 所在工作区目录）
#   JUMP_PUT_BIN / JUMP_RUN_BIN                 （直接指定两个跳板机工具）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

HOST="${HOST:-198.51.100.10}"
SUBDIR="${SUBDIR:-hundred-artisans}"
APT_MIRROR="${APT_MIRROR:-https://mirrors.aliyun.com}"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmjs.org}"
KEEP_COLIMA="${KEEP_COLIMA:-0}"

GATEWAY_IMAGE="hundred-artisans-gateway:local"
ADMIN_IMAGE="hundred-artisans-admin-ui:local"
PROXY_IMAGE="hundred-artisans-docker-proxy:0.1.0"
RUNTIME_IMAGE="hundred-artisans-runtime:0.2.2-rc.5"
TAR_NAME="hundred-artisans--plan02-images.tar.gz"
# 默认全量；改了哪个组件就只传哪个（runtime 依赖工作区资产，构建最重）。
IMAGES="${IMAGES:-gateway admin-ui docker-proxy runtime}"
wants_image() { case " $IMAGES " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }

# ---- 跳板机工具定位 --------------------------------------------------------------
DEPLOY_TOOLS_DIR="${DEPLOY_TOOLS_DIR:-$ROOT/../scripts/deploy}"
if [ -f "$DEPLOY_TOOLS_DIR/lib/common.sh" ]; then
  # shellcheck source=/dev/null
  source "$DEPLOY_TOOLS_DIR/lib/common.sh"
  JUMP_PUT_BIN="${JUMP_PUT_BIN:-$JUMP_PUT}"
  JUMP_RUN_BIN="${JUMP_RUN_BIN:-$DEPLOY_TOOLS_DIR/tools/jump-run}"
else
  JUMP_PUT_BIN="${JUMP_PUT_BIN:-$HOME/.ssh/jump-sftp-put}"
  JUMP_RUN_BIN="${JUMP_RUN_BIN:?未找到 $DEPLOY_TOOLS_DIR/lib/common.sh；请设置 JUMP_RUN_BIN}"
fi
[ -x "$JUMP_PUT_BIN" ] || { echo "缺少可执行的 jump-sftp-put: $JUMP_PUT_BIN" >&2; exit 1; }
[ -x "$JUMP_RUN_BIN" ] || { echo "缺少可执行的 jump-run: $JUMP_RUN_BIN" >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

cleanup_colima() {
  if [ "$KEEP_COLIMA" != "1" ]; then
    echo "== colima stop =="
    colima stop >/dev/null 2>&1 || true
  fi
}
trap 'cleanup_colima; rm -rf "$WORK"' EXIT

# ---- 1. colima -------------------------------------------------------------------
if colima status >/dev/null 2>&1; then
  echo "== colima 已在运行 =="
else
  echo "== colima start --cpu 2 --memory 3 =="
  colima start --cpu 2 --memory 3
fi
docker version --format 'docker server {{.Server.Version}} ({{.Server.Arch}})' 2>/dev/null || true

# ---- 2. 基础镜像（Hub 被墙，走 daocloud 镜像后 retag） ----------------------------
if wants_image runtime || wants_image admin-ui || wants_image gateway; then
  echo "== 拉取基础镜像并 retag =="
  docker pull docker.m.daocloud.io/library/node:24-bookworm-slim
  docker tag docker.m.daocloud.io/library/node:24-bookworm-slim node:24-bookworm-slim
fi
if wants_image admin-ui; then
  # admin-ui 的运行阶段是 nginx:alpine，同样需要本地 tag。
  docker pull docker.m.daocloud.io/library/nginx:alpine
  docker tag docker.m.daocloud.io/library/nginx:alpine nginx:alpine
fi

# ---- 3. 串行构建四个镜像 ----------------------------------------------------------
# compose 在解析阶段就会对 DOCKER_PROXY_TOKEN / DOCKER_SOCK_GID / TENANT_PUBLIC_BASE_URL
# 做必填校验；构建阶段用占位值即可（这些值不会进入镜像）。
export DOCKER_PROXY_TOKEN=build-only-not-a-secret
export DOCKER_SOCK_GID=0
export TENANT_PUBLIC_BASE_URL="${TENANT_PUBLIC_BASE_URL:-http://198.51.100.20:18084}"
export APT_MIRROR

echo "== 构建 gateway / admin-ui / docker-proxy（串行，仅选中的） =="
BUILD_SERVICES=""
for svc in gateway admin-ui docker-proxy; do
  wants_image "$svc" && BUILD_SERVICES="$BUILD_SERVICES $svc"
done
[ -z "$BUILD_SERVICES" ] || COMPOSE_PARALLEL_LIMIT=1 docker compose build $BUILD_SERVICES

if wants_image runtime; then
  # runtime 需要工作区的 skill/工具链；stage 脚本自身会在失败时打印缺失的源路径。
  # 失败时 set -e 直接退出，绝不清理工作区源码。
  echo "== 暂存 runtime assets（skills/toolkit allowlist） =="
  bash "$ROOT/scripts/dev/stage-runtime-assets.sh"

  echo "== 构建 runtime（--build-arg NODE_IMAGE=node:24-bookworm-slim） =="
  docker build -t "$RUNTIME_IMAGE" \
    --build-arg NODE_IMAGE=node:24-bookworm-slim \
    --build-arg APT_MIRROR="$APT_MIRROR" \
    --build-arg NPM_REGISTRY="$NPM_REGISTRY" \
    apps/runtime
fi

echo "== 镜像清单 =="
docker images --format '{{.Repository}}:{{.Tag}}  {{.ID}}  {{.Size}}  {{.CreatedSince}}' \
  | grep -E '^hundred-artisans-' || true
SELECTED_IMAGES=""
for pair in "gateway:$GATEWAY_IMAGE" "admin-ui:$ADMIN_IMAGE" "docker-proxy:$PROXY_IMAGE" "runtime:$RUNTIME_IMAGE"; do
  key="${pair%%:*}"; img="${pair#*:}"
  wants_image "$key" || continue
  SELECTED_IMAGES="$SELECTED_IMAGES $img"
  docker image inspect "$img" --format '  {{.RepoTags}} arch={{.Architecture}} digest={{index .RepoDigests 0}}' || true
done

# ---- 4. 打包（docker save | gzip -1） ---------------------------------------------
echo "== docker save | gzip -1 -> $WORK/$TAR_NAME =="
# shellcheck disable=SC2086
docker save $SELECTED_IMAGES | gzip -1 > "$WORK/$TAR_NAME"
ls -lh "$WORK/$TAR_NAME"

# 校验和：远端 load 前必须一致，避免传输截断/损坏被静默接受。
SHA="$(shasum -a 256 "$WORK/$TAR_NAME" | awk '{print $1}')"
printf '%s  %s\n' "$SHA" "$TAR_NAME" > "$WORK/$TAR_NAME.sha256"
echo "sha256: $SHA"

# ---- 5. 上传（JumpServer SFTP，落到目标机 /tmp/$SUBDIR/） -------------------------
echo "== 上传镜像包 =="
"$JUMP_PUT_BIN" "$HOST" "$SUBDIR" "$WORK/$TAR_NAME"

# ---- 6. 远端 docker load + 首次启动验收 -------------------------------------------
cat > "$WORK/remote_load_accept.sh" <<REMOTE
#!/bin/bash
set -euo pipefail
TAR="/tmp/$SUBDIR/$TAR_NAME"
REMOTE_IMG="$RUNTIME_IMAGE"
EXPECTED_SHA="$SHA"
# 无论成败都清掉远端 tar（约 393MB）；成功 load 后再主动删一次。
cleanup_tar() { rm -f "\$TAR" "\$TAR.sha256"; }
trap cleanup_tar EXIT

echo "== 校验并 docker load =="
test -f "\$TAR" || { echo "缺少 \$TAR" >&2; exit 1; }
ACTUAL_SHA="\$(sha256sum "\$TAR" | awk '{print \$1}')"
echo "sha256 local=\$EXPECTED_SHA remote=\$ACTUAL_SHA"
[ "\$ACTUAL_SHA" = "\$EXPECTED_SHA" ] || { echo "FAIL: 镜像包 sha256 不一致（传输损坏）" >&2; exit 1; }
gzip -dc "\$TAR" | docker load
rm -f "\$TAR" "\$TAR.sha256"
echo "已删除远端镜像包 \$TAR"
echo "== 远端镜像 =="
docker images --format '{{.Repository}}:{{.Tag}}  {{.ID}}  {{.Size}}  {{.CreatedSince}}' | grep -E '^hundred-artisans-' || true

echo "== 验收 1/3: dsh --version =="
docker run --rm "\$REMOTE_IMG" dsh --version

# 说明：pty 从端关闭时 node-pty 会先发一个 'read EIO' error，这是正常现象（exit 码与输出都对），
# 因此这里忽略 error 事件，只断言退出码 0 且真的读到了子进程输出。
echo "== 验收 2/3: node-pty 真正 spawn 一次 =="
docker run --rm "\$REMOTE_IMG" node -e "const p=require('/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/node-pty');const t=p.spawn('/bin/sh',['-c','echo pty-ok'],{});let out='';t.onData(d=>{out+=d});t.on('exit',c=>{const ok=c===0&&out.indexOf('pty-ok')!==-1;console.log('node-pty exit='+c+' out='+JSON.stringify(out.trim()));process.exit(ok?0:1)});t.on('error',()=>{});setTimeout(()=>{console.error('node-pty timeout');process.exit(3)},10000)"

echo "== 验收 3/3: 入口绑定容器 eth0（非 0.0.0.0/127） =="
NAME="td-plan02-accept"
docker rm -f "\$NAME" >/dev/null 2>&1 || true
docker volume rm "\$NAME-home" >/dev/null 2>&1 || true
docker run -d --name "\$NAME" --read-only --tmpfs /tmp -v "\$NAME-home:/home/artisan" "\$REMOTE_IMG" >/dev/null
sleep 10
LOGS="\$(docker logs "\$NAME" 2>&1 || true)"
# 日志里的启动令牌只用于本次验收，打印前脱敏（绝不把 token 写进终端/CI 日志）。
printf '%s\n' "\$LOGS" | sed -E 's/([?&]token=)[^[:space:]&]+/\1<redacted>/g' | tail -15
if ! printf '%s\n' "\$LOGS" | grep -qE 'dsh web: http://[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+:3080'; then
  echo "FAIL: 未见 dsh web 启动 URL" >&2
  docker rm -f "\$NAME" >/dev/null 2>&1 || true
  docker volume rm "\$NAME-home" >/dev/null 2>&1 || true
  exit 1
fi
if printf '%s\n' "\$LOGS" | grep -qE 'dsh web: http://(0\.0\.0\.0|127\.)'; then
  echo "FAIL: dsh 绑定到了 0.0.0.0/127" >&2
  docker rm -f "\$NAME" >/dev/null 2>&1 || true
  docker volume rm "\$NAME-home" >/dev/null 2>&1 || true
  exit 1
fi
docker rm -f "\$NAME" >/dev/null 2>&1 || true
docker volume rm "\$NAME-home" >/dev/null 2>&1 || true
echo "ACCEPT_OK"
REMOTE

echo "== 远端 load + 验收（sudo） =="
REMOTE_OUT="$("$JUMP_RUN_BIN" "$HOST" --sudo "$WORK/remote_load_accept.sh")"
printf '%s\n' "$REMOTE_OUT"
# jump-run 自身总是退出 0，真正的远端退出码在末尾的 [__RUN_END__ rc=N] 标记里。
printf '%s\n' "$REMOTE_OUT" | grep -q '^\[__RUN_END__ rc=0\]$' \
  || { echo "FAIL: 远端 load/验收未通过（见上）" >&2; exit 1; }

echo
echo "镜像已送达 $HOST 并完成首次启动验收。"
