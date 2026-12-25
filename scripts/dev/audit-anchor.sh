#!/usr/bin/env bash
# audit-anchor.sh —— 在 dev 宿主机运行审计链锚定（本机非 Linux 时经 JumpServer 分发）。
#
# 用法（从 Mac）：
#   scripts/dev/audit-anchor.sh              # 追加一条锚定记录
#   scripts/dev/audit-anchor.sh --check      # 校验新鲜度与链头一致
#   scripts/dev/audit-anchor.sh --json       # 机器可读
#
# 环境变量（都会传到远端）：TD_DB_PATH / TD_ANCHOR_FILE / TD_ANCHOR_WEBHOOK /
# TD_ANCHOR_MAX_AGE_HOURS，含义见 audit-anchor.py 头部。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if [ "$(uname -s)" = "Linux" ]; then
  exec python3 "$ROOT/scripts/dev/audit-anchor.py" "$@"
fi

HOST="${HOST:-198.51.100.10}"
SUBDIR="${SUBDIR:-hundred-artisans}"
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
trap 'rm -rf "$WORK"' EXIT

"$JUMP_PUT_BIN" "$HOST" "$SUBDIR" "$ROOT/scripts/dev/audit-anchor.py" >/dev/null

{
  printf '#!/bin/bash\n'
  printf 'export TD_LOCAL=1\n'
  for v in TD_DB_PATH TD_ANCHOR_FILE TD_ANCHOR_WEBHOOK TD_ANCHOR_MAX_AGE_HOURS; do
    eval "val=\${$v:-}"
    [ -z "$val" ] || printf 'export %s=%q\n' "$v" "$val"
  done
  printf 'python3 /tmp/%s/audit-anchor.py' "$SUBDIR"
  for a in "$@"; do printf ' %q' "$a"; done
  printf '\n'
} > "$WORK/run.sh"

out="$("$JUMP_RUN_BIN" "$HOST" --sudo "$WORK/run.sh")"
printf '%s\n' "$out"
rc="$(printf '%s\n' "$out" | sed -n 's/^\[__RUN_END__ rc=\([0-9]*\)\]$/\1/p' | tail -1)"
exit "${rc:-0}"
