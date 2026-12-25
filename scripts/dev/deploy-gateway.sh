#!/usr/bin/env bash
# deploy-gateway.sh — 在 dev 机（默认 198.51.100.10）以独立 compose 项目启动 plan-02 控制面，
# 并（可选）在 36.241 安装 nginx :18084 入口、在 34.192 收敛 iptables。**不触碰 plan-01**。
#
# 与 plan-01 的边界：plan-01 是容器 hundred-artisans-gateway（18090）+ 裸进程 ui/server.mjs（18091）+
# /home/deploy/hundred-artisans。本脚本只新建 /home/deploy/hundred-artisans-plan02、18100/18101 端口和
# 36.241 的 hundred-artisans-plan02.conf；不停止、不替换、不编辑任何 plan-01 文件/容器。
#
# 用法：
#   scripts/dev/deploy-gateway.sh                 # 部署 34.192 + 引导管理员 + iptables + nginx
#   SKIP_DEPLOY=1 scripts/dev/deploy-gateway.sh   # 只补 nginx/防火墙
#   WITH_NGINX=0 / WITH_FIREWALL=0 ...            # 跳过相应步骤
#
# 可覆盖的环境变量：
#   HOST=198.51.100.10  NGINX_HOST=198.51.100.20
#   HA_GATEWAY_PORT=18100  HA_ADMIN_UI_PORT=18101
#   TENANT_PUBLIC_BASE_URL=http://198.51.100.20:18084
#   TENANT_TRUSTED_HOSTS=198.51.100.20:18084,198.51.100.10:18100
#   IDLE_STOP_MINUTES=30
#   RESET_ENV=1                                   # 覆盖远端既有 .env（默认合并：保留已有键，只补缺失键）
#   HA_GATEWAY_IMAGE=<tag>                  # 临时指定网关镜像（升级回滚演练用；空=hundred-artisans-gateway:local）
#   DEPLOY_TOOLS_DIR=<enterprise>/scripts/deploy
#
# 凭据（不打印、不提交）：
#   ~/.hundred-artisans-plan02-docker-proxy.token   （600，首次运行生成后固定）
#   ~/.hundred-artisans-plan02-admin.pw             （600，首次运行生成；首登改密后由 E2E 脚本回写）
#   ~/.hundred-artisans-plan02-secrets.key          （600，首次运行生成；个人凭据主密钥，一旦轮换
#                                            已保存的凭据全部无法解密，不要随意删除/重生成）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

HOST="${HOST:-198.51.100.10}"
SUBDIR="${SUBDIR:-hundred-artisans}"
NGINX_HOST="${NGINX_HOST:-198.51.100.20}"
WITH_NGINX="${WITH_NGINX:-1}"
WITH_FIREWALL="${WITH_FIREWALL:-1}"
SKIP_DEPLOY="${SKIP_DEPLOY:-0}"

GATEWAY_PORT="${HA_GATEWAY_PORT:-18100}"
ADMIN_PORT="${HA_ADMIN_UI_PORT:-18101}"
TENANT_PUBLIC_BASE_URL="${TENANT_PUBLIC_BASE_URL:-http://198.51.100.20:18084}"
TENANT_TRUSTED_HOSTS="${TENANT_TRUSTED_HOSTS:-198.51.100.20:18084,198.51.100.10:18100}"
IDLE_STOP_MINUTES="${IDLE_STOP_MINUTES:-30}"
# 共享项目知识库：默认关闭（留空）。启用时两个变量指向同一宿主目录，
# 代理侧收完整绑定串，网关侧只收目录；不一致会让租户创建被 403 拒绝。
KNOWLEDGE_DIR="${KNOWLEDGE_DIR:-}"
DOCKER_PROXY_KNOWLEDGE_MOUNT="${DOCKER_PROXY_KNOWLEDGE_MOUNT:-}"
if [ -n "$KNOWLEDGE_DIR" ] && [ -z "$DOCKER_PROXY_KNOWLEDGE_MOUNT" ]; then
  DOCKER_PROXY_KNOWLEDGE_MOUNT="$KNOWLEDGE_DIR:/home/artisan/knowledge:ro"
