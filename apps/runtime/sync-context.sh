#!/bin/sh
# sync-context.sh — 把网关下发的分层上下文合并进租户的 AGENTS.md 托管块。
# 由 hundred-artisans-entrypoint 在 dsh 启动前调用（`hundred-artisans-sync-context <content-file>`）。
#
# 输入：
#   参数 $1                 解码后的上下文 Markdown（临时文件）
#   DSH_AGENTS_HOME         目标目录（dsh 用户级指令链之一；缺省 $HOME/.agents）
#
# 语义：
# - 目标文件 = ${DSH_AGENTS_HOME:-$HOME/.agents}/AGENTS.md，不存在则创建。
# - 托管块标记：
#     <!-- hundred-artisans:context:begin -->
#     …网关生成的上下文…
#     <!-- hundred-artisans:context:end -->
# - 已有托管块整体替换；块外内容（用户自己的说明）原样保留。
# - 没有托管块时追加到文件末尾（非空文件前留一个空行）。
# - 标记损坏（只有 begin、只有 end、多个 begin/end、end 在 begin 之前）一律
#   退出 1（fail closed）：宁可容器不启动，也不让一个含半截托管块的指令文件被读入。
# - 正文中与标记完全相同的行会转义为 `\<marker>`，防止下一次替换把它们当成标记。
# - 原子写入：同目录临时文件 + mv；任何一步失败都清理临时文件并退出 1。
#
# POSIX sh only (dash/busybox compatible)：无数组、无 local。

log() { printf 'hundred-artisans-context: %s\n' "$*" >&2; }

BEGIN_MARKER='<!-- hundred-artisans:context:begin -->'
END_MARKER='<!-- hundred-artisans:context:end -->'

if [ "$#" -ne 1 ]; then
  log "usage: hundred-artisans-sync-context <content-file>"
  exit 1
fi
content_file="$1"
if [ ! -f "$content_file" ] || [ ! -r "$content_file" ]; then
  log "content file '$content_file' is missing or unreadable"
  exit 1
fi

agents_dir="${DSH_AGENTS_HOME:-${HOME:-}/.agents}"
if [ -z "$agents_dir" ] || [ "$agents_dir" = "/.agents" ]; then
  log "DSH_AGENTS_HOME and HOME are both unset"
  exit 1
fi
target="$agents_dir/AGENTS.md"

if ! mkdir -p "$agents_dir"; then
  log "cannot create $agents_dir"
  exit 1
fi

# 正文里恰好等于标记的行先转义，避免污染下一次的块替换。
escaped_file="$content_file.escaped.$$"
if ! awk -v b="$BEGIN_MARKER" -v e="$END_MARKER" '{
  if ($0 == b || $0 == e) print "\\" $0; else print
}' "$content_file" > "$escaped_file"; then
  rm -f "$escaped_file" 2>/dev/null || true
  log "cannot read content file"
  exit 1
fi

tmp="$target.tmp.$$"
cleanup_tmp() {
  rm -f "$tmp" "$escaped_file" 2>/dev/null || true
}
trap cleanup_tmp EXIT HUP INT TERM

if [ -e "$target" ]; then
  # 校验标记状态：无块 → append；恰好一对且顺序正确 → replace；其余 → 损坏。
  mode=$(awk -v b="$BEGIN_MARKER" -v e="$END_MARKER" '
    $0 == b { bc++; bl = NR }
    $0 == e { ec++; el = NR }
    END {
      if (bc == 0 && ec == 0) { print "append"; exit 0 }
      if (bc == 1 && ec == 1 && bl < el) { print "replace"; exit 0 }
      print "corrupt"
    }' "$target") || {
    log "cannot read $target"
    exit 1
  }
else
  mode="append"
fi

case "$mode" in
  append)
    if [ -e "$target" ] && [ -s "$target" ]; then
      # 保留原文件；块与用户内容之间留一个空行。
      { cat "$target" || exit 1; printf '\n'; } > "$tmp" || {
        log "cannot write $tmp"
        exit 1
      }
    else
      : > "$tmp" || {
        log "cannot write $tmp"
        exit 1
      }
    fi
    {
      printf '%s\n' "$BEGIN_MARKER"
      cat "$escaped_file" || exit 1
      printf '%s\n' "$END_MARKER"
    } >> "$tmp" || {
      log "cannot write $tmp"
      exit 1
    }
    ;;
  replace)
    awk -v b="$BEGIN_MARKER" -v e="$END_MARKER" -v cf="$escaped_file" '
      $0 == b {
        print
        while ((getline line < cf) > 0) print line
        close(cf)
        skipping = 1
        next
      }
      skipping && $0 == e { print; skipping = 0; next }
      skipping { next }
      { print }
    ' "$target" > "$tmp" || {
      log "cannot rewrite $target"
      exit 1
    }
    ;;
  *)
    log "$target has a corrupt hundred-artisans context block (markers missing, duplicated, or out of order); fix the file or remove the block and restart"
    exit 1
    ;;
esac

if ! chmod 644 "$tmp" 2>/dev/null; then
  : # 权限收紧失败不致命，回落默认 umask。
fi

if ! mv "$tmp" "$target"; then
  log "cannot move $tmp -> $target"
  exit 1
fi

log "managed context block written to $target"
exit 0
