#!/usr/bin/env bash
# verify-capability-matrix.sh — 「角色能力 → 租户运行时」能力矩阵的验证总入口。
#
# 把散落的验证层收成一个可重复执行的入口：
#   --list    列出矩阵各层与对应命令/文件（不执行任何检查）
#   --local   本机快速验证（Node 版本 / 4 个 vitest spec / sync-skills 用例 / patch 文本契约）
#   --remote  调用 scripts/dev/e2e-capability-matrix.sh（远端 CM00–CM08；不自己拼远端逻辑）
#   --all     先 --local，通过后再 --remote
#
# 设计约束：
#   - macOS bash 3.2 兼容（不用关联数组、mapfile、wait -n 等 4.x 特性）；
#   - --local 逐层执行并汇总，任一失败最终 exit 1；Node 版本不满足是前置硬失败
#     （直接打印汇总后退出），其余层不中途停下，便于一次看到全部问题；
#   - 所有 vitest 调用都带 `--exclude '.claude/**'`：主检出里可能残留 agent 工作树，
#     避免同一批 spec 被重复收集；
#   - 不打印任何密码；--remote 只透传 BASE_URL / HOST / ADMIN_PW_FILE / SUBDIR。
#
# 成功标记：
#   --local  全部通过时打印 MATRIX_LOCAL_ALL_PASS（否则 MATRIX_LOCAL_HAS_FAILURES）
#   --remote 由上游打印 CAPMX_ALL_PASS
#
# 用法：
#   scripts/dev/verify-capability-matrix.sh --list
#   scripts/dev/verify-capability-matrix.sh --local
#   BASE_URL=http://198.51.100.20:18084 \
#     ADMIN_PW_FILE=~/.hundred-artisans-plan02-admin.pw scripts/dev/verify-capability-matrix.sh --remote
#   scripts/dev/verify-capability-matrix.sh --all
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

NODE_MIN_MAJOR=22
NODE_MIN_MINOR=12
NVM_NODE_BIN="${NVM_NODE_BIN:-$HOME/.nvm/versions/node/v22.23.2/bin}"

TOTAL=0
PASS=0
FAIL=0

usage() {
  cat <<'EOF'
用法：scripts/dev/verify-capability-matrix.sh <--list|--local|--remote|--all>

  --list    列出能力矩阵各验证层与对应命令/文件（不执行）
  --local   本机验证：Node 版本、能力矩阵 vitest、sync-skills 用例、角色 patch 文本契约
  --remote  调用 scripts/dev/e2e-capability-matrix.sh（远端 CM00–CM08，需 JumpServer 与管理密码文件）
  --all     先 --local，全部通过后再 --remote
  -h, --help  显示本帮助

环境变量（--remote 透传给上游）：
  BASE_URL       管理/租户入口基址（上游默认 http://198.51.100.20:18084）
  HOST           执行 curl/docker 的 dev 机（上游默认 198.51.100.10）
  SUBDIR         JumpServer 暂存父目录（上游默认 hundred-artisans）
  ADMIN_PW_FILE  管理员密码文件（上游默认 ~/.hundred-artisans-plan02-admin.pw）

成功标记：
  --local   全部通过打印 MATRIX_LOCAL_ALL_PASS
  --remote  上游打印 CAPMX_ALL_PASS

注意：--remote 与 scripts/dev/e2e-user-scenarios.sh 会互相顶掉管理员会话/租户容器，
     两者必须串行执行，不得并发。
EOF
}

