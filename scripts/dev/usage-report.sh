#!/usr/bin/env bash
# usage-report.sh —— hundred-artisans 试点使用观测（聚合口径，不输出对话内容）
#
# 在目标宿主机（34.192）上执行，只读 gateway SQLite 与租户 home 卷：
#   - 用户/登录覆盖/按天活跃（login_sessions，最近 N 天）
#   - 会话数、turn/step、工具调用与错误、压缩、审批结果（事件流）
#   - token 用量（session projcache 的 tokenUsage.totals）
#
# 隐私口径：
#   - 默认只输出计数与工具名；**不输出**会话标题、用户输入、模型输出、任何凭据。
#   - 工具错误原文默认不打印；需要排查工具可用性时加 `--errors N` 打印前 N 条
#     （单行、截断 120 字符，取自 tool/result 的 isError 文本，不含会话正文）。
#
# 从 Mac 上直接执行（脚本会经跳板机把自己推到 198.51.100.10 上用 sudo 跑）：
#   scripts/dev/usage-report.sh --days 7
# 也可以手动推到宿主机执行：
#   scripts/deploy/tools/jump-run 198.51.100.10 --sudo hundred-artisans/scripts/dev/usage-report.sh
# 直接登录到宿主机时：bash usage-report.sh [--days N] [--errors N]
#
# 可覆盖的环境变量：
#   TD_GATEWAY_CONTAINER  gateway 容器名（默认 hundred-artisans-plan02-gateway）
#   TD_DB_PATH            SQLite 路径（默认 /data/hundred-artisans.db）
#   TD_RUNTIME_IMAGE      runtime 镜像（默认从 gateway 容器 env RUNTIME_IMAGE 读取）
#   TD_VOLUMES_ROOT       home 卷根目录（默认 /home/deploy/docker/data/volumes）
#
# 参数：
#   --days N     统计窗口，默认 7；0 表示全部历史
#   --errors N   打印前 N 条工具错误摘录（默认 0）
set -uo pipefail
umask 077   # 报告含租户错误摘录，只允许属主读写

DAYS="${TD_DAYS:-7}"
ERR_SAMPLES="${TD_ERR_SAMPLES:-0}"
while [ $# -gt 0 ]; do
  case "$1" in
    --days) DAYS="${2:?--days 需要数值}"; shift 2 ;;
    --errors) ERR_SAMPLES="${2:?--errors 需要数值}"; shift 2 ;;
    -h|--help) sed -n '2,/^set -uo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done
case "$DAYS" in ''|*[!0-9]*) echo "--days 必须是整数" >&2; exit 1 ;; esac
case "$ERR_SAMPLES" in ''|*[!0-9]*) echo "--errors 必须是整数" >&2; exit 1 ;; esac

# 非 Linux（例如 Mac 上，哪怕装了 Docker Desktop 也不是目标宿主机）时，经跳板机把本脚本
# 连同参数推到 dev 宿主机执行。jump-run 不转发命令行参数，因此用环境变量把参数带过去。
# 需要在本机直接执行（例如已 ssh 到某台 Linux 机器）时设 TD_LOCAL=1。
if [ "${TD_LOCAL:-}" != "1" ] && [ "$(uname -s)" != "Linux" ]; then
  ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  JUMP_RUN="${JUMP_RUN_BIN:-$ROOT/../scripts/deploy/tools/jump-run}"
  if [ ! -x "$JUMP_RUN" ]; then
    echo "本机不是 Linux，也找不到 jump-run（$JUMP_RUN）；请把脚本拷到 dev 宿主机执行。" >&2
    exit 2
  fi
  HOST="${TD_HOST:-198.51.100.10}"
  prelude() {
    printf 'export TD_DAYS=%q TD_ERR_SAMPLES=%q\n' "$DAYS" "$ERR_SAMPLES"
    if [ -n "${TD_GATEWAY_CONTAINER:-}" ]; then printf 'export TD_GATEWAY_CONTAINER=%q\n' "$TD_GATEWAY_CONTAINER"; fi
    if [ -n "${TD_DB_PATH:-}" ]; then printf 'export TD_DB_PATH=%q\n' "$TD_DB_PATH"; fi
    if [ -n "${TD_RUNTIME_IMAGE:-}" ]; then printf 'export TD_RUNTIME_IMAGE=%q\n' "$TD_RUNTIME_IMAGE"; fi
    if [ -n "${TD_VOLUMES_ROOT:-}" ]; then printf 'export TD_VOLUMES_ROOT=%q\n' "$TD_VOLUMES_ROOT"; fi
    cat "${BASH_SOURCE[0]}"
  }
  prelude | "$JUMP_RUN" "$HOST" --sudo -
  exit $?
