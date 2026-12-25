#!/bin/sh
# test-context.sh [root] — exercises sync-context.sh against a throwaway HOME.
#
# `root` is used as $HOME (and $root/.agents as DSH_AGENTS_HOME); when omitted a
# temp dir is created and removed on exit.
#
# POSIX sh only: this runs both on the host and (optionally) inside the image.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SYNC="$SCRIPT_DIR/sync-context.sh"

if [ ! -f "$SYNC" ]; then
  echo "FAIL: missing $SYNC" >&2
  exit 1
fi

if [ "$#" -gt 0 ]; then
  ROOT="$1"
  CLEANUP=0
else
  ROOT=$(mktemp -d "${TMPDIR:-/tmp}/hundred-artisans-context-test.XXXXXX")
  CLEANUP=1
fi

cleanup() {
  if [ "$CLEANUP" -eq 1 ]; then
    rm -rf "$ROOT"
  fi
}
trap cleanup EXIT HUP INT TERM

fail() {
  echo "FAIL: $*" >&2
  exit 1
}
ok() {
  echo "ok - $*"
}

BEGIN_MARKER='<!-- hundred-artisans:context:begin -->'
END_MARKER='<!-- hundred-artisans:context:end -->'

# run_sync CONTENT_FILE — runs with an isolated DSH_AGENTS_HOME, returns its status.
run_sync() {
  DSH_AGENTS_HOME="$ROOT/.agents" "$SYNC" "$1"
}

count_of() {
  grep -c -x -F "$1" "$2" 2>/dev/null || true
}

# ---- 1. fresh home: creates AGENTS.md with the managed block --------------------
rm -rf "$ROOT/.agents"
printf '# 系统上下文\n\n工作区在 ~/workspace/enterprise\n' > "$ROOT/content1.md"
run_sync "$ROOT/content1.md" || fail "fresh run failed"
AGENTS="$ROOT/.agents/AGENTS.md"
[ -f "$AGENTS" ] || fail "AGENTS.md was not created"
[ "$(count_of "$BEGIN_MARKER" "$AGENTS")" = "1" ] || fail "expected exactly one begin marker"
[ "$(count_of "$END_MARKER" "$AGENTS")" = "1" ] || fail "expected exactly one end marker"
grep -q '工作区在 ~/workspace/enterprise' "$AGENTS" || fail "content missing"
ok "fresh home: AGENTS.md created with managed block"

# ---- 2. existing user content without a block: preserved, block appended ------
rm -rf "$ROOT/.agents"
mkdir -p "$ROOT/.agents"
printf '# 我自己的说明\n\n请用中文回答。\n' > "$AGENTS"
run_sync "$ROOT/content1.md" || fail "append run failed"
grep -q '# 我自己的说明' "$AGENTS" || fail "user content was lost on append"
grep -q '请用中文回答。' "$AGENTS" || fail "user content was lost on append (2)"
grep -q '工作区在 ~/workspace/enterprise' "$AGENTS" || fail "managed content missing after append"
[ "$(count_of "$BEGIN_MARKER" "$AGENTS")" = "1" ] || fail "append produced wrong marker count"
ok "append: user content preserved and block added"

# ---- 3. replace: old block updated, content outside the block preserved -------
printf '新版上下文：先跑 nacos_list 再查配置\n' > "$ROOT/content2.md"
run_sync "$ROOT/content2.md" || fail "replace run failed"
grep -q '新版上下文' "$AGENTS" || fail "new content missing after replace"
if grep -q '工作区在 ~/workspace/enterprise' "$AGENTS"; then
  fail "old managed content was not replaced"
fi
grep -q '# 我自己的说明' "$AGENTS" || fail "content before the block was lost"
[ "$(count_of "$BEGIN_MARKER" "$AGENTS")" = "1" ] || fail "replace produced wrong marker count"
ok "replace: block updated in place, outside content preserved"

# ---- 3b. content after the block is preserved --------------------------------
printf '# 尾部说明\n' >> "$AGENTS"
run_sync "$ROOT/content1.md" || fail "replace-with-tail run failed"
grep -q '# 尾部说明' "$AGENTS" || fail "content after the block was lost"
grep -q '工作区在 ~/workspace/enterprise' "$AGENTS" || fail "content swap back failed"
if grep -q '新版上下文' "$AGENTS"; then
  fail "previous managed content leaked after swap back"
fi
ok "replace: content after the block preserved"

# ---- 4. corrupt markers fail closed and leave the file untouched --------------
printf '%s\n' "$BEGIN_MARKER" >> "$AGENTS"   # duplicate begin → corrupt
if run_sync "$ROOT/content1.md" 2>"$ROOT/err4.log"; then
  fail "duplicate begin marker must fail"
fi
grep -q 'corrupt hundred-artisans context block' "$ROOT/err4.log" || fail "corruption not reported"
rm -f "$AGENTS"
mkdir -p "$ROOT/.agents"
printf 'user note\n%s\nold body\n' "$BEGIN_MARKER" > "$AGENTS"   # begin without end
if run_sync "$ROOT/content1.md" 2>"$ROOT/err4b.log"; then
  fail "unterminated begin marker must fail"
fi
grep -q 'old body' "$AGENTS" || fail "corrupt file was modified"
ok "corrupt markers: fail closed, file untouched"

# ---- 5. marker-looking lines in content are escaped and stay stable -----------
rm -rf "$ROOT/.agents"
mkdir -p "$ROOT/.agents"
printf '前文\n%s\n中间\n%s\n后文\n' "$BEGIN_MARKER" "$END_MARKER" > "$ROOT/content3.md"
run_sync "$ROOT/content3.md" || fail "marker-content run failed"
[ "$(count_of "$BEGIN_MARKER" "$AGENTS")" = "1" ] || fail "unescaped begin marker in content"
[ "$(count_of "$END_MARKER" "$AGENTS")" = "1" ] || fail "unescaped end marker in content"
grep -q '\\<!-- hundred-artisans:context:begin -->' "$AGENTS" || fail "marker line was not escaped"
run_sync "$ROOT/content2.md" || fail "second run over escaped markers failed"
[ "$(count_of "$BEGIN_MARKER" "$AGENTS")" = "1" ] || fail "escaped markers corrupted the block"
ok "marker lines in content escaped; block stays replaceable"

# ---- 6. missing content file fails closed ------------------------------------
if run_sync "$ROOT/does-not-exist.md" 2>/dev/null; then
  fail "missing content file must fail"
fi
ok "missing content file: fail closed"

# ---- 7. DSH_AGENTS_HOME unset falls back to $HOME/.agents --------------------
rm -rf "$ROOT/.agents" "$ROOT/home-fallback"
mkdir -p "$ROOT/home-fallback"
HOME="$ROOT/home-fallback" "$SYNC" "$ROOT/content1.md" || fail "HOME fallback run failed"
[ -f "$ROOT/home-fallback/.agents/AGENTS.md" ] || fail "HOME fallback target missing"
ok "DSH_AGENTS_HOME unset: falls back to \$HOME/.agents"

# ---- 8. repeated runs are idempotent -----------------------------------------
run_sync "$ROOT/content2.md" || fail "idempotency run 1 failed"
run_sync "$ROOT/content2.md" || fail "idempotency run 2 failed"
[ "$(count_of "$BEGIN_MARKER" "$AGENTS")" = "1" ] || fail "idempotency: marker count drift"
grep -c '新版上下文' "$AGENTS" | grep -qx '1' || fail "idempotency: content duplicated"
ok "repeated runs are idempotent"

echo "all context sync tests passed"