list_layers() {
  cat <<'EOF'
能力矩阵验证分层（详见 docs/runtime/capability-matrix.md）：

local:env-node
  说明：Node >= 22.12；不满足时自动尝试 $HOME/.nvm/versions/node/v22.23.2/bin
  命令：node -e '...'（版本探测）

local:unit-vitest
  文件：packages/shared/test/capability-matrix.spec.ts
        packages/shared/test/fixtures/capability-matrix.ts
        apps/gateway/test/role-capability-matrix.spec.ts
        apps/gateway/test/tenant-service.spec.ts
        apps/gateway/test/runtime-docker.spec.ts
  命令：pnpm exec vitest run <四个 spec> --maxWorkers=2 --no-cache --exclude '.claude/**'

local:skills-runtime
  文件：apps/runtime/test-skills.sh
        apps/runtime/sync-skills.sh
        scripts/dev/stage-runtime-assets.sh
  命令：sh -n apps/runtime/test-skills.sh && sh apps/runtime/test-skills.sh

local:patch-text
  文件：scripts/dev/verify-role-patch-dump.sh（仅语法检查）
        scripts/dev/gen-role-patches.mts（patch 文本契约，需 tsx）
  命令：bash -n scripts/dev/verify-role-patch-dump.sh
        pnpm --filter @hundred-artisans/gateway exec tsx ../../scripts/dev/gen-role-patches.mts --check
  成功标记：PATCH_TEXT_ALL_PASS

local:dump（不在 --local 内，需单独执行）
  文件：scripts/dev/verify-role-patch-dump.sh
  命令：scripts/dev/verify-role-patch-dump.sh            # docker + 运行时镜像
        scripts/dev/verify-role-patch-dump.sh --dsh-bin <dsh>  # 本机 dsh
  成功标记：DUMP_ALL_PASS

remote:cm00-cm08
  文件：scripts/dev/e2e-capability-matrix.sh
  命令：BASE_URL=... HOST=... SUBDIR=... ADMIN_PW_FILE=... \
        scripts/dev/e2e-capability-matrix.sh
  成功标记：CAPMX_ALL_PASS
  约束：在 dev 机（默认 34.192）经 JumpServer 串行执行；不得与 e2e-user-scenarios.sh 并发。
EOF
}

record_pass() { # <layer> <desc>
  TOTAL=$((TOTAL + 1))
  PASS=$((PASS + 1))
  printf 'PASS %s %s\n' "$1" "$2"
}

record_fail() { # <layer> <desc>
  TOTAL=$((TOTAL + 1))
  FAIL=$((FAIL + 1))
  printf 'FAIL %s %s\n' "$1" "$2"
}

node_version() {
  node -p 'process.versions.node' 2>/dev/null || echo 'unknown'
}

node_version_ok() {
  command -v node >/dev/null 2>&1 || return 1
  node -e '
    const [major, minor] = process.versions.node.split(".").map(Number)
    process.exit(major > 22 || (major === 22 && minor >= 12) ? 0 : 1)
  ' >/dev/null 2>&1
}

ensure_node() {
  if node_version_ok; then
    echo "node $(node_version)（>= ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR}）"
    return 0
  fi
  if [ -x "$NVM_NODE_BIN/node" ]; then
    PATH="$NVM_NODE_BIN:$PATH"
    export PATH
    if node_version_ok; then
      echo "node $(node_version)（已切换到 ${NVM_NODE_BIN}）"
      return 0
    fi
  fi
  echo "需要 Node >= ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR}（当前 $(node_version)），且未在 $NVM_NODE_BIN 找到可用版本" >&2
  echo "请先切换 Node，例如：export PATH=\"\$HOME/.nvm/versions/node/v22.23.2/bin:\$PATH\"（或 nvm use 22.23.2）" >&2
  return 1
}

# run_step <layer> <desc> <command...> — 打印命令、执行并记录 PASS/FAIL；总是返回 0，
# 由最后的汇总决定整体退出码（一次运行看到全部问题）。
run_step() {
  local layer="$1"
  local desc="$2"
  shift 2
  printf -- '--- [%s] %s\n' "$layer" "$desc"
  printf '    $'
  for arg in "$@"; do
    printf ' %s' "$arg"
  done
  printf '\n'
  "$@"
  local rc=$?
  if [ "$rc" -eq 0 ]; then
    record_pass "$layer" "$desc"
  else
    record_fail "$layer" "${desc}（rc=${rc}）"
  fi
  return 0
}

local_skills_layer() {
  sh -n apps/runtime/test-skills.sh || return 1
  sh apps/runtime/test-skills.sh
}

local_patch_text_layer() {
  bash -n scripts/dev/verify-role-patch-dump.sh || return 1
  pnpm --filter @hundred-artisans/gateway exec tsx ../../scripts/dev/gen-role-patches.mts --check
}