fi
# 默认不覆盖远端既有 .env：部署只补缺失键，保留运维手工加的值（例如 COOKIE_SECURE=true、
# 调整过的端口/空闲窗口）。需要整体重置时显式 RESET_ENV=1。
RESET_ENV="${RESET_ENV:-0}"
# 升级演练/多版本并存时可用其它网关标签；空值表示 compose 默认的 hundred-artisans-gateway:local。
GATEWAY_IMAGE_OVERRIDE="${HA_GATEWAY_IMAGE:-}"
RUNTIME_IMAGE="hundred-artisans-runtime:0.2.2-rc.5"

REMOTE_DIR="/home/deploy/hundred-artisans-plan02"
NGINX_CONF_DIR="/home/deploy/newconf"
NGINX_BIN="/home/deploy/nginx/sbin/nginx"
NGINX_MAIN="$NGINX_CONF_DIR/nginx.conf"

TOKEN_FILE="$HOME/.hundred-artisans-plan02-docker-proxy.token"
ADMIN_PW_FILE="$HOME/.hundred-artisans-plan02-admin.pw"
SECRETS_KEY_FILE="$HOME/.hundred-artisans-plan02-secrets.key"

# ---- 跳板机工具 ----------------------------------------------------------------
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

WORK="$(mktemp -d)"; chmod 700 "$WORK"

# 秘密文件不直接落到 664 的 /tmp/<subdir>：先建 0700 暂存目录再 sftp 进去。
# 远端脚本读前再 chmod 600，结束后（含失败路径）shred 文件并删除目录。
STAGE="p02deploy-$(openssl rand -hex 4)"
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

# 远端部署脚本未跑起来（或中途被断开）时，本地退出兜底清理暂存目录。
# 正常成功路径由远端脚本自己的 trap 清理，且 STAGE_PENDING=0。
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
  remote_ok "$HOST" sudo "$WORK/cleanup_stage.sh" >/dev/null 2>&1 || true
}

trap 'cleanup_remote_stage; rm -rf "$WORK"' EXIT

# ---- 凭据（仅首次生成，之后固定） ----------------------------------------------
umask 077
if [ ! -f "$TOKEN_FILE" ]; then
  openssl rand -hex 32 > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
  echo "已生成 ${TOKEN_FILE}（600）"
fi
if [ ! -f "$ADMIN_PW_FILE" ]; then
  # 密码策略：>=10 位且同时含字母和数字。此处 2+24+1=27 位。
  printf 'Td%s9\n' "$(openssl rand -hex 12)" > "$ADMIN_PW_FILE"
  chmod 600 "$ADMIN_PW_FILE"
  echo "已生成 ${ADMIN_PW_FILE}（600）"
fi
if [ ! -s "$SECRETS_KEY_FILE" ]; then
  # 个人凭据主密钥：base64 编码的 32 字节，单行、600、只在本地与远端 .env 出现。
  # 永远不打印；轮换等于让所有已保存的凭据作废，因此只在文件缺失或为空时生成。
  openssl rand -base64 32 | tr -d '\n' > "$SECRETS_KEY_FILE"
  chmod 600 "$SECRETS_KEY_FILE"
  echo "已生成 ${SECRETS_KEY_FILE}（600）"
fi
TOKEN="$(cat "$TOKEN_FILE")"
SECRETS_KEY="$(cat "$SECRETS_KEY_FILE")"

