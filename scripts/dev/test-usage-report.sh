#!/usr/bin/env bash
# test-usage-report.sh — usage-report.sh 的采集口径测试（不连 dev；docker 桩 + 本机 node 执行脚本内嵌 JS）。
#
# 覆盖（UR-1211-01）：
#   1) 老会话 projcache mtime 在窗口内、但事件流窗口内无事件 → 不计入 token（租户启停会刷写 projcache）
#   2) 窗口内有事件的老会话 → 计入并标「会话累计」
#   3) 事件文件超大（无法解析）但 mtime 在窗口内 → 退化为续聊，计入
#   4) --days 1 时「最近 7 天」趋势仍覆盖 7 天
#   5) token 段标题出现在会话摘要之后
#   6) 零事件窗口只列「未计入」提示，不出现累计行
#   7) 零 turn 但有窗口内事件（空会话）→ 摘要行给出空会话数（UR-1214-01）
#   8)「最近 7 天」固定 7 天窗口：--days 30 / --days 0 也不把更早的登录列进趋势
#
# 依赖：node ≥ 22.15（zlib zstd）、apps/gateway/node_modules/better-sqlite3。
# 运行：bash scripts/dev/test-usage-report.sh
set -uo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
SRC="$SCRIPT_DIR/usage-report.sh"
[ -f "$SRC" ] || { echo "FAIL: missing $SRC" >&2; exit 1; }

command -v node >/dev/null 2>&1 || { echo "FAIL: node not found" >&2; exit 1; }
node -e "process.exit(typeof require('zlib').zstdCompressSync === 'function' ? 0 : 1)" 2>/dev/null \
  || { echo "FAIL: node >= 22.15 required (zlib zstd)" >&2; exit 1; }
[ -d "$ROOT/apps/gateway/node_modules/better-sqlite3" ] \
  || { echo "FAIL: better-sqlite3 not installed (run pnpm install in apps/gateway)" >&2; exit 1; }

TMP=$(mktemp -d "${TMPDIR:-/tmp}/test-usage-report.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok - $*"; }

# docker 桩：inspect 成功；exec/run 把内嵌 JS 交给本机 node 执行（按脚本传参补齐环境变量）。
STUB="$TMP/bin"; mkdir -p "$STUB"
cat > "$STUB/docker" <<SH
#!/usr/bin/env bash
case "\${1:-}" in
  inspect) exit 0 ;;
  exec)
    days=""
    for a in "\$@"; do case "\$a" in DAYS=*) days="\${a#DAYS=}" ;; esac; done
    NODE_PATH="$ROOT/apps/gateway/node_modules" DB_PATH="$TMP/db.sqlite" DAYS="\$days" exec node -
    ;;
  run)
    cutoff=""; errs=""
    for a in "\$@"; do
      case "\$a" in
        CUTOFF_MS=*) cutoff="\${a#CUTOFF_MS=}" ;;
        ERR_SAMPLES=*) errs="\${a#ERR_SAMPLES=}" ;;
      esac
    done
    CUTOFF_MS="\$cutoff" ERR_SAMPLES="\$errs" TD_VOL_BASE="\${TD_STUB_VOLS:-}" exec node -
    ;;
  *) exit 1 ;;
esac
SH
chmod +x "$STUB/docker"

# fixtures：login DB + 三个会话（stale / 续聊 / 新会话）+ 一个超大事件文件会话。
NODE_PATH="$ROOT/apps/gateway/node_modules" node - "$TMP" <<'JS' || exit 1
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const Database = require('better-sqlite3')

const tmp = process.argv[2]
const now = Date.now()
const DAY = 864e5
const old = now - 3 * DAY      // 3 天前
const old10 = now - 10 * DAY   // 10 天前（超出「最近 7 天」趋势窗口）
const recent = now - 3600e3    // 1 小时前

const db = new Database(path.join(tmp, 'db.sqlite'))
db.exec(`
create table roles(id integer primary key, name text);
create table users(id integer primary key, status text, role_id integer);
create table login_sessions(user_id integer, last_seen_at text);
`)
db.prepare('insert into roles(id, name) values (1, ?)').run('开发')
db.prepare('insert into users(id, status, role_id) values (1, ?, 1)').run('active')
// 只有 3 天前一次登录：--days 1 的窗口内没有登录，但「最近 7 天」应能看到。
db.prepare('insert into login_sessions(user_id, last_seen_at) values (1, ?)').run(new Date(old).toISOString())
// 10 天前的登录只在 --days ≥ 10 的窗口里，绝不应出现在「最近 7 天」趋势中。
db.prepare('insert into login_sessions(user_id, last_seen_at) values (1, ?)').run(new Date(old10).toISOString())
db.close()