fi

GW="${TD_GATEWAY_CONTAINER:-hundred-artisans-plan02-gateway}"
DB_PATH="${TD_DB_PATH:-/data/hundred-artisans.db}"
VOLUMES="${TD_VOLUMES_ROOT:-/home/deploy/docker/data/volumes}"

if ! command -v docker >/dev/null 2>&1; then
  echo "本脚本要在 dev 宿主机上跑（需要 docker）。见文件头注释。" >&2
  exit 2
fi
if ! docker inspect "$GW" >/dev/null 2>&1; then
  echo "找不到容器 ${GW}（可用 TD_GATEWAY_CONTAINER 指定）" >&2
  exit 2
fi

IMG="${TD_RUNTIME_IMAGE:-}"
if [ -z "$IMG" ]; then
  IMG="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$GW" 2>/dev/null \
    | sed -n 's/^RUNTIME_IMAGE=//p' | head -1)"
fi
IMG="${IMG:-hundred-artisans-runtime:0.2.2-rc.5}"

CUTOFF_MS=$(( $(date +%s) * 1000 - DAYS * 86400000 ))
[ "$DAYS" = "0" ] && CUTOFF_MS=0

echo "=== hundred-artisans 使用观测（聚合口径，无对话内容） ==="
if [ "$DAYS" = "0" ]; then WINDOW="全部历史"; else WINDOW="最近 ${DAYS} 天"; fi
echo "生成时间: $(date '+%F %T')    窗口: ${WINDOW}"
echo "gateway=$GW  runtime=$IMG  volumes=$VOLUMES"
echo

# ---------------------------------------------------------------------------
# 1) 用户与登录（gateway SQLite，只读）
# ---------------------------------------------------------------------------
echo "--- 用户与登录 ---"
docker exec -i -w /app "$GW" env DB_PATH="$DB_PATH" DAYS="$DAYS" node - <<'JS'
const Database = require('better-sqlite3')
const db = new Database(process.env.DB_PATH, { readonly: true })
const days = Number(process.env.DAYS || 7)
const now = new Date()
const cutoff = days === 0 ? '0000-00-00' : new Date(now.getTime() - days * 864e5).toISOString()
const today = now.toISOString().slice(0, 10)

const users = db.prepare(
  "select count(*) as total, sum(case when status='active' then 1 else 0 end) as active from users",
).get()
const byRole = db.prepare(
  `select r.name role, count(*) n from users u join roles r on r.id = u.role_id
   where u.status = 'active' group by r.name order by n desc, r.name`,
).all()
const coverage = db.prepare(
  `select count(*) as active,
          sum(case when exists (select 1 from login_sessions ls where ls.user_id = u.id) then 1 else 0 end) as ever_logged
   from users u where u.status = 'active'`,
).get()
const windowLogged = db.prepare(
  `select count(distinct user_id) as users from login_sessions where last_seen_at >= ?`,
).get(cutoff)
const perDayStmt = `select substr(last_seen_at, 1, 10) day, count(distinct user_id) users
   from login_sessions where last_seen_at >= ? group by day order by day`
