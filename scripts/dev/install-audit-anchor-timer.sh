#!/usr/bin/env bash
# install-audit-anchor-timer.sh —— 在 dev 宿主机安装 / 卸载 hundred-artisans 审计链锚定 timer
#
# 用法（从 Mac）：
#   scripts/dev/install-audit-anchor-timer.sh            # 安装并立即启用（每日 03:52）
#   scripts/dev/install-audit-anchor-timer.sh status     # 查看 timer 与最近锚定
#   scripts/dev/install-audit-anchor-timer.sh uninstall  # 停用并删除 unit/脚本
#
# 安装内容：
#   /usr/local/sbin/hundred-artisans-audit-anchor.py    （audit-anchor.py 原样副本，755）
#   /etc/hundred-artisans-audit-anchor.env              （可选，600；TD_ANCHOR_WEBHOOK 等）
#   hundred-artisans-audit-anchor.service/.timer        每日 03:52（备份 03:42 之后）
#
# 外部锚定要点：不配置 TD_ANCHOR_WEBHOOK 时锚定只落本机文件，挡不住持有主密钥的
# 宿主管理员；生产应把 webhook 指向外部日志/SIEM。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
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

remote_run() { # <script>
  local out
  out="$("$JUMP_RUN_BIN" "$HOST" --sudo "$1")"
  printf '%s\n' "$out"
  printf '%s\n' "$out" | grep -q '^\[__RUN_END__ rc=0\]$'
}

cmd="${1:-install}"

case "$cmd" in
  install)
    cp "$ROOT/scripts/dev/audit-anchor.py" "$WORK/hundred-artisans-audit-anchor.py"
    "$JUMP_PUT_BIN" "$HOST" "$SUBDIR" "$WORK/hundred-artisans-audit-anchor.py" >/dev/null
    envfile=""
    if [ -n "${TD_ANCHOR_WEBHOOK:-}${TD_ANCHOR_MAX_AGE_HOURS:-}${TD_ANCHOR_FILE:-}" ]; then
      sq() { printf '%s' "$1" | sed "s/'/'\\\\''/g"; }
      {
        [ -n "${TD_ANCHOR_WEBHOOK:-}" ] && printf "TD_ANCHOR_WEBHOOK='%s'\n" "$(sq "$TD_ANCHOR_WEBHOOK")"
        [ -n "${TD_ANCHOR_FILE:-}" ] && printf "TD_ANCHOR_FILE='%s'\n" "$(sq "$TD_ANCHOR_FILE")"
        [ -n "${TD_ANCHOR_MAX_AGE_HOURS:-}" ] && printf "TD_ANCHOR_MAX_AGE_HOURS='%s'\n" "$TD_ANCHOR_MAX_AGE_HOURS"
        true
      } > "$WORK/anchor.env"
      "$JUMP_PUT_BIN" "$HOST" "$SUBDIR" "$WORK/anchor.env" >/dev/null
      envfile="/tmp/$SUBDIR/anchor.env"
    fi
    cat > "$WORK/install.sh" <<EOF
#!/bin/bash
set -euo pipefail
SRC="/tmp/$SUBDIR/hundred-artisans-audit-anchor.py"
[ -f "\$SRC" ] || { echo "FAIL: 上传的 audit-anchor.py 不在 \$SRC" >&2; exit 1; }

install -m 755 "\$SRC" /usr/local/sbin/hundred-artisans-audit-anchor.py
if [ -n "$envfile" ]; then install -m 600 "$envfile" /etc/hundred-artisans-audit-anchor.env; fi

cat > /etc/systemd/system/hundred-artisans-audit-anchor.service <<'UNIT'
[Unit]
Description=hundred-artisans audit chain anchor
# 只读 SQLite + 追加锚定文件，不依赖 docker.service。

[Service]
Type=oneshot
EnvironmentFile=-/etc/hundred-artisans-audit-anchor.env
ExecStart=/usr/bin/python3 /usr/local/sbin/hundred-artisans-audit-anchor.py
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
UNIT

cat > /etc/systemd/system/hundred-artisans-audit-anchor.timer <<'UNIT'
[Unit]
Description=hundred-artisans daily audit chain anchor (03:52)

[Timer]
OnCalendar=*-*-* 03:52:00
RandomizedDelaySec=120
Persistent=true

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable --now hundred-artisans-audit-anchor.timer
systemctl list-timers 'hundred-artisans-audit-anchor*' --no-pager || true
echo AUDIT_ANCHOR_TIMER_OK
EOF
    remote_run "$WORK/install.sh"
    ;;

  status)
    cat > "$WORK/status.sh" <<'REMOTE'
#!/bin/bash
set -uo pipefail
systemctl list-timers 'hundred-artisans-audit-anchor*' --no-pager || true
echo "--- 最近一次 service 结果 ---"
systemctl show hundred-artisans-audit-anchor.service --no-pager \
  -p Result -p ExecMainStatus -p ExecMainExitTimestamp || true
journalctl -u hundred-artisans-audit-anchor.service -n 8 --no-pager --output=cat 2>/dev/null || true
echo "--- anchor --check ---"
set -a; [ -f /etc/hundred-artisans-audit-anchor.env ] && . /etc/hundred-artisans-audit-anchor.env; set +a
/usr/bin/python3 /usr/local/sbin/hundred-artisans-audit-anchor.py --check || true
echo "--- 最近锚定 ---"
tail -2 "${TD_ANCHOR_FILE:-/var/backups/hundred-artisans-plan02/audit-anchors.ndjson}" 2>/dev/null || true
REMOTE
    remote_run "$WORK/status.sh"
    ;;

  uninstall)
    cat > "$WORK/uninstall.sh" <<'REMOTE'
#!/bin/bash
set -euo pipefail
systemctl disable --now hundred-artisans-audit-anchor.timer 2>/dev/null || true
rm -f /etc/systemd/system/hundred-artisans-audit-anchor.service \
      /etc/systemd/system/hundred-artisans-audit-anchor.timer \
      /usr/local/sbin/hundred-artisans-audit-anchor.py \
      /etc/hundred-artisans-audit-anchor.env
systemctl daemon-reload
echo AUDIT_ANCHOR_TIMER_REMOVED
REMOTE
    remote_run "$WORK/uninstall.sh"
    ;;

  *)
    echo "用法: $0 [install|status|uninstall]" >&2
    exit 2
    ;;
esac