function writeSession(vols, sid, createdAt, eventTimes, totals) {
  const vol = path.join(vols, 'hundred-artisans-home-8')
  const projDir = path.join(vol, '_data/.dsh/storages/session_projcache/sessions')
  const wsDir = path.join(vol, '_data/.dsh/sessions/--home-dsh-workspace--')
  fs.mkdirSync(projDir, { recursive: true })
  fs.mkdirSync(path.join(wsDir, sid), { recursive: true })
  fs.writeFileSync(path.join(projDir, `${sid}.json`), JSON.stringify({
    record: {
      identity: { createdAt },
      rows: { tokenUsage: { val: { totals } } },
    },
  }))
  const lines = [JSON.stringify({ type: 'session', time: createdAt, createdAt })]
  for (const t of eventTimes) lines.push(JSON.stringify({ type: 'turn/start', time: t, data: {} }))
  fs.writeFileSync(
    path.join(wsDir, sid, 'session.v4.jsonl.zstd'),
    zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')),
  )
}

const mixed = path.join(tmp, 'vols')
writeSession(mixed, 'session-stale-01', old, [], { uncachedInputTokens: 999, cacheReadTokens: 0, outputTokens: 9 })
writeSession(mixed, 'session-cont-002', old, [recent], { uncachedInputTokens: 1000, cacheReadTokens: 0, outputTokens: 50 })
writeSession(mixed, 'session-new-0003', recent, [recent], { uncachedInputTokens: 200, cacheReadTokens: 0, outputTokens: 10 })

// 超大事件文件（>10MB 直接跳过解析）：mtime 在窗口内 → 退化为「窗口内仍有写入」，应计入。
const bigJson = path.join(mixed, 'hundred-artisans-home-8', '_data/.dsh/storages/session_projcache/sessions/session-big-0004.json')
fs.writeFileSync(bigJson, JSON.stringify({
  record: {
    identity: { createdAt: old },
    rows: { tokenUsage: { val: { totals: { uncachedInputTokens: 300, cacheReadTokens: 0, outputTokens: 5 } } } },
  },
}))
const bigDir = path.join(mixed, 'hundred-artisans-home-8', '_data/.dsh/sessions/--home-dsh-workspace--/session-big-0004')
fs.mkdirSync(bigDir, { recursive: true })
const bigFile = path.join(bigDir, 'session.v4.jsonl.zstd')
fs.writeFileSync(bigFile, '')
fs.truncateSync(bigFile, 11 * 1024 * 1024)

// 只有 stale 会话的卷：模拟零事件窗口（今日场景）。
const staleOnly = path.join(tmp, 'vols-stale')
writeSession(staleOnly, 'session-stale-01', old, [], { uncachedInputTokens: 999, cacheReadTokens: 0, outputTokens: 9 })

// 零 turn 但有窗口内事件的卷：登录后打开了会话但未产生 turn（空会话）。
const emptyOnly = path.join(tmp, 'vols-empty')
{
  const vol = path.join(emptyOnly, 'hundred-artisans-home-8')
  const wsDir = path.join(vol, '_data/.dsh/sessions/--home-dsh-workspace--/session-empty-0005')
  fs.mkdirSync(wsDir, { recursive: true })
  const lines = [
    JSON.stringify({ type: 'session', time: recent, createdAt: recent }),
    JSON.stringify({ type: 'permission/preset', time: recent, data: { preset: 'workspace-write' } }),
    JSON.stringify({ type: 'session/end-seed', time: recent, data: {} }),
  ]
  fs.writeFileSync(
    path.join(wsDir, 'session.v4.jsonl.zstd'),
    zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')),
  )
}
JS

run_report() {
  local vols="$1" out="$2" days="${3:-1}"
  TD_LOCAL=1 TD_STUB_VOLS="$vols" PATH="$STUB:$PATH" \
    bash "$SRC" --days "$days" > "$out" 2>&1 || fail "usage-report.sh 退出码非 0（见 $out）"
}

