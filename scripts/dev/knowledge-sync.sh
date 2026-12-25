#!/usr/bin/env bash
# knowledge-sync.sh — 维护 hundred-artisans 的共享项目知识库目录。
#
# 所有租户容器都以只读方式挂载宿主上的同一个目录到 /home/artisan/knowledge：
#   代理侧   DOCKER_PROXY_KNOWLEDGE_MOUNT=<目录>:/home/artisan/knowledge:ro
#   网关侧   HA_KNOWLEDGE_DIR=<目录>
# 本脚本负责把 enterprise/public_document 同步进 <目录>，运行在 dev 宿主（34.192）上，以 root 执行。
#
# 用法：
#   scripts/dev/knowledge-sync.sh              # 首次克隆或增量更新
#   scripts/dev/knowledge-sync.sh --status     # 只看现状，不联网
#   KNOWLEDGE_DIR=/srv/kb scripts/dev/knowledge-sync.sh
#
# 凭据：只读 deploy token 放在 0600 的文件里，默认 /etc/hundred-artisans/git-credentials，
# 内容是一行带用户名的仓库地址：
#   https://<user>:<token>@git.example.com
# 目标 GitLab 用自签证书时，把 CA 证书放 /etc/hundred-artisans/gitlab-ca.pem（存在即启用）。
#
# 本脚本不打印、不落盘任何凭据；git 的标准错误统一收敛成一句失败提示。
# 仓库约 26G，克隆前会检查可用空间，不够直接退出，不让磁盘被写满。
set -euo pipefail

REPO_URL="${PUBLIC_DOC_REPO:-https://git.example.com/enterprise/public_document.git}"
DIR="${KNOWLEDGE_DIR:-/opt/hundred-artisans/knowledge}"
CREDS="${GIT_CREDENTIALS_FILE:-/etc/hundred-artisans/git-credentials}"
CA="${GITLAB_CA_FILE:-/etc/hundred-artisans/gitlab-ca.pem}"
MIN_FREE_GB="${MIN_FREE_GB:-32}"

log() { printf '[knowledge-sync] %s\n' "$*"; }

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

show_status() {
  if [[ ! -d "$DIR/.git" ]]; then
    log "尚未初始化：$DIR"
    return 0
  fi
  local head size files
  head="$(git -C "$DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  size="$(du -sh "$DIR" 2>/dev/null | cut -f1)"
  files="$(git -C "$DIR" ls-files 2>/dev/null | wc -l | tr -d ' ')"
  log "目录：$DIR"
  log "commit：$head"
  log "大小：$size，纳入版本控制的文件：$files"
  log "最后同步：$(git -C "$DIR" log -1 --format=%cd --date=iso 2>/dev/null || echo unknown)"
}

free_gb() {
  local parent
  parent="$(dirname "$DIR")"
  df -Pk "$parent" | awk 'NR==2 {printf "%d", $4/1024/1024}'
}

ensure_credentials() {
  [[ -r "$CREDS" ]] || {
    log "缺少凭据文件：$CREDS（0600，内容为 https://<user>:<token>@git.example.com）"
    exit 2
  }
  if [[ "$(stat -c %a "$CREDS")" != "600" ]]; then
    log "凭据文件权限不是 600：$CREDS（chmod 600）"
    exit 2
  fi
}

git_opts() {
  # 凭据只经 credential.helper 文件读取，不出现在命令行与日志里。
  local -a opts=(-c "credential.helper=store --file=$CREDS")
  if [[ -f "$CA" ]]; then
    opts+=(-c "http.sslCAInfo=$CA")
  fi
  printf '%s\n' "${opts[@]}"
}

run_git() {
  # 参数数组不能跨函数用 printf 传，这里用全局数组。
  git "${GIT_OPTS[@]}" "$@"
}

main() {
  case "${1:-}" in
    -h|--help) usage 0 ;;
    --status) show_status; return 0 ;;
    "") ;;
    *) log "未知参数：$1"; usage 1 ;;
  esac

  ensure_credentials
  GIT_OPTS=()
  while IFS= read -r opt; do GIT_OPTS+=("$opt"); done < <(git_opts)

  if [[ ! -d "$DIR/.git" ]]; then
    local free
    free="$(free_gb)"
    if (( free < MIN_FREE_GB )); then
      log "可用空间 ${free}G，小于要求的 ${MIN_FREE_GB}G，拒绝克隆（仓库约 26G）"
      exit 3
    fi
    log "首次克隆到 $DIR（约 26G，时间较长）"
    mkdir -p "$(dirname "$DIR")"
    if ! run_git clone --depth 1 "$REPO_URL" "$DIR" >/dev/null 2>&1; then
      log "克隆失败：检查网络（宿主只通 git.example.com:443）、凭据与 CA 配置"
      exit 4
    fi
  else
    log "增量更新 $DIR"
    if ! run_git -C "$DIR" fetch --depth 1 origin >/dev/null 2>&1; then
      log "fetch 失败：检查网络、凭据与 CA 配置"
      exit 4
    fi
    # 知识库只读，本地不做改动；直接对齐远端当前分支。
    run_git -C "$DIR" reset --hard FETCH_HEAD >/dev/null 2>&1
  fi

  # 租户容器以非 root 用户读取绑定目录，文件需对其他人可读、目录可遍历。
  chmod -R a+rX "$DIR"

  local head
  head="$(git -C "$DIR" rev-parse --short HEAD)"

  # 在知识库根部放一份说明（未纳入版本控制，fetch/reset 不会覆盖它）。
  cat > "$DIR/KNOWLEDGE-README.md" <<EOF
# 共享项目知识库

本目录由 hundred-artisans 以只读方式挂载到每个租户容器的 \`/home/artisan/knowledge\`。
内容来源：enterprise/public_document（公司内部 GitLab），由 \`scripts/dev/knowledge-sync.sh\` 在宿主同步。

- 最后同步：$(date -Is)
- 当前 commit：${head}

如需更新，请由运维在宿主重新执行同步脚本；租户容器内不要尝试写入。
EOF
  chmod a+r "$DIR/KNOWLEDGE-README.md"

  log "同步完成：commit $head，大小 $(du -sh "$DIR" | cut -f1)"
  log "租户容器内路径：/home/artisan/knowledge"
}

main "$@"