run_local() {
  TOTAL=0
  PASS=0
  FAIL=0
  echo "== 能力矩阵本地验证 =="
  if ensure_node; then
    record_pass local:env-node "Node $(node_version) >= ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR}"
  else
    record_fail local:env-node "Node 版本不满足 >= ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR}"
    printf '\nMATRIX_LOCAL total=%s pass=%s fail=%s\n' "$TOTAL" "$PASS" "$FAIL"
    echo "MATRIX_LOCAL_HAS_FAILURES" >&2
    return 1
  fi

  run_step local:unit-vitest "能力矩阵单测（4 个 spec）" \
    pnpm exec vitest run \
      packages/shared/test/capability-matrix.spec.ts \
      apps/gateway/test/role-capability-matrix.spec.ts \
      apps/gateway/test/tenant-service.spec.ts \
      apps/gateway/test/runtime-docker.spec.ts \
      --maxWorkers=2 --no-cache --exclude '.claude/**'

  run_step local:skills-runtime "sync-skills.sh 语法与行为用例" local_skills_layer

  run_step local:patch-text "角色 patch 文本契约（dsh dump 脚本仅语法检查）" local_patch_text_layer

  printf '\nMATRIX_LOCAL total=%s pass=%s fail=%s\n' "$TOTAL" "$PASS" "$FAIL"
  if [ "$FAIL" -eq 0 ]; then
    echo "MATRIX_LOCAL_ALL_PASS"
    return 0
  fi
  echo "MATRIX_LOCAL_HAS_FAILURES" >&2
  return 1
}

run_remote() {
  local script="$ROOT/scripts/dev/e2e-capability-matrix.sh"
  if [ ! -f "$script" ]; then
    echo "FAIL remote 缺少上游脚本：$script" >&2
    return 1
  fi

  local pw_file="${ADMIN_PW_FILE:-$HOME/.hundred-artisans-plan02-admin.pw}"
  if [ ! -f "$pw_file" ]; then
    echo "FAIL remote 未找到管理员密码文件：$pw_file" >&2
    echo "  提示：先跑 scripts/dev/deploy-gateway.sh，并用完成首次改密后的密码更新该文件；" >&2
    echo "        或用 ADMIN_PW_FILE=<600 密码文件> 指定。" >&2
    return 1
  fi
  # 上游会把密码复制进 0700 暂存目录，但本机源文件同样应仅本人可读（600）。
  local pw_mode=""
  case "$(uname -s)" in
    Darwin) pw_mode="$(stat -f '%Lp' "$pw_file" 2>/dev/null || true)" ;;
    *) pw_mode="$(stat -c '%a' "$pw_file" 2>/dev/null || true)" ;;
  esac
  case "$pw_mode" in
    *00) ;;
    *)
      echo "FAIL remote 管理员密码文件权限过宽：${pw_file}（mode=${pw_mode:-unknown}，需 600）" >&2
      echo "  提示：chmod 600 \"$pw_file\" 后重试。" >&2
      return 1
      ;;
  esac
  ADMIN_PW_FILE="$pw_file"
  export ADMIN_PW_FILE
  # 只在调用方显式提供时透传，避免用空值覆盖上游默认。
  if [ -n "${BASE_URL:-}" ]; then export BASE_URL; fi
  if [ -n "${HOST:-}" ]; then export HOST; fi
  if [ -n "${SUBDIR:-}" ]; then export SUBDIR; fi

  echo "== 远端能力矩阵 E2E（CM00–CM08） =="
  echo "   BASE_URL=${BASE_URL:-<上游默认>} HOST=${HOST:-<上游默认>} SUBDIR=${SUBDIR:-<上游默认>}"
  echo "   注意：不得与 e2e-user-scenarios.sh 并发执行。"
  local rc=0
  "$script" || rc=$?
  if [ "$rc" -eq 0 ]; then
    echo "PASS remote:cm00-cm08 能力矩阵远端 E2E"
    return 0
  fi
  echo "FAIL remote:cm00-cm08 能力矩阵远端 E2E（rc=${rc}）" >&2
  return 1
}

run_all() {
  if ! run_local; then
    echo "--local 未通过，跳过 --remote（先修本地契约，再跑远端）。" >&2
    return 1
  fi
  run_remote
}

command="${1:-}"
if [ "$#" -gt 1 ]; then
  usage >&2
  exit 2
fi

case "$command" in
  --list)
    list_layers
    ;;
  --local)
    run_local
    ;;
  --remote)
    run_remote
    ;;
  --all)
    run_all
    ;;
  -h|--help)
    usage
    ;;
  '')
    usage >&2
    exit 2
    ;;
  *)
    echo "未知参数：$command" >&2
    usage >&2
    exit 2
    ;;
esac