OUT_A="$TMP/report-a.txt"
run_report "$TMP/vols" "$OUT_A"

grep -q -- '--- token（projcache' "$OUT_A" || fail "缺少 token 段标题"
grep -q '会话: 2 个有对话' "$OUT_A" || fail "会话摘要应为 2 个（续聊 + 新会话）"
grep -q 'stale-01' "$OUT_A" && fail "窗口内无事件的老会话不应出现在报告里"
grep -q 'cont-002.*（会话累计）' "$OUT_A" || fail "窗口内有事件的续聊应计入并标「会话累计」"
grep -q 'new-0003' "$OUT_A" || fail "窗口内新会话应计入 token"
grep -q 'big-0004.*（会话累计）' "$OUT_A" || fail "超大事件文件应按 mtime 退化为续聊"
grep -q 'token 合计: sessions=3' "$OUT_A" || fail "token 合计应为 3 个会话"
grep -q '1 个历史会话的累计值因窗口内无事件未计入' "$OUT_A" || fail "缺少未计入提示"
grep -q '最近 7 天: .* 1人' "$OUT_A" || fail "--days 1 时「最近 7 天」仍应覆盖 7 天"
tok_line=$(grep -n -- '--- token（projcache' "$OUT_A" | head -1 | cut -d: -f1)
sum_line=$(grep -n '会话: 2 个有对话' "$OUT_A" | head -1 | cut -d: -f1)
[ -n "$tok_line" ] && [ -n "$sum_line" ] && [ "$tok_line" -gt "$sum_line" ] \
  || fail "token 段标题应在会话摘要之后（token=$tok_line summary=$sum_line）"
ok "混合窗口：stale 排除、续聊/新会话/超大文件计入、趋势 7 天、标题顺序正确"

OUT_B="$TMP/report-b.txt"
run_report "$TMP/vols-stale" "$OUT_B"

grep -q '窗口内没有产生 turn 的会话' "$OUT_B" || fail "零事件窗口应明确「没有产生 turn 的会话」"
grep -q '（会话累计）' "$OUT_B" && fail "零事件窗口不应出现累计 token 行"
grep -q '窗口内无 token 记录' "$OUT_B" || fail "零事件窗口应输出「窗口内无 token 记录」"
grep -q '另有 1 个历史会话的累计值因窗口内无事件未计入' "$OUT_B" || fail "零事件窗口缺少未计入提示"
ok "零事件窗口：不出现累计行，只保留未计入提示"

OUT_C="$TMP/report-c.txt"
run_report "$TMP/vols-empty" "$OUT_C"

grep -q '窗口内没有产生 turn 的会话（另有 1 个空会话' "$OUT_C" \
  || fail "零 turn 窗口应给出空会话数（UR-1214-01）"
grep -q '（会话累计）' "$OUT_C" && fail "零 turn 窗口不应出现累计 token 行"
ok "零 turn 窗口：空会话数可见，且不计入有对话会话"

# 「最近 7 天」固定 7 天窗口：窗口更大的 --days 30 / 全部历史 --days 0 都不能把 10 天前的登录列进去。
old_label=$(node -e "console.log(new Date(Date.now() - 3 * 864e5).toISOString().slice(5, 10))")
old10_label=$(node -e "console.log(new Date(Date.now() - 10 * 864e5).toISOString().slice(5, 10))")

OUT_D="$TMP/report-d.txt"
run_report "$TMP/vols" "$OUT_D" 30
grep -q '最近 7 天: .*'"$old_label" "$OUT_D" || fail "--days 30 趋势应含 3 天前登录"
grep -q '最近 7 天:.*'"$old10_label" "$OUT_D" && fail "--days 30 趋势不应含 10 天前登录（超出 7 天窗口）"
ok "--days 30 时「最近 7 天」仍只覆盖 7 天"

OUT_E="$TMP/report-e.txt"
run_report "$TMP/vols" "$OUT_E" 0
grep -q '最近 7 天: .*'"$old_label" "$OUT_E" || fail "--days 0 趋势应含 3 天前登录"
grep -q '最近 7 天:.*'"$old10_label" "$OUT_E" && fail "--days 0 趋势不应含 10 天前登录（超出 7 天窗口）"
ok "--days 0 时「最近 7 天」仍只覆盖 7 天"

echo "全部通过"