# ---- 组装远端 .env -------------------------------------------------------------
ENV_FILE="$WORK/plan02.env"
{
  printf 'DOCKER_PROXY_TOKEN=%s\n' "$TOKEN"
  printf 'DOCKER_SOCK_GID=0\n'
  printf 'HA_GATEWAY_PORT=%s\n' "$GATEWAY_PORT"
  printf 'HA_ADMIN_UI_PORT=%s\n' "$ADMIN_PORT"
  printf 'RUNTIME_IMAGE=%s\n' "$RUNTIME_IMAGE"
  printf 'TENANT_PUBLIC_BASE_URL=%s\n' "$TENANT_PUBLIC_BASE_URL"
  printf 'TENANT_TRUSTED_HOSTS=%s\n' "$TENANT_TRUSTED_HOSTS"
  printf 'IDLE_STOP_MINUTES=%s\n' "$IDLE_STOP_MINUTES"
  # 知识库默认不写入：留空时完全交给远端既有 .env 决定（不覆盖、不新增）。
  [ -z "$KNOWLEDGE_DIR" ] || printf 'HA_KNOWLEDGE_DIR=%s\n' "$KNOWLEDGE_DIR"
  [ -z "$DOCKER_PROXY_KNOWLEDGE_MOUNT" ] || printf 'DOCKER_PROXY_KNOWLEDGE_MOUNT=%s\n' "$DOCKER_PROXY_KNOWLEDGE_MOUNT"
  printf 'HA_SECRETS_KEY=%s\n' "$SECRETS_KEY"
  # 默认不强制两步验证；远端已有的值由合并逻辑保留。
  printf 'HA_MFA_REQUIRED=off\n'
  # SSO 允许 http IdP：默认不写入；dev 联调/E2E 需要时以 HA_SSO_ALLOW_HTTP=1
  # 调用本脚本（合并逻辑只补缺失键，首次加上后保持远端值）。
  [ -z "${HA_SSO_ALLOW_HTTP:-}" ] || printf 'HA_SSO_ALLOW_HTTP=%s\n' "$HA_SSO_ALLOW_HTTP"
  # LDAP 允许明文 ldap://：默认不写入；dev 联调/E2E 需要时以 HA_LDAP_ALLOW_PLAINTEXT=1
  # 调用本脚本（合并逻辑同上；生产必须保持关闭/空）。
  [ -z "${HA_LDAP_ALLOW_PLAINTEXT:-}" ] || printf 'HA_LDAP_ALLOW_PLAINTEXT=%s\n' "$HA_LDAP_ALLOW_PLAINTEXT"
} > "$ENV_FILE"
chmod 600 "$ENV_FILE"

# 上传清单：compose 两件 + .env + 管理员密码临时文件（远端用后 shred）。
UPLOADS=("$ROOT/docker-compose.yml" "$ROOT/scripts/dev/docker-compose.dev.yml" "$ENV_FILE")
if [ "$SKIP_DEPLOY" = "1" ]; then
  UPLOADS=()
fi
ADMIN_PW_TMP=""
if [ "$SKIP_DEPLOY" != "1" ] && [ -f "$ADMIN_PW_FILE" ]; then
  ADMIN_PW_TMP="$(mktemp "$WORK/plan02-admin.XXXXXX")"
  cp "$ADMIN_PW_FILE" "$ADMIN_PW_TMP"; chmod 600 "$ADMIN_PW_TMP"
  UPLOADS+=("$ADMIN_PW_TMP")
fi

if [ "${#UPLOADS[@]}" -gt 0 ]; then
  STAGE_PENDING=1
  cat > "$WORK/mkstage.sh" <<EOF
#!/bin/bash
set -euo pipefail
mkdir -p "$STAGE_DIR"
chmod 700 "$STAGE_DIR"
echo STAGE_OK
EOF
  echo "== 创建 0700 暂存目录 $HOST:$STAGE_DIR =="
  remote_ok "$HOST" plain "$WORK/mkstage.sh" || { echo "FAIL: 无法创建远端暂存目录" >&2; exit 1; }
  echo "== 上传部署文件到 $HOST:$STAGE_DIR/ =="
  "$JUMP_PUT_BIN" "$HOST" "$STAGE_REL" "${UPLOADS[@]}"
