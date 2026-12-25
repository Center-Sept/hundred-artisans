#!/usr/bin/env bash
# verify-role-patch-dump.sh — 用真实 dsh 解析角色 patch（`--dump-config`）。
#
# 依赖 scripts/dev/gen-role-patches.mts 先产出 <profiles>/<profile>.yml 与 manifest.tsv。
# 对 manifest 里每个非 null profile：
#   1) dump-config 必须 exit 0（失败时 stdout+stderr 原样打印并标 FAIL，绝不静默跳过）；
#   2) stdout+stderr 必须包含 manifest.mustContain 的片段、且不包含 mustNotContain 的片段。
#
# 片段口径：必含/禁含清单以 `gen-role-patches.mts --check` 校验的**原始 YAML 文本**为准。
# dsh 的 dump-config 输出是归一化后的配置，所以这里做宽松匹配：
#   - 单行片段按标量匹配：`- id: x` 只查 id 值，`key: "value"` 只查 key/value；
#   - 多行片段先归一化（去缩进/去 `- ` 前缀/去引号），再要求各行在 dump 里**相邻**出现；
#   - 先按原始片段试，仍失败则打印片段与完整 dump 原文用于排查。
# dump 侧主要验证 rc=0 与关键标量；片段对不上时会打印完整 dump，便于人工核对归一化差异。
#
# 禁含片段额外做基线对照：完整 dump 可能包含镜像自带 dsh-base / 已禁用 preset 的插件行
# （例如 standard preset 里的 tool-bash），这不代表角色 patch 引入了它。因此禁含片段首次命中时
# 会再跑一次**不带 patch** 的 baseline dump，只在「patch 相对 baseline 新增的行」里复查；
# 只在基线里出现的命中记为 base-only（通过），新建行里的命中照常 FAIL。
# 基线自身失败（rc!=0）时无法归因，按 FAIL 处理并打印基线输出（fail closed）。
# 必含片段按完整 dump 匹配，baseline 也可能满足某些通用行；关键能力值另有
# `gen-role-patches.mts --check` 的 patch 原文断言兜底。baseline 做差按「归一化行 + 出现次数」
# 计算，是启发式；命中/失败时请结合打印出的完整 dump 判断。
#
# 每次 dump 都有超时（VERIFY_DUMP_TIMEOUT，默认 120 秒；timeout/gtimeout 可用时生效）。
# 失败时打印的 dump 原文会先脱敏 token/password/Authorization 等片段，避免日志泄露凭据。
#
# 用法：
#   scripts/dev/verify-role-patch-dump.sh [options]
#
# 选项：
#   --image IMG       容器模式使用的运行时镜像（默认 $RUNTIME_IMAGE，再退回 rc.5）
#   --dsh-bin PATH    本机模式：直接执行 dsh，不启动容器（优先于 --image）
#   --profiles DIR    patch/manifest 目录（默认 <repo>/temp/role-patches）
#   --skip-gen        跳过重新生成，直接使用 --profiles 里已有的文件
#   -h, --help        显示帮助
#
# 容器命令（与 runtime 镜像的 USER/HOME 约定一致）：
#   docker run --rm --network none -e HOME=/home/artisan \
#     -v <profiles>:/patches:ro --entrypoint dsh <image> \
#     --profile web --patch /patches/<file> --dump-config
#
# 本机命令（未显式设置 DSH_HOME 时用临时目录，避免读写操作者自己的 ~/.dsh）：
#   <dsh-bin> --profile web --patch <profiles>/<file> --dump-config
#
# 成功打印 DUMP_ALL_PASS；任一 profile 失败 exit 1。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

IMAGE="${RUNTIME_IMAGE:-hundred-artisans-runtime:0.2.2-rc.5}"
DUMP_TIMEOUT="${VERIFY_DUMP_TIMEOUT:-120}"
DSH_BIN=""
PROFILES_DIR=""
SKIP_GEN=0

