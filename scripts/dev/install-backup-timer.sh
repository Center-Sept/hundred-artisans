#!/usr/bin/env bash
# install-backup-timer.sh —— 在 dev 宿主机上安装 / 卸载 hundred-artisans 备份 systemd timer
#
# 用法（从 Mac）：
#   scripts/dev/install-backup-timer.sh            # 安装并立即启用
#   scripts/dev/install-backup-timer.sh status     # 查看 timer 与最近备份
#   scripts/dev/install-backup-timer.sh uninstall  # 停用并删除 unit/脚本
#
# 安装内容：
#   /usr/local/sbin/hundred-artisans-backup.sh           （backup.sh 的原样副本，755）
#   hundred-artisans-backup.service/.timer               每 4 小时（00/4:17，随机延迟 ≤120s）备份 DB
#   hundred-artisans-backup-homes.service/.timer         每天 03:42 备份 DB + home 卷
#
# 环境变量：HOST（默认 198.51.100.10）、SUBDIR、DEPLOY_TOOLS_DIR、JUMP_PUT_BIN、JUMP_RUN_BIN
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
    # jump-sftp-put 保留本地 basename；先重命名副本，远端才落在 hundred-artisans-backup.sh
    cp "$ROOT/scripts/dev/backup.sh" "$WORK/hundred-artisans-backup.sh"
    "$JUMP_PUT_BIN" "$HOST" "$SUBDIR" "$WORK/hundred-artisans-backup.sh" >/dev/null
    cat > "$WORK/install.sh" <<'REMOTE'
#!/bin/bash
set -euo pipefail
SRC="/tmp/hundred-artisans/hundred-artisans-backup.sh"
[ -f "$SRC" ] || { echo "FAIL: 上传的 backup.sh 不在 $SRC" >&2; exit 1; }

install -m 755 "$SRC" /usr/local/sbin/hundred-artisans-backup.sh

cat > /etc/systemd/system/hundred-artisans-backup.service <<'UNIT'
[Unit]
Description=hundred-artisans plan-02 SQLite backup
# 34.192 的 dockerd 为手工启动（/usr/local/bin/dockerd，无 docker.service），
# 不能依赖 docker.service；docker 不可用时 backup.sh 自身会失败退出。

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/hundred-artisans-backup.sh --scheduled
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
UNIT

cat > /etc/systemd/system/hundred-artisans-backup.timer <<'UNIT'
[Unit]
Description=hundred-artisans plan-02 SQLite backup every 4 hours

[Timer]
OnCalendar=*-*-* 00/4:17:00
RandomizedDelaySec=120
Persistent=true

[Install]
WantedBy=timers.target
UNIT

cat > /etc/systemd/system/hundred-artisans-backup-homes.service <<'UNIT'
[Unit]
Description=hundred-artisans plan-02 daily backup with user home volumes
# 同上：本机没有 docker.service。

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/hundred-artisans-backup.sh --with-homes --scheduled
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
UNIT

cat > /etc/systemd/system/hundred-artisans-backup-homes.timer <<'UNIT'
[Unit]
Description=hundred-artisans plan-02 daily backup with home volumes (03:42)

[Timer]
OnCalendar=*-*-* 03:42:00
RandomizedDelaySec=120
Persistent=true

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable --now hundred-artisans-backup.timer hundred-artisans-backup-homes.timer
systemctl list-timers 'hundred-artisans-backup*' --no-pager || true
echo BACKUP_TIMER_OK
REMOTE
    remote_run "$WORK/install.sh"
    ;;

  status)
    cat > "$WORK/status.sh" <<'REMOTE'
#!/bin/bash
set -uo pipefail
systemctl list-timers 'hundred-artisans-backup*' --no-pager || true
echo "--- 最近一次 service 结果 ---"
systemctl status hundred-artisans-backup.service --no-pager -n 5 2>/dev/null | head -12 || true
echo "--- backup --check ---"
/usr/local/sbin/hundred-artisans-backup.sh --check || true
echo "--- 最近备份 ---"
/usr/local/sbin/hundred-artisans-backup.sh --list | tail -5
REMOTE
    remote_run "$WORK/status.sh"
    ;;

  uninstall)
    cat > "$WORK/uninstall.sh" <<'REMOTE'
#!/bin/bash
set -euo pipefail
systemctl disable --now hundred-artisans-backup.timer hundred-artisans-backup-homes.timer 2>/dev/null || true
rm -f /etc/systemd/system/hundred-artisans-backup.service /etc/systemd/system/hundred-artisans-backup.timer \
      /etc/systemd/system/hundred-artisans-backup-homes.service /etc/systemd/system/hundred-artisans-backup-homes.timer \
      /usr/local/sbin/hundred-artisans-backup.sh
systemctl daemon-reload
echo BACKUP_TIMER_REMOVED
REMOTE
    remote_run "$WORK/uninstall.sh"
    ;;

  *)
    echo "用法: $0 [install|status|uninstall]" >&2
    exit 2
    ;;
esac