fi

# ---- 34.192：compose up + 断言 + 引导管理员 + iptables -------------------------
if [ "$SKIP_DEPLOY" != "1" ]; then
  cat > "$WORK/remote_deploy.sh" <<REMOTE
#!/bin/bash
set -euo pipefail
DIR="$REMOTE_DIR"
GWPORT="$GATEWAY_PORT"
ADMPORT="$ADMIN_PORT"
RESET_ENV="$RESET_ENV"
STAGE="$STAGE_DIR"
ENV_SRC="\$STAGE/$(basename "$ENV_FILE")"
ADMIN_PW_SRC="\$STAGE/$(basename "${ADMIN_PW_TMP:-none}")"
stage_cleanup() {
  shred -u "\$ENV_SRC" "\$ADMIN_PW_SRC" 2>/dev/null || rm -f "\$ENV_SRC" "\$ADMIN_PW_SRC"
  rm -rf "\$STAGE"
}
trap stage_cleanup EXIT
# 暂存目录虽然是 0700，文件仍可能被 sftp 落成 664；第一次读取前收紧到 600。
[ ! -f "\$ENV_SRC" ] || chmod 600 "\$ENV_SRC"
[ ! -f "\$ADMIN_PW_SRC" ] || chmod 600 "\$ADMIN_PW_SRC"

echo "== 安装文件到 \$DIR =="
mkdir -p "\$DIR"
if [ -f "\$DIR/.env" ] && [ "\$RESET_ENV" != "1" ]; then
  # 合并而不是覆盖：新模板只补「远端没有的键」，已有键（含运维手工改的 COOKIE_SECURE、
  # 端口、IDLE_STOP_MINUTES）保持原值。密钥文件本身仍是 600。
  echo "== 合并既有 \$DIR/.env（保留已有键，仅补缺失键；RESET_ENV=1 可整体覆盖） =="
  MERGED_ENV="\$(mktemp)"
  chmod 600 "\$MERGED_ENV"
  cat "\$DIR/.env" > "\$MERGED_ENV"
  while IFS= read -r line || [ -n "\$line" ]; do
    case "\$line" in
      ''|\#*) continue ;;
    esac
    key="\${line%%=*}"
    if [ "\$key" = "HA_SECRETS_KEY" ]; then
      # 空值视为缺失：先清掉旧的空行，再补入非空主密钥（绝不把空行当成已配置）。
      grep -v '^HA_SECRETS_KEY=\$' "\$MERGED_ENV" > "\$MERGED_ENV.tmp" || true
      mv "\$MERGED_ENV.tmp" "\$MERGED_ENV"
      grep -q '^HA_SECRETS_KEY=..*' "\$MERGED_ENV" \
        || printf '%s\n' "\$line" >> "\$MERGED_ENV"
      continue
    fi
    case "\$line" in
      DOCKER_PROXY_KNOWLEDGE_MOUNT=?*|HA_KNOWLEDGE_DIR=?*)
        # 知识库挂载是运维开关：非空的传入值覆盖远端旧值（包括「留空关闭」的旧行），
        # 否则一旦首次以空值写入，后续启用时就永远补不进去了。
        grep -v "^\${key}=" "\$MERGED_ENV" > "\$MERGED_ENV.tmp" || true
        mv "\$MERGED_ENV.tmp" "\$MERGED_ENV"
        printf '%s\n' "\$line" >> "\$MERGED_ENV"
        continue
        ;;
    esac
    if ! grep -q "^\${key}=" "\$MERGED_ENV"; then
      printf '%s\n' "\$line" >> "\$MERGED_ENV"
    fi
  done < "\$ENV_SRC"
  install -m 600 "\$MERGED_ENV" "\$DIR/.env"
  rm -f "\$MERGED_ENV"