usage() {
  cat <<'EOF'
verify-role-patch-dump.sh — 用真实 dsh 解析角色 patch（`--dump-config`）。

用法:
  scripts/dev/verify-role-patch-dump.sh [options]

选项:
  --image IMG       容器模式镜像（默认 $RUNTIME_IMAGE，再退回 hundred-artisans-runtime:0.2.2-rc.5）
  --dsh-bin PATH    本机模式：直接执行 dsh，不启动容器（优先于 --image）
  --profiles DIR    patch/manifest 目录（默认 <repo>/temp/role-patches）
  --skip-gen        跳过重新生成，直接使用 --profiles 里已有的文件
  -h, --help        显示本帮助

环境变量:
  RUNTIME_IMAGE        容器模式的默认镜像
  VERIFY_DUMP_TIMEOUT  每次 dump-config 的超时秒数（默认 120；timeout/gtimeout 可用时生效）

成功打印 DUMP_ALL_PASS；任一 profile 失败 exit 1。
EOF
}

die() {
  echo "verify-role-patch-dump: $*" >&2
  exit 1
}

need_value() { # <option> <value...>
  [ "$#" -ge 2 ] || die "$1 requires a value"
  [ -n "$2" ] || die "$1 requires a value"
  case "$2" in
    -*) die "$1 requires a value before option $2 (use $1=VALUE for values starting with '-')" ;;
  esac
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --image)
      need_value "$1" "${2:-}"
      IMAGE="$2"
      shift 2
      ;;
    --image=*)
      IMAGE="${1#*=}"
      [ -n "$IMAGE" ] || die "--image requires a value"
      shift
      ;;
    --dsh-bin)
      need_value "$1" "${2:-}"
      DSH_BIN="$2"
      shift 2
      ;;
    --dsh-bin=*)
      DSH_BIN="${1#*=}"
      [ -n "$DSH_BIN" ] || die "--dsh-bin requires a value"
      shift
      ;;
    --profiles)
      need_value "$1" "${2:-}"
      PROFILES_DIR="$2"
      shift 2
      ;;
    --profiles=*)
      PROFILES_DIR="${1#*=}"
      [ -n "$PROFILES_DIR" ] || die "--profiles requires a value"
      shift
      ;;
    --skip-gen)
      SKIP_GEN=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      usage >&2
      die "unknown argument: $1"
      ;;
  esac
done