const perDay = db.prepare(perDayStmt).all(cutoff)
// 「最近 7 天」是固定 7 天的趋势口径：不随 --days 收窄，也不在 --days 更大或 0 时扩展。
const trendCutoff = new Date(now.getTime() - 7 * 864e5).toISOString()
const trendPerDay = days === 7 ? perDay : db.prepare(perDayStmt).all(trendCutoff)

console.log(`用户: ${users.total} 个（active ${users.active ?? 0}）`)
console.log('角色分布: ' + (byRole.map((r) => `${r.role}×${r.n}`).join('，') || '-'))
console.log(
  `登录覆盖: ${coverage.ever_logged ?? 0}/${coverage.active ?? 0} 个 active 用户登录过（全历史）；` +
    `窗口内登录 ${windowLogged.users ?? 0} 人`,
)
if (perDay.length > 0) {
  const avg = perDay.reduce((s, r) => s + r.users, 0) / perDay.length
  console.log(
    `按天活跃（近似，login_sessions.last_seen_at）: 均值 ${avg.toFixed(1)} 人/天；` +
      `今日 ${perDay.find((r) => r.day === today)?.users ?? 0} 人`,
  )
} else {
  console.log('按天活跃: 窗口内无登录记录（login_sessions 只在登录时写 last_seen_at）')
}
if (trendPerDay.length > 0) {
  console.log(
    '最近 7 天: ' + trendPerDay.slice(-7).map((r) => `${r.day.slice(5)} ${r.users}人`).join('，'),
  )
}
JS
echo

# ---------------------------------------------------------------------------
# 2) 会话事件流 + 3) token（租户 home 卷，只读挂载）
# ---------------------------------------------------------------------------
echo "--- 会话 / 工具 / 压缩 / 审批 ---"
docker run --rm -i --user 0 -v "$VOLUMES:/volumes:ro" \
  -e CUTOFF_MS="$CUTOFF_MS" -e ERR_SAMPLES="$ERR_SAMPLES" \
  --entrypoint node "$IMG" - <<'JS'
const fs = require('fs')
const zlib = require('zlib')

const base = process.env.TD_VOL_BASE || '/volumes'   // TD_VOL_BASE 仅测试用；容器内固定 /volumes
const cutoff = Number(process.env.CUTOFF_MS || 0)
const errSamples = Number(process.env.ERR_SAMPLES || 0)
// 输入来自租户 home 卷（攻击者可写）：所有读取都设上界，避免超大文件/高压缩比
// 数据把采集脚本或宿主机内存拖垮。
const MAX_SESSION_BYTES = 10 * 1024 * 1024   // 压缩后 >10MB 的会话直接跳过
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024    // 解压输出硬上限
const MAX_LINES = 200000                     // 单会话最多解析行数
const MAX_JSON_BYTES = 5 * 1024 * 1024       // projcache 单文件上限
const val = (x) => (x && typeof x === 'object' && 'val' in x ? x.val : x)
const num = (x) => Number(x || 0)

const vols = fs
  .readdirSync(base)
  .filter((n) => /^hundred-artisans-home-\d+$/.test(n))
  .sort((a, b) => Number(a.split('-').pop()) - Number(b.split('-').pop()))
const userOf = (v) => v.replace('hundred-artisans-home-', 'u')

const toolCounts = {}
const errTexts = []
let totalCalls = 0, totalErr = 0, totalComp = 0, totalCompErr = 0
let totalAsked = 0, totalDecided = 0
const outcomes = {}
let sessions = 0, abandoned = 0, turns = 0, steps = 0
// 窗口内有事件的会话（含 0 turn 的空会话）：token 段据此判断老会话是否仍在续聊。
const activeSessionKeys = new Set()