else
  # RESET_ENV=1 整体覆盖 .env，但 HA_SECRETS_KEY 例外：只要远端已有，就沿用远端值，
  # 避免误把已保存的个人凭据变成无法解密。主密钥不打印、不入日志。
  if [ -f "\$DIR/.env" ] && grep -q '^HA_SECRETS_KEY=..*' "\$DIR/.env"; then
    echo "== 重置 .env（保留既有 HA_SECRETS_KEY） =="
    KEPT_KEY="\$(grep '^HA_SECRETS_KEY=..*' "\$DIR/.env" | tail -n 1)"
    TMP_ENV="\$(mktemp)"
    chmod 600 "\$TMP_ENV"
    awk -v kept="\$KEPT_KEY" '
      /^HA_SECRETS_KEY=/ { if (!done) { print kept; done=1 } next }
      { print }
      END { if (!done) print kept }
    ' "\$ENV_SRC" > "\$TMP_ENV"
    install -m 600 "\$TMP_ENV" "\$DIR/.env"
    rm -f "\$TMP_ENV"
  else
    install -m 600 "\$ENV_SRC" "\$DIR/.env"
  fi
fi
install -m 644 "\$STAGE/docker-compose.yml" "\$DIR/docker-compose.yml"
install -m 644 "\$STAGE/docker-compose.dev.yml" "\$DIR/docker-compose.dev.yml"
chown -R deploy:deploy "\$DIR"
cd "\$DIR"

# ---- 迁移安全：升级前留镜像/迁移头，失败自动回滚镜像与数据 ---------------------
# 网关启动时若应用了新迁移，migrate 会先写一份 pre-migrate-*-from-<旧头>-to-<新头>.db
# 快照；这里在启动失败且 schema 头确实变化时，用它把数据恢复到升级前。
export HA_GATEWAY_IMAGE="$GATEWAY_IMAGE_OVERRIDE"
PROJECT_NAME="\$(basename "\$DIR")"
DATA_VOLUME="\${PROJECT_NAME}_hundred-artisans-data"
comp() { docker compose -f docker-compose.yml -f docker-compose.dev.yml "\$@"; }
MIG_JS='const D=require("better-sqlite3");const db=new D("/data/hundred-artisans.db",{readonly:true});try{const r=db.prepare("select max(version) as v from schema_migrations").get();console.log(r&&r.v?r.v:"")}catch(e){console.log("")}finally{db.close()}'
mig_head_container() { comp exec -T gateway node -e "\$MIG_JS" 2>/dev/null | tr -d '\r' | tail -n 1; }
mig_head_image() { docker run --rm --user 1000:1000 --entrypoint node -v "\$DATA_VOLUME:/data" "\$1" -e "\$MIG_JS" 2>/dev/null | tr -d '\r' | tail -n 1; }

PREV_TAG=""
PREV_ADMIN_TAG=""
MIGRATIONS_BEFORE=""
# 容器名不能写死：dev override 把网关改名为 hundred-artisans-plan02-gateway（plan-01 占用原名
# hundred-artisans-gateway，那是另一套东西）。一律按 compose 服务查容器 ID。
GATEWAY_CID="\$(comp ps -aq gateway 2>/dev/null | head -n 1)"
if [ -n "\$GATEWAY_CID" ]; then
  PREV_IMAGE_ID="\$(docker inspect -f '{{.Image}}' "\$GATEWAY_CID" 2>/dev/null || true)"
  if [ -n "\$PREV_IMAGE_ID" ]; then
    PREV_TAG="hundred-artisans-gateway:prev-\$(date +%Y%m%d-%H%M%S)"
    docker tag "\$PREV_IMAGE_ID" "\$PREV_TAG"
    printf '%s\n' "\$PREV_TAG" > "\$DIR/.gateway-prev-image"
    echo "PREV_GATEWAY_IMAGE=\$PREV_TAG"
    # 只保留最近 5 个 prev 标签；被容器引用的镜像不会真正删除。
    docker images hundred-artisans-gateway --format '{{.Tag}}' | grep '^prev-' | sort | head -n -5 | while read -r t; do docker rmi "hundred-artisans-gateway:\$t" >/dev/null 2>&1 || true; done
  fi
  if [ "\$(docker inspect -f '{{.State.Running}}' "\$GATEWAY_CID" 2>/dev/null || echo false)" = "true" ]; then
    MIGRATIONS_BEFORE="\$(mig_head_container)"
  fi
