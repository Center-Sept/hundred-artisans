#!/usr/bin/env bash
# monitor-dev.sh — install / check / stop the read-only watchdog for plan-01
# (original dsh) and plan-02 tenants on 198.51.100.10.
#
#   scripts/dev/monitor-dev.sh install   # upload + start (30s sampling)
#   scripts/dev/monitor-dev.sh check     # print status and new alerts only
#   scripts/dev/monitor-dev.sh status    # print the latest snapshot summary
#   scripts/dev/monitor-dev.sh stop      # stop the watchdog (files kept)
#   scripts/dev/monitor-dev.sh uninstall # stop + remove monitor files
#
# Plan-01 is never started/stopped/restarted by the watchdog; only the three
# plan-02 control-plane containers are docker-started when they are down.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

HOST="${HOST:-198.51.100.10}"
SUBDIR="${SUBDIR:-hundred-artisans}"
REMOTE_DIR="${REMOTE_DIR:-/home/deploy/hundred-artisans-plan02/monitor}"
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

CURSOR_FILE="${MONITOR_CURSOR_FILE:-$HOME/.hundred-artisans-plan02-monitor.seq}"
WORK="$(mktemp -d)"; chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT

upload_one() { # <local> <remote-name>
  "$JUMP_PUT_BIN" "$HOST" "$SUBDIR" "$1" >/dev/null
  echo "/tmp/$SUBDIR/$(basename "$1")"
}

remote_run() { # <script> [--sudo]
  local script="$1" mode="${2:-}"
  if [ "$mode" = "--sudo" ]; then
    "$JUMP_RUN_BIN" "$HOST" --sudo "$script"
  else
    "$JUMP_RUN_BIN" "$HOST" "$script"
  fi
}

cmd="${1:-check}"

case "$cmd" in
  install)
    wpy="$(upload_one "$ROOT/scripts/dev/monitor-dev-watch.py")"
    cpy="$(upload_one "$ROOT/scripts/dev/monitor-dev-check.py")"
    # 告警送达与备份阈值走远端 monitor.env（600）；本次没传则保留远端已有配置。
    envfile=""
    if [ -n "${MONITOR_ALERT_WEBHOOK:-}${MONITOR_ALERT_CMD:-}${MONITOR_BACKUP_MAX_AGE_H:-}${MONITOR_BACKUP_DIR:-}" ]; then
      sq() { printf '%s' "$1" | sed "s/'/'\\\\''/g"; }
      {
        [ -n "${MONITOR_ALERT_WEBHOOK:-}" ] && printf "MONITOR_ALERT_WEBHOOK='%s'\n" "$(sq "$MONITOR_ALERT_WEBHOOK")"
        [ -n "${MONITOR_ALERT_CMD:-}" ] && printf "MONITOR_ALERT_CMD='%s'\n" "$(sq "$MONITOR_ALERT_CMD")"
        [ -n "${MONITOR_BACKUP_MAX_AGE_H:-}" ] && printf "MONITOR_BACKUP_MAX_AGE_H='%s'\n" "$MONITOR_BACKUP_MAX_AGE_H"
        [ -n "${MONITOR_BACKUP_DIR:-}" ] && printf "MONITOR_BACKUP_DIR='%s'\n" "$(sq "$MONITOR_BACKUP_DIR")"
        true
      } > "$WORK/monitor.env"
      envfile="$(upload_one "$WORK/monitor.env")"
    fi
    cat > "$WORK/install.sh" <<EOF
#!/bin/bash
set -euo pipefail
dir="$REMOTE_DIR"
mkdir -p "\$dir"
chmod 755 "\$dir"
install -m 755 "$wpy" "\$dir/watch.py"
install -m 755 "$cpy" "\$dir/check.py"
if [ -n "$envfile" ]; then install -m 600 "$envfile" "\$dir/monitor.env"; fi
if [ -f "\$dir/watch.pid" ]; then
  old="\$(cat "\$dir/watch.pid" 2>/dev/null || true)"
  [ -n "\$old" ] && kill "\$old" 2>/dev/null || true
  sleep 1
fi
cd "\$dir"
if [ -f "\$dir/monitor.env" ]; then set -a; . "\$dir/monitor.env"; set +a; fi
setsid nohup python3 watch.py >>"\$dir/watchdog.log" 2>&1 < /dev/null &
echo \$! > "\$dir/watch.pid"
sleep 4
echo "watchdog_pid=\$(cat "\$dir/watch.pid")"
if kill -0 "\$(cat "\$dir/watch.pid")" 2>/dev/null; then echo WATCHDOG_STARTED; else echo WATCHDOG_FAILED; tail -20 "\$dir/watchdog.log"; exit 1; fi
EOF
    remote_run "$WORK/install.sh" --sudo
    ;;

  test-alert)
    cat > "$WORK/test-alert.sh" <<EOF