if [ -n "$PROFILES_DIR" ]; then
  case "$PROFILES_DIR" in
    /*) PATCH_DIR="$PROFILES_DIR" ;;
    *) PATCH_DIR="$ROOT/$PROFILES_DIR" ;;
  esac
else
  PATCH_DIR="$ROOT/temp/role-patches"
fi

[ -n "$IMAGE" ] || die "--image must not be empty"
case "$DUMP_TIMEOUT" in
  ''|*[!0-9]*) die "VERIFY_DUMP_TIMEOUT must be a positive integer (got: $DUMP_TIMEOUT)" ;;
esac
[ "$DUMP_TIMEOUT" -gt 0 ] || die "VERIFY_DUMP_TIMEOUT must be a positive integer (got: $DUMP_TIMEOUT)"
if [ -n "$DSH_BIN" ]; then
  command -v "$DSH_BIN" >/dev/null 2>&1 || die "dsh binary not found: $DSH_BIN"
else
  command -v docker >/dev/null 2>&1 || die "docker is required unless --dsh-bin is given"
  docker info >/dev/null 2>&1 || die "docker daemon is not reachable"
  docker image inspect "$IMAGE" >/dev/null 2>&1 || die "runtime image not found: $IMAGE (build or load it first)"
fi
command -v node >/dev/null 2>&1 || die "node is required to read manifest.tsv JSON fields"

# 有 timeout/gtimeout 时包一层，避免 dsh 不认 --dump-config 或容器挂死时无限等待。
TIMEOUT_BIN=""
if command -v timeout >/dev/null 2>&1; then
  TIMEOUT_BIN="timeout"
elif command -v gtimeout >/dev/null 2>&1; then
  TIMEOUT_BIN="gtimeout"
fi
run_guarded() {
  if [ -n "$TIMEOUT_BIN" ]; then
    "$TIMEOUT_BIN" "$DUMP_TIMEOUT" "$@"
  else
    "$@"
  fi
}

WORK="$(mktemp -d)"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

# 本机模式隔离 dsh 的配置目录；显式设置 DSH_HOME/DSH_AGENTS_HOME 时尊重用户配置。
if [ -n "$DSH_BIN" ]; then
  if [ -z "${DSH_HOME:-}" ]; then
    export DSH_HOME="$WORK/dsh-home"
    mkdir -p "$DSH_HOME"
  fi
  if [ -z "${DSH_AGENTS_HOME:-}" ]; then
    export DSH_AGENTS_HOME="$WORK/dsh-agents"
    mkdir -p "$DSH_AGENTS_HOME"
  fi
fi

# 生成侧：优先根 node_modules 能解析的 tsx；否则走 pnpm 的 gateway 依赖（tsx 是其 devDependency）。
run_generator() {
  if node --import tsx -e '' >/dev/null 2>&1; then
    node --import tsx "$ROOT/scripts/dev/gen-role-patches.mts" "$@"
  elif command -v pnpm >/dev/null 2>&1; then
    ( cd "$ROOT" && pnpm --filter @hundred-artisans/gateway exec tsx "$ROOT/scripts/dev/gen-role-patches.mts" "$@" )
  else
    echo "verify-role-patch-dump: tsx unavailable (tried 'node --import tsx' and 'pnpm --filter @hundred-artisans/gateway exec tsx')" >&2
    return 1
  fi
}

if [ "$SKIP_GEN" -eq 0 ]; then
  echo "== generating role patches into $PATCH_DIR"
  run_generator --out-dir "$PATCH_DIR"
else
  echo "== skipping generation (--skip-gen); using $PATCH_DIR"
fi

MANIFEST="$PATCH_DIR/manifest.tsv"
[ -f "$MANIFEST" ] || die "manifest not found: $MANIFEST (run without --skip-gen first)"

# JSON 数组 -> NUL 分隔的原始片段，保留片段里的换行。
json_array_to_nul() { # <json>
  JSON_ARRAY="$1" node -e '
    const values = JSON.parse(process.env.JSON_ARRAY)
    for (const value of values) process.stdout.write(String(value) + "\u0000")
  '
}

# manifest 的 sha256[:16] 与 capabilitiesFingerprint 相同：sha256(utf8 YAML) 前 16 位 hex。
sha256_16() { # <file>
  node -e '
    const { createHash } = require("node:crypto")
    const { readFileSync } = require("node:fs")
    process.stdout.write(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex").slice(0, 16))
  ' "$1"
}

# 归一化：去缩进、去行尾空白、去 sequence 的 "- "、去 YAML 双引号标量、压缩冒号后空白。
normalize_dump() {
  sed -E \
    -e 's/^[[:space:]]+//' \
    -e 's/[[:space:]]+$//' \
    -e 's/^- //' \
    -e 's/: "([^"]*)"$/: \1/' \
    -e 's/:[[:space:]]+/: /' \
    -e '/^$/d'
}

flatten_newlines() { # <in> <out>
  tr '\n' '\036' < "$1" > "$2"
}

dump_has_literal() { # <flat_dump> <snippet>
  local flat
  flat="$(printf '%s' "$2" | tr '\n' '\036')"
  grep -Fq -- "$flat" "$1"
}

# 多行片段：归一化后要求各行相邻出现（用 \x1e 把行压成一条串，天然保证相邻）。
dump_has_multiline() { # <flat_normalized_dump> <snippet>
  local flat
  flat="$(printf '%s\n' "$2" | normalize_dump | tr '\n' '\036')"
  [ -n "$flat" ] || return 1
  grep -Fq -- "$flat" "$1"
}

regex_escape() {
  printf '%s' "$1" | sed -e 's/[][\\.^$*+?{}|()]/\\&/g'
}

# 单行片段按标量找：`- id: x` 只查 id 值，`key: value` 只查 key/value，其余按原文子串。
dump_has_scalar() { # <dump_file> <snippet>
  local dump="$1" snippet="$2"
  local trimmed key value escaped_key escaped_value

  trimmed="${snippet#"${snippet%%[![:space:]]*}"}"
  trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
  [ -n "$trimmed" ] || return 1

  if [ "${trimmed#- }" != "$trimmed" ]; then
    trimmed="${trimmed#- }"
  fi

  if [[ "$trimmed" =~ ^id:[[:space:]]*(.+)$ ]]; then
    key="id"
    value="${BASH_REMATCH[1]}"
  elif [[ "$trimmed" =~ ^([A-Za-z0-9_.-]+):[[:space:]]*(.*)$ ]]; then
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
  else
    grep -Fq -- "$trimmed" "$dump" && return 0
    return 1
  fi

  # 去掉 YAML 标量两端的引号（dump 可能输出带引号或不带引号）。
  value="${value%\"}"; value="${value#\"}"
  value="${value%\'}"; value="${value#\'}"

  escaped_key="$(regex_escape "$key")"
  escaped_value="$(regex_escape "$value")"
  grep -Eq "(^|[^A-Za-z0-9_.-])${escaped_key}:[[:space:]]*[\"']?${escaped_value}[\"']?([[:space:]]|$)" "$dump"
}

# 输出 exact / block / lenient / miss。
match_dump() { # <flat_raw_dump> <text_dump> <flat_normalized_dump> <snippet>
  if dump_has_literal "$1" "$4"; then
    echo "exact"
    return 0
  fi
  case "$4" in
    *$'\n'*)
      if dump_has_multiline "$3" "$4"; then
        echo "block"
        return 0
      fi
      ;;
    *)
      if dump_has_scalar "$2" "$4"; then
        echo "lenient"
        return 0
      fi
      ;;
  esac
  echo "miss"
  return 1
}

run_with_patch() { # <filename> <output_file>
  if [ -n "$DSH_BIN" ]; then
    run_guarded "$DSH_BIN" --profile web --patch "$PATCH_DIR/$1" --dump-config >"$2" 2>&1
  else
    run_guarded docker run --rm --network none \
      -e HOME=/home/artisan \
      -v "$PATCH_DIR:/patches:ro" \
      --entrypoint dsh \
      "$IMAGE" \
      --profile web --patch "/patches/$1" --dump-config >"$2" 2>&1
  fi
}

# baseline 懒加载：只有禁含片段在完整 dump 命中时才需要。
BASELINE_READY=0
BASELINE_RC=0
BASELINE_OUT="$WORK/dump-baseline.txt"
BASELINE_NORM="$WORK/dump-baseline.norm"

ensure_baseline() {
  if [ "$BASELINE_READY" -eq 1 ]; then
    return "$BASELINE_RC"
  fi
  BASELINE_READY=1
  BASELINE_RC=0
  if [ -n "$DSH_BIN" ]; then
    run_guarded "$DSH_BIN" --profile web --dump-config >"$BASELINE_OUT" 2>&1 || BASELINE_RC=$?
  else
    run_guarded docker run --rm --network none \
      -e HOME=/home/artisan \
      --entrypoint dsh \
      "$IMAGE" \
      --profile web --dump-config >"$BASELINE_OUT" 2>&1 || BASELINE_RC=$?
  fi
  if [ "$BASELINE_RC" -eq 0 ]; then
    # 归一化失败同样按基线失败处理，不能让空 delta 把禁含检查变成 fail-open。
    if ! normalize_dump < "$BASELINE_OUT" > "$BASELINE_NORM"; then
      BASELINE_RC=1
    fi
  fi
  return "$BASELINE_RC"
}

# patch 相对 baseline 新增的行（按出现次数做差，角色新增一份同样的行也会留下）。
# 用 FILENAME/ARGV[1] 而不是 NR==FNR：baseline 为空文件时 NR==FNR 会把第二个文件也当成 baseline。
make_delta() { # <baseline_norm> <with_norm> <out>
  awk 'FILENAME == ARGV[1] { base[$0] += 1; next }
       { if (base[$0] > 0) { base[$0] -= 1 } else { print } }' "$1" "$2" > "$3"
}

# 失败时仍保留 dump 原文，但先脱敏 token/password/Authorization（日志里不允许出现凭据）。
redact_secrets() {
  sed -E \
    -e 's/([?&][Tt][Oo][Kk][Ee][Nn]=)[^&[:space:]]+/\1<redacted>/g' \
    -e 's/([?&][Aa][Cc][Cc][Ee][Ss][Ss]_[Tt][Oo][Kk][Ee][Nn]=)[^&[:space:]]+/\1<redacted>/g' \
    -e 's/([?&]([Aa][Pp][Ii][_-]?[Kk][Ee][Yy]|[Pp][Aa][Ss][Ss][Ww][Oo][Rr][Dd]|[Ss][Ee][Cc][Rr][Ee][Tt])=)[^&[:space:]]+/\1<redacted>/g' \
    -e 's/([Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn]:[[:space:]]*[Bb][Ee][Aa][Rr][Ee][Rr][[:space:]]+)[^[:space:]]+/\1<redacted>/g'
}

print_dump_debug() { # <profile> <dump_file>
  echo "---- dump output for ${1} (stdout+stderr, secrets redacted) ----"
  redact_secrets < "$2"
  echo "---- end dump output for ${1} ----"
}

checked=0
failed=0
first_row=1

while IFS=$'\t' read -r profile filename sha must_contain must_not_contain || [ -n "$profile" ]; do
  if [ "$first_row" -eq 1 ]; then
    first_row=0
    # 兼容有表头/无表头两种 manifest。
    if [ "$profile" = "profile" ] && [ "$filename" = "filename" ]; then
      continue
    fi
  fi
  [ -n "$profile" ] || continue

  if [ "$filename" = "-" ]; then
    echo "SKIP ${profile} (no patch)"
    continue
  fi

  patch_file="$PATCH_DIR/$filename"
  if [ ! -s "$patch_file" ]; then
    echo "FAIL ${profile}: missing or empty patch file: $patch_file"
    failed=$((failed + 1))
    continue
  fi

  # --skip-gen 时校验 patch 与 manifest 记录的指纹一致，避免拿被改过的文件冒充已验证。
  if [ "$sha" != "-" ] && [ -n "$sha" ]; then
    actual_sha="$(sha256_16 "$patch_file")"
    if [ "$actual_sha" != "$sha" ]; then
      echo "FAIL ${profile}: patch sha256 mismatch (manifest=${sha}, actual=${actual_sha}); regenerate or update the manifest"
      failed=$((failed + 1))
      continue
    fi
  fi

  checked=$((checked + 1))
  dump_out="$WORK/dump-${profile}.txt"
  rc=0
  run_with_patch "$filename" "$dump_out" || rc=$?

  if [ "$rc" -ne 0 ]; then
    echo "FAIL ${profile}: dump-config exited rc=${rc}"
    if [ "$rc" -eq 124 ] && [ -n "$TIMEOUT_BIN" ]; then
      echo "  (timed out after ${DUMP_TIMEOUT}s via ${TIMEOUT_BIN})"
    fi
    print_dump_debug "$profile" "$dump_out"
    failed=$((failed + 1))
    continue
  fi

  norm_dump="$WORK/dump-${profile}.norm"
  flat_norm="$WORK/dump-${profile}.norm.flat"
  flat_raw="$WORK/dump-${profile}.raw.flat"
  normalize_dump < "$dump_out" > "$norm_dump"
  flatten_newlines "$norm_dump" "$flat_norm"
  flatten_newlines "$dump_out" "$flat_raw"

  profile_ok=1
  delta_ready=0
  baseline_fail_printed=0
  delta_norm="$WORK/dump-${profile}.delta"
  delta_flat="$WORK/dump-${profile}.delta.flat"

  # 该函数在 `if ... && ! prepare_delta` 里调用（errexit 被临时关闭），每一步都要显式返回失败，
  # 否则 delta 文件缺失/为空会被当成「没有新增行」，禁含检查会 fail-open。
  prepare_delta() {
    ensure_baseline || return 1
    make_delta "$BASELINE_NORM" "$norm_dump" "$delta_norm" || return 1
    flatten_newlines "$delta_norm" "$delta_flat" || return 1
    delta_ready=1
    return 0
  }

  if ! json_array_to_nul "$must_contain" > "$WORK/must.nul"; then
    echo "FAIL ${profile}: manifest mustContain is not a JSON array: $must_contain"
    failed=$((failed + 1))
    continue
  fi
  while IFS= read -r -d '' snippet; do
    kind="$(match_dump "$flat_raw" "$dump_out" "$flat_norm" "$snippet" || true)"
    printf -v preview '%q' "$snippet"
    case "$kind" in
      exact|block|lenient)
        echo "  ok ${kind}: ${profile} <- ${preview}"
        ;;
      *)
        echo "FAIL ${profile}: required fragment not found (${preview})"
        profile_ok=0
        ;;
    esac
  done < "$WORK/must.nul"

  if ! json_array_to_nul "$must_not_contain" > "$WORK/must-not.nul"; then
    echo "FAIL ${profile}: manifest mustNotContain is not a JSON array: $must_not_contain"
    failed=$((failed + 1))
    continue
  fi
  while IFS= read -r -d '' snippet; do
    printf -v preview '%q' "$snippet"
    kind="$(match_dump "$flat_raw" "$dump_out" "$flat_norm" "$snippet" || true)"
    if [ "$kind" = "miss" ]; then
      echo "  ok absent: ${profile} <- ${preview}"
      continue
    fi

    # 完整 dump 命中：只有 patch 相对 baseline 新增的行才算角色 patch 引入。
    if [ "$delta_ready" -eq 0 ] && ! prepare_delta; then
      echo "FAIL ${profile}: forbidden fragment matched (${kind}: ${preview}) and baseline dump-config failed rc=${BASELINE_RC}"
      if [ "$BASELINE_RC" -eq 124 ] && [ -n "$TIMEOUT_BIN" ]; then
        echo "  (baseline timed out after ${DUMP_TIMEOUT}s via ${TIMEOUT_BIN})"
      fi
      if [ "$baseline_fail_printed" -eq 0 ]; then
        print_dump_debug "baseline" "$BASELINE_OUT"
        baseline_fail_printed=1
      fi
      profile_ok=0
      continue
    fi
    delta_kind="$(match_dump "$delta_flat" "$delta_norm" "$delta_flat" "$snippet" || true)"
    if [ "$delta_kind" = "miss" ]; then
      echo "  ok base-only: ${profile} <- ${preview}"
    else
      echo "FAIL ${profile}: forbidden fragment introduced by patch (${delta_kind}: ${preview})"
      profile_ok=0
    fi
  done < "$WORK/must-not.nul"

  if [ "$profile_ok" -eq 1 ]; then
    echo "PASS ${profile} (sha256:${sha})"
  else
    print_dump_debug "$profile" "$dump_out"
    failed=$((failed + 1))
  fi
done < "$MANIFEST"

if [ "$checked" -eq 0 ]; then
  if [ "$failed" -gt 0 ]; then
    echo "DUMP_FAIL (${failed} failure(s) before any dump)" >&2
  else
    echo "FAIL: no non-empty patches found in $MANIFEST (nothing to verify)" >&2
  fi
  exit 1
fi

if [ "$failed" -gt 0 ]; then
  echo "DUMP_FAIL (${failed} failure(s); ${checked} profile(s) dumped)" >&2
  exit 1
fi

echo "DUMP_ALL_PASS (${checked} profiles)"