fi
ADMIN_CID="\$(comp ps -aq admin-ui 2>/dev/null | head -n 1)"
if [ -n "\$ADMIN_CID" ]; then
  PREV_ADMIN_ID="\$(docker inspect -f '{{.Image}}' "\$ADMIN_CID" 2>/dev/null || true)"
  if [ -n "\$PREV_ADMIN_ID" ]; then
    PREV_ADMIN_TAG="hundred-artisans-admin-ui:prev-\$(date +%Y%m%d-%H%M%S)"
    docker tag "\$PREV_ADMIN_ID" "\$PREV_ADMIN_TAG"
  fi
fi
echo "MIGRATIONS_BEFORE=\${MIGRATIONS_BEFORE:-<none>}"

rollback_upgrade() {
  reason="\$1"
  set +e
  bak=""
  echo "ROLLBACK_START reason=\$reason" >&2
  comp logs --tail 80 --no-color gateway >&2 2>/dev/null
  comp stop gateway >/dev/null 2>&1
  after=""
  if [ -n "\$PREV_TAG" ]; then
    after="\$(mig_head_image "\$PREV_TAG")"
  fi
  before_num="\${MIGRATIONS_BEFORE%%-*}"
  after_num="\${after%%-*}"
  if [ -n "\$after_num" ] && [ "\$after_num" != "\$before_num" ] && [ -n "\$PREV_TAG" ]; then
    vol_mount="\$(docker volume inspect -f '{{.Mountpoint}}' "\$DATA_VOLUME" 2>/dev/null)"
    if [ -n "\$vol_mount" ] && [ -d "\$vol_mount/migration-backups" ]; then
      bak="\$(ls -1t "\$vol_mount"/migration-backups/pre-migrate-*-from-"\$before_num"-to-*.db 2>/dev/null | head -n 1)"
    fi
    if [ -n "\$bak" ]; then
      owner="\$(stat -c '%u:%g' "\$vol_mount/hundred-artisans.db" 2>/dev/null || echo 1000:1000)"
      cp -p "\$vol_mount/hundred-artisans.db" "\$vol_mount/hundred-artisans.db.failed-upgrade-\$(date +%Y%m%d-%H%M%S).bak" 2>/dev/null
      cp "\$bak" "\$vol_mount/hundred-artisans.db"
      rm -f "\$vol_mount/hundred-artisans.db-wal" "\$vol_mount/hundred-artisans.db-shm"
      chown "\$owner" "\$vol_mount/hundred-artisans.db"
      echo "ROLLBACK_DATA_RESTORED=\$(basename "\$bak")"
    else
      echo "ROLLBACK_DATA_UNAVAILABLE: 未找到 from-\$before_num 的迁移前快照（\$vol_mount/migration-backups）" >&2
    fi
  else
    echo "ROLLBACK_DATA_SKIPPED: schema 头未变化（before=\${MIGRATIONS_BEFORE:-<none>} after=\${after:-<none>}）"
  fi
  if [ -n "\$PREV_TAG" ]; then
    docker tag "\$PREV_TAG" hundred-artisans-gateway:local
    echo "ROLLBACK_IMAGE=\$PREV_TAG"
  fi
  if [ -n "\$PREV_ADMIN_TAG" ]; then
    docker tag "\$PREV_ADMIN_TAG" hundred-artisans-admin-ui:local
    echo "ROLLBACK_ADMIN_IMAGE=\$PREV_ADMIN_TAG"
  fi
  export HA_GATEWAY_IMAGE=""
  comp up -d --wait --wait-timeout 180
  up_rc=\$?
  ok=0
  for _ in \$(seq 1 30); do
    if curl -fsS "http://127.0.0.1:\$GWPORT/healthz" >/dev/null 2>&1; then ok=1; break; fi
    sleep 1
  done
  printf '%s ROLLBACK prev=%s before=%s after=%s up_rc=%s health=%s data=%s\n' \
    "\$(date -Is)" "\${PREV_TAG:-none}" "\${MIGRATIONS_BEFORE:-none}" "\${after:-none}" "\$up_rc" "\$ok" "\${bak:-none}" \
    >> "\$DIR/upgrade-history.log"
  if [ "\$up_rc" = "0" ] && [ "\$ok" = "1" ]; then
    echo "ROLLBACK_OK"
  else
    echo "ROLLBACK_FAILED: 自动回滚未恢复到健康状态，需要人工介入（docker compose logs）" >&2
  fi
  exit 1
}