// 先读 projcache 建立 session -> createdAt 映射（token 段也用；缺 projcache 的会话
// 回退到会话首行 `session` 事件的 createdAt，再回退到事件文件 mtime）。
const createdAtBySession = {}
for (const v of vols) {
  const dir = `${base}/${v}/_data/.dsh/storages/session_projcache/sessions`
  if (!fs.existsSync(dir)) continue
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const fp = `${dir}/${f}`
    try { if (fs.statSync(fp).size > MAX_JSON_BYTES) continue } catch { continue }
    let j
    try { j = JSON.parse(fs.readFileSync(fp, 'utf8')) } catch { continue }
    const createdAt = Number((j.record || {}).identity?.createdAt || 0)
    if (createdAt > 0) createdAtBySession[`${v}/${f.slice(0, -5)}`] = createdAt
  }
}

// 事件流按事件时间（o.time，毫秒）过滤：dsh 会话可跨天续聊，按会话创建时间过滤会把
// 「今天还在用」的老会话整段漏掉。工作区目录也不止 --home-dsh-workspace--（如
// --home-dsh-workspace-enterprise--），全部扫描。错误摘录先对疑似凭据打码。
const inWindow = (o) => cutoff === 0 || Number(o.time || 0) >= cutoff
const maskSecrets = (s) => {
  let out = String(s)
  // PEM 私钥/证书块整体抹掉（先处理，后续空白归一化会破坏 BEGIN/END 边界）。
  out = out.replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, '[REDACTED PEM]')
  // Authorization / Cookie 头：整行值都抹掉，不试图猜 token 形状。
  out = out.replace(/\b(authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n]+/gi, '$1: ***')
  // key=value / key: value（含引号包裹与常见变体）。
  out = out.replace(
    /((?:password|passwd|pwd|token|secret|client[_-]?secret|private[_-]?key|session[_-]?token|refresh[_-]?token|auth[_-]?token|authorization|api[_-]?key|access[_-]?key|secret[_-]?key|db[_-]?pass(?:word)?)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,'"]+)/gi,
    '$1***',
  )
  // URL userinfo 与敏感查询参数。
  out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@')
  out = out.replace(
    /([?&](?:token|access_token|refresh_token|api[_-]?key|key|secret|password|passwd|signature|sig)=)[^&#\s]+/gi,
    '$1***',
  )
  // Bearer / Basic 与常见平台令牌前缀、JWT。
  out = out.replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***')
  out = out.replace(
    /\b(gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|(?:sk|rk)-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,})\b/g,
    '***',
  )
  out = out.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '***')
  return out
}

