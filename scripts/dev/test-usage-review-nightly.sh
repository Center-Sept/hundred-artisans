#!/usr/bin/env bash
# test-usage-review-nightly.sh — 夜间复盘包装脚本的采集健壮性测试（不连 dev、不启动 claude）。
#
# 覆盖：
#   1) 首次采集为空、重试成功：最终报告为第二次内容，日志记录 retry
#   2) 两次都为空：日志记录 FAILED，保留短报告，脚本仍以 0 结束（复盘 agent 自行决定再采）
#
# 运行：bash scripts/dev/test-usage-review-nightly.sh
set -uo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SRC="$SCRIPT_DIR/usage-review-nightly.sh"
[ -f "$SRC" ] || { echo "FAIL: missing $SRC" >&2; exit 1; }

TMP_BASE="${TMPDIR:-/tmp}"; TMP_BASE="${TMP_BASE%/}"
TMP=$(mktemp -d "$TMP_BASE/test-usage-review.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok - $*"; }

# 最小仓库树：只复制包装脚本，usage-report.sh 用桩替代（按 $TMP/mode 决定输出）。
make_tree() {
  local root="$1"
  mkdir -p "$root/scripts/dev" "$root/temp/usage-review" "$TMP/home"
  cp "$SRC" "$root/scripts/dev/usage-review-nightly.sh"
  cat > "$root/scripts/dev/usage-report.sh" <<'SH'
#!/usr/bin/env bash
n=0
[ -f "$TMP/calls" ] && n=$(cat "$TMP/calls")
n=$((n + 1)); echo "$n" > "$TMP/calls"
if [ "$(cat "$TMP/mode" 2>/dev/null)" = "always-empty" ]; then
  exit 0
fi
if [ "$n" -eq 1 ]; then
  exit 0   # 首次空输出（模拟跳板机瞬断）
fi
printf '=== hundred-artisans 使用观测（测试桩） ===\n生成时间: 2026-12-10 19:07\n'
printf '%*s\n' 240 '' | tr ' ' 'x'   # 超过 MIN_REPORT_BYTES
SH
  chmod +x "$root/scripts/dev/usage-report.sh" "$root/scripts/dev/usage-review-nightly.sh"
}

run_wrapper() {
  local root="$1"
  HOME="$TMP/home" TD_REPORT_RETRY_DELAY=0 TMP="$TMP" \
    bash "$root/scripts/dev/usage-review-nightly.sh" --collect-only
}

# 1) 首次空、重试成功
R1="$TMP/root1"
make_tree "$R1"
echo retry > "$TMP/mode"
rm -f "$TMP/calls"
run_wrapper "$R1" || fail "重试成功场景应以 0 结束"
LOG1="$TMP/home/Library/Logs/hundred-artisans-usage-review/$(date +%F).log"
REPORT1="$R1/temp/usage-review/$(date +%F)-usage-report.txt"
[ -s "$REPORT1" ] || fail "重试成功后报告不应为空"
size1=$(wc -c < "$REPORT1")
[ "$size1" -ge 200 ] || fail "重试成功后报告仍过短（$size1 字节）"
grep -q 'usage-report empty/short, retrying' "$LOG1" || fail "日志缺少重试记录：$(cat "$LOG1" 2>/dev/null)"
grep -q 'report (retry)' "$LOG1" || fail "日志缺少 retry 成功记录：$(cat "$LOG1" 2>/dev/null)"
ok "首次空报告会重试并在成功后落盘"

# 2) 两次都为空
R2="$TMP/root2"
make_tree "$R2"
echo always-empty > "$TMP/mode"
rm -f "$TMP/calls"
HOME="$TMP/home" TD_REPORT_RETRY_DELAY=0 TMP="$TMP" \
  bash "$R2/scripts/dev/usage-review-nightly.sh" --collect-only || fail "空报告场景不应让包装脚本失败"
LOG2="$TMP/home/Library/Logs/hundred-artisans-usage-review/$(date +%F).log"
REPORT2="$R2/temp/usage-review/$(date +%F)-usage-report.txt"
[ -f "$REPORT2" ] || fail "空报告也应保留文件供复盘 agent 判断"
grep -q 'usage-report FAILED (empty/short)' "$LOG2" || fail "日志缺少 FAILED 记录：$(cat "$LOG2" 2>/dev/null)"
ok "两次空报告会明确记 FAILED 并保留短报告"

echo "全部通过"