echo "== compose config 校验 =="
comp config >/dev/null

echo "== compose up -d --wait =="
if ! comp up -d --wait --wait-timeout 180; then
  rollback_upgrade "compose up 失败"
fi
comp ps

echo "== 健康断言 =="
ok=0
for _ in \$(seq 1 30); do
  if curl -fsS "http://127.0.0.1:\$GWPORT/healthz" >/dev/null 2>&1; then ok=1; break; fi
  sleep 1
done
[ "\$ok" = "1" ] || rollback_upgrade "gateway /healthz 未就绪"
curl -fsS "http://127.0.0.1:\$GWPORT/healthz"; echo
code=\$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:\$ADMPORT/")
echo "admin-ui / => \$code"
[ "\$code" = "200" ] || rollback_upgrade "admin-ui 未返回 200"
comp ps docker-proxy
printf '%s UPGRADE_OK prev=%s before=%s image=%s\n' \
  "\$(date -Is)" "\${PREV_TAG:-none}" "\${MIGRATIONS_BEFORE:-none}" "\${HA_GATEWAY_IMAGE:-default}" \
  >> "\$DIR/upgrade-history.log"

echo "== 引导管理员（密码经 stdin，文件用后 shred） =="
if [ -f "\$ADMIN_PW_SRC" ]; then
  docker compose -f docker-compose.yml -f docker-compose.dev.yml exec -T gateway \
    node dist/cli/bootstrap-admin.js --username admin --password-stdin < "\$ADMIN_PW_SRC"
  shred -u "\$ADMIN_PW_SRC" 2>/dev/null || rm -f "\$ADMIN_PW_SRC"
fi

echo "DEPLOY_OK"
REMOTE
  echo "== 部署到 ${HOST}（sudo） =="
  if remote_ok "$HOST" sudo "$WORK/remote_deploy.sh"; then
    STAGE_PENDING=0
  else
    echo "FAIL: 远端部署脚本失败" >&2
    exit 1
  fi
fi

if [ "$WITH_FIREWALL" = "1" ]; then
  echo "== 收敛 18100/18101 暴露面（DOCKER-USER，仅 198.51.100.20） =="
  "$JUMP_PUT_BIN" "$HOST" "$SUBDIR" "$ROOT/scripts/dev/dev-firewall.sh"
  # 上传后的远端副本路径固定为 /tmp/$SUBDIR/dev-firewall.sh；用一个小引导脚本执行它。
  printf '#!/bin/bash\nset -euo pipefail\nbash /tmp/%s/dev-firewall.sh\n' "$SUBDIR" > "$WORK/run_firewall.sh"
  remote_ok "$HOST" sudo "$WORK/run_firewall.sh" || { echo "FAIL: 防火墙脚本失败" >&2; exit 1; }
fi