for (const v of vols) {
  const sessRoot = `${base}/${v}/_data/.dsh/sessions`
  if (!fs.existsSync(sessRoot)) continue
  const wsDirs = fs.readdirSync(sessRoot).filter((n) => n.startsWith('--home-dsh-workspace'))
  for (const ws of wsDirs) {
    const sessionsDir = `${sessRoot}/${ws}`
    let sids = []
    try { sids = fs.readdirSync(sessionsDir) } catch { continue }
    for (const s of sids) {
      const p = `${sessionsDir}/${s}/session.v4.jsonl.zstd`
      if (!fs.existsSync(p)) continue
      let fileStat
      try { fileStat = fs.statSync(p) } catch { continue }
      if (fileStat.size > MAX_SESSION_BYTES) {
        // 事件无法解析时退化为按事件文件 mtime 判断（projcache 的 mtime 会被租户启停刷写，不可用）。
        if (cutoff > 0 && fileStat.mtimeMs >= cutoff) activeSessionKeys.add(`${v}/${s}`)
        console.log(`${userOf(v)} ${s.slice(8, 16)} oversized-skip（压缩后 >10MB，跳过）`)
        continue
      }
      let lines
      try {
        lines = zlib
          .zstdDecompressSync(fs.readFileSync(p), { maxOutputLength: MAX_OUTPUT_BYTES })
          .toString('utf8').split('\n').filter(Boolean)
      } catch {
        console.log(`${userOf(v)} ${s.slice(8, 16)} decompress-error（跳过）`)
        continue
      }
      const parsed = []
      let headerCreatedAt = 0
      for (const l of lines.slice(0, MAX_LINES)) {
        let o
        try { o = JSON.parse(l) } catch { continue }
        if (o.type === 'session' && o.createdAt) headerCreatedAt = Number(o.createdAt)
        parsed.push(o)
      }
      if (cutoff > 0 && !parsed.some(inWindow)) continue   // 窗口内没有任何事件
      if (cutoff > 0) activeSessionKeys.add(`${v}/${s}`)   // 窗口内有事件（含空会话）
      const createdAt = createdAtBySession[`${v}/${s}`] || headerCreatedAt || fileStat.mtimeMs
      let t = 0, st = 0, calls = 0, errs = 0, comp = 0, compErr = 0, asked = 0, decided = 0
      let mode = ''
      // sandbox/mode 通常只在会话开始时写一次；窗口内续聊的老会话沿用会话内的值。
      for (const o of parsed) {
        if (o.type === 'sandbox/mode' && o.data && o.data.mode) mode = o.data.mode
      }
      for (const o of parsed) {
        if (!inWindow(o)) continue
        const d = o.data || {}
        if (o.type === 'turn/start') t++
        else if (o.type === 'step/start') st++
        else if (o.type === 'tool/call') { calls++; toolCounts[d.name || '?'] = (toolCounts[d.name || '?'] || 0) + 1 }
        else if (o.type === 'tool/result') {
          if (d.message && d.message.isError) {
            errs++
            if (errTexts.length < 200) {
              const txt = maskSecrets(
                (d.message.content || []).map((c) => c.text || '').join(' ')
                  .replace(/\s+/g, ' ').trim(),
              ).slice(0, 120)
              if (txt) errTexts.push(txt)
            }
          }
        } else if (o.type === 'approval/asked') asked++
        else if (o.type === 'approval/decided') {
          decided++
          const k = d.outcome || '?'
          outcomes[k] = (outcomes[k] || 0) + 1
        } else if (o.type === 'sandbox/mode') mode = d.mode || mode
        else if (o.type === 'compaction/end') { comp++; if (d.error) compErr++ }
      }
      if (t === 0) { abandoned++; continue }
      sessions++
      turns += t; steps += st; totalCalls += calls; totalErr += errs
      totalComp += comp; totalCompErr += compErr; totalAsked += asked; totalDecided += decided
      const cont = cutoff > 0 && createdAt < cutoff ? '（窗口内续聊）' : ''
      console.log(
        `[${userOf(v)} ${s.slice(8, 16)}] turns=${t} steps=${st} tools=${calls} toolErr=${errs} ` +
          `compactions=${comp}${compErr ? `(err ${compErr})` : ''} approvals=${asked}/${decided} ` +
          `mode=${mode || '?'}${cont}`,
      )
    }
  }
}

console.log('')
if (sessions === 0) {
  // 零 turn 日也要暴露空会话数：登录后打开了会话但没产生 turn，与「完全没人来」是
  // 不同信号（UR-1214-01）。
  console.log(
    abandoned > 0
      ? `窗口内没有产生 turn 的会话（另有 ${abandoned} 个空会话：窗口内有事件但 0 turn）。`
      : '窗口内没有产生 turn 的会话。',
  )
} else {
  const pct = ((totalErr / Math.max(1, totalCalls)) * 100).toFixed(1)
  console.log(
    `会话: ${sessions} 个有对话（另有 ${abandoned} 个空会话）；turns=${turns} steps=${steps}` +
      '（窗口内事件口径；续聊会话只计窗口内事件）',
  )
  console.log(`工具: calls=${totalCalls} errors=${totalErr}（${pct}%）`)
  console.log(
    'Top 工具: ' +
      Object.entries(toolCounts).sort((a, b) => b[1] - a[1]).slice(0, 10)
        .map(([k, n]) => `${k}×${n}`).join('，'),
  )
  console.log(`压缩: ${totalComp}（失败 ${totalCompErr}）；审批: asked=${totalAsked} decided=${totalDecided}`)
  console.log('审批结果: ' + (Object.entries(outcomes).map(([k, n]) => `${k}×${n}`).join('，') || '-'))
  if (errSamples > 0 && errTexts.length > 0) {
    console.log(`\n工具错误摘录（前 ${Math.min(errSamples, errTexts.length)} 条，截断 120 字符）:`)
    for (const t of errTexts.slice(0, errSamples)) console.log(`  ${t}`)
  }
}