#!/bin/bash
cd "$REMOTE_DIR"
if [ -f "$REMOTE_DIR/monitor.env" ]; then set -a; . "$REMOTE_DIR/monitor.env"; set +a; fi
python3 "$REMOTE_DIR/watch.py" --test-alert
EOF
    remote_run "$WORK/test-alert.sh" --sudo
    ;;

  check|status)
    cat > "$WORK/check.sh" <<EOF
#!/bin/bash
if [ ! -x "$REMOTE_DIR/check.py" ]; then echo '{"error":"monitor not installed"}'; exit 0; fi
python3 "$REMOTE_DIR/check.py"
EOF
    out="$(remote_run "$WORK/check.sh")"
    printf '%s\n' "$out" > "$WORK/remote.out"
    python3 - "$CURSOR_FILE" "$cmd" "$WORK/remote.out" <<'PY'
import json
import sys

cursor_file, mode, raw_path = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    raw = open(raw_path, encoding="utf-8").read()
except OSError:
    raw = ""
doc = None
for line in reversed(raw.splitlines()):
    line = line.strip()
    if line.startswith("{"):
        try:
            doc = json.loads(line)
            break
        except json.JSONDecodeError:
            continue
if doc is None:
    print("MONITOR_ERROR 无法解析远端监控输出")
    sys.exit(1)

now = int(doc.get("now") or 0)
hb = int(doc.get("heartbeat") or 0)
age = now - hb if hb else -1
interval = 30
stale = age < 0 or age > interval * 4

services = doc.get("services") or {}
plan01 = doc.get("plan01") or {}
tenants = doc.get("tenants") or {}
host = doc.get("host") or {}
health = doc.get("health") or {}
audit = doc.get("audit") or {}
backup = doc.get("backup") or {}
delivery = doc.get("delivery") or {}

svc = " ".join(f"{k.replace('hundred-artisans-plan02-','')}={v.get('state','?')}" for k, v in sorted(services.items()))
p01 = " ".join(f"{k.replace('hundred-artisans-','')}={v.get('state','?')}" for k, v in sorted(plan01.items()))
print(
    "MONITOR_STATUS "
    f"hb_age={age}s ts={doc.get('status_ts')} cycle={doc.get('cycle')} "
    f"plan02[{svc}] plan01[{p01}] "
    f"tenants={tenants.get('running', 0)}/{tenants.get('total', 0)}running "
    f"mem_avail={host.get('mem_available_mb')}MB load1={host.get('load1')} "
    f"disk_home={host.get('disk_home_pct')}% "
    f"backup_age={backup.get('age_hours')}h"
    + (f" delivery_error=\"{delivery.get('error')}\"" if delivery.get("error") else " ")
    + f"http[gw18100={health.get('plan02-gateway-healthz')} public18084={health.get('plan02-public-18084')} gw18090={health.get('plan01-gateway-healthz')}]"
)
counts = (audit.get("plan02") or {}).get("counts_60m") or {}
print("MONITOR_USAGE " + " ".join(f"{k}={v}" for k, v in sorted(counts.items())))
active = doc.get("active") or {}
if active:
    for key, msg in sorted(active.items()):
        print(f"ACTIVE {key} {msg}")
if stale:
    print(f"ALERT stale-{int(now)} critical watchdog 心跳停止（最后 {age}s 前）")
if mode == "status":
    sys.exit(0)

try:
    cursor = int(open(cursor_file).read().strip())
except Exception:
    cursor = 0
new_alerts = [a for a in (doc.get("alerts") or []) if int(a.get("seq", 0)) > cursor]
max_seq = max([int(a.get("seq", 0)) for a in (doc.get("alerts") or [])] + [cursor])
for alert in new_alerts:
    print(
        f"ALERT {alert.get('ts')} {alert.get('sev')} {alert.get('key')} "
        f"{alert.get('msg')}" + (" (repeat)" if alert.get("repeat") else "")
    )
with open(cursor_file, "w") as fh:
    fh.write(str(max_seq) + "\n")
if not new_alerts and not stale and not active:
    print("MONITOR_OK")
PY
    ;;

  stop)
    cat > "$WORK/stop.sh" <<EOF
#!/bin/bash
dir="$REMOTE_DIR"
if [ -f "\$dir/watch.pid" ]; then
  pid="\$(cat "\$dir/watch.pid")"
  kill "\$pid" 2>/dev/null || true
  rm -f "\$dir/watch.pid"
  echo WATCHDOG_STOPPED
else
  echo NO_WATCHDOG
fi
EOF
    remote_run "$WORK/stop.sh" --sudo
    ;;

  uninstall)
    cat > "$WORK/uninstall.sh" <<EOF
#!/bin/bash
dir="$REMOTE_DIR"
[ -f "\$dir/watch.pid" ] && kill "\$(cat "\$dir/watch.pid")" 2>/dev/null || true
rm -rf "\$dir"
echo WATCHDOG_UNINSTALLED
EOF
    remote_run "$WORK/uninstall.sh" --sudo
    ;;

  *)
    sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