# ---- 36.241：安装 nginx include 并 reload --------------------------------------
if [ "$WITH_NGINX" = "1" ]; then
  NGINX_CONF_LOCAL="$ROOT/scripts/dev/nginx.conf"
  echo "== 上传 nginx 配置到 $NGINX_HOST:/tmp/$SUBDIR/ =="
  "$JUMP_PUT_BIN" "$NGINX_HOST" "$SUBDIR" "$NGINX_CONF_LOCAL"

  cat > "$WORK/remote_nginx.sh" <<REMOTE
#!/bin/bash
set -euo pipefail
CONF_DIR="$NGINX_CONF_DIR"
MAIN="$NGINX_MAIN"
BIN="$NGINX_BIN"
NEW_CONF="/tmp/$SUBDIR/nginx.conf"
DEST="\$CONF_DIR/hundred-artisans-plan02.conf"

echo "== 安装 \$DEST =="
sudo -n install -m 644 -o deploy -g deploy "\$NEW_CONF" "\$DEST"

if ! sudo -n grep -q 'include hundred-artisans-plan02.conf;' "\$MAIN"; then
  echo "== 备份并在 include 列表追加 plan02 =="
  BAK="\$MAIN.bak-\$(date +%Y%m%d)-plan02"
  [ -f "\$BAK" ] || sudo -n cp -p "\$MAIN" "\$BAK"
  TMP="\$(mktemp)"
  sudo -n cat "\$MAIN" > "\$TMP"
  if ! grep -q 'include hundred-artisans.conf;' "\$TMP"; then
    echo "FAIL: 未找到 include hundred-artisans.conf; 锚点" >&2
    rm -f "\$TMP"; exit 1
  fi
  sed -i '/include hundred-artisans.conf;/a\       include hundred-artisans-plan02.conf;' "\$TMP"
  sudo -n install -m 644 -o deploy -g deploy "\$TMP" "\$MAIN"
  rm -f "\$TMP"
else
  echo "include 已存在，跳过 nginx.conf 修改"
fi

# 36.241 的 INPUT 链末尾有 REJECT，新端口必须先放行（18083 等既有端口也是这么放的）。
echo "== 放行本机 18084（INPUT，并持久化到 cm-fw-ensure.sh） =="
sudo -n iptables -C INPUT -p tcp --dport 18084 -j ACCEPT 2>/dev/null \
  || sudo -n iptables -I INPUT 1 -p tcp --dport 18084 -j ACCEPT
FW=/usr/local/sbin/cm-fw-ensure.sh
if [ -f "\$FW" ] && ! sudo -n grep -q -- '--dport 18084' "\$FW"; then
  BAK="\$FW.bak-\$(date +%Y%m%d)-plan02"
  [ -f "\$BAK" ] || sudo -n cp -p "\$FW" "\$BAK"
  TMP="\$(mktemp)"
  sudo -n cat "\$FW" > "\$TMP"
  awk '/--dport 18082 -j ACCEPT/ { print; print "    add -p tcp --dport 18084 -j ACCEPT"; next } { print }' "\$TMP" > "\$TMP.new"
  sudo -n install -m 755 -o root -g root "\$TMP.new" "\$FW"
  rm -f "\$TMP" "\$TMP.new"
  echo "已写入 \${FW}（备份 \${BAK}）"
fi
sudo -n iptables -S INPUT | grep -E -- '--dport 18084' || true

echo "== nginx -t / reload =="
sudo -n "\$BIN" -t -c "\$MAIN"
sudo -n "\$BIN" -s reload -c "\$MAIN"
echo "== 监听端口 =="
(ss -lntp 2>/dev/null || netstat -lntp 2>/dev/null) | grep -E ':18084' || true
echo "NGINX_OK"
REMOTE
  echo "== 安装 nginx include 到 $NGINX_HOST =="
  remote_ok "$NGINX_HOST" plain "$WORK/remote_nginx.sh" || { echo "FAIL: nginx 脚本失败" >&2; exit 1; }
fi

echo
echo "部署完成。入口：http://${TENANT_PUBLIC_BASE_URL#http://}/"