// ---- token（projcache）----
console.log('')
console.log('--- token（projcache tokenUsage.totals，按会话） ---')
let sum = { input: 0, cache: 0, output: 0, sessions: 0 }
let staleRows = 0
const tokenRows = []
for (const v of vols) {
  const dir = `${base}/${v}/_data/.dsh/storages/session_projcache/sessions`
  if (!fs.existsSync(dir)) continue
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const fp = `${dir}/${f}`
    let st
    try { st = fs.statSync(fp) } catch { continue }
    if (st.size > MAX_JSON_BYTES) continue
    let j
    try { j = JSON.parse(fs.readFileSync(fp, 'utf8')) } catch { continue }
    const rec = j.record || {}
    const id = rec.identity || {}
    const createdAt = Number(id.createdAt || 0)
    // 老会话只有在窗口内仍有事件（续聊）时才计入：projcache 的 mtime 会被租户启停时的
    // 缓存刷写更新，不能当作「还在用」的证据。
    if (cutoff > 0 && createdAt < cutoff && !activeSessionKeys.has(`${v}/${f.slice(0, -5)}`)) {
      staleRows++
      continue
    }
    const totals = (val(rec.rows?.tokenUsage) || {}).totals || {}
    const row = {
      user: userOf(v),
      sid: f.slice(8, 16),
      created: createdAt ? new Date(createdAt).toISOString().slice(5, 16).replace('T', ' ') : '-',
      cumulative: cutoff > 0 && createdAt < cutoff,
      input: num(totals.uncachedInputTokens),
      cache: num(totals.cacheReadTokens),
      output: num(totals.outputTokens),
    }
    if (row.input + row.cache + row.output === 0) continue
    tokenRows.push(row)
  }
}
tokenRows.sort((a, b) => b.input + b.cache - (a.input + a.cache))
let cumulativeRows = 0
for (const r of tokenRows) {
  if (r.cumulative) cumulativeRows++
  console.log(
    `${r.created} ${r.user} ${r.sid} in=${r.input.toLocaleString()} cache=${r.cache.toLocaleString()} ` +
      `out=${r.output.toLocaleString()}${r.cumulative ? '（会话累计）' : ''}`,
  )
  sum.input += r.input; sum.cache += r.cache; sum.output += r.output; sum.sessions++
}
if (sum.sessions > 0) {
  console.log(
    `token 合计: sessions=${sum.sessions} uncachedInput=${sum.input.toLocaleString()} ` +
      `cacheRead=${sum.cache.toLocaleString()} output=${sum.output.toLocaleString()}`,
  )
  if (cumulativeRows > 0) {
    console.log(`注: ${cumulativeRows} 个「会话累计」行是窗口内仍在续聊的老会话，token 为整会话累计值，不是窗口增量。`)
  }
  if (staleRows > 0) {
    console.log(`注: ${staleRows} 个历史会话的累计值因窗口内无事件未计入（projcache 的 mtime 可能来自租户启停时的缓存刷写）。`)
  }
} else {
  console.log(
    '窗口内无 token 记录' +
      (staleRows > 0 ? `（另有 ${staleRows} 个历史会话的累计值因窗口内无事件未计入）` : '') + '。',
  )
}
JS

echo
echo "说明: 计数来自 gateway SQLite 与租户事件流；按天活跃为 login_sessions 近似口径，"
echo "      不代表真实在线。token 统计只含 projcache 汇总值，不含消息正文。"
