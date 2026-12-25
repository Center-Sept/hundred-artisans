#!/usr/bin/env bash
# e2e-remote-helpers.sh — 远端 E2E 脚本的内联 helper 片段。
#
# 这个文件不单独执行，而是由 scripts/dev/e2e-capability-matrix.sh 原样 `cat` 进
# 渲染后的远端脚本（远端以 `set -uo pipefail` 运行），也可以被其它脚本安全 source：
# 它在 source 时只定义函数/变量，不修改 shell 选项、不执行远端操作；文件访问只发生在
# 调用方显式调用 API 函数时（cookie jar 与 $API_BODY 都由调用方指定）。
#
# 依赖的调用方变量（调用前设置）：
#   BASE_URL  管理/租户入口基址（例如 http://198.51.100.20:18084）
#   API_BODY  curl 响应体落点（必填；调用方应放进自己 0700 的临时目录，不要用可预测的 /tmp 路径）
#   JAR       `api` 使用的 cookie jar 路径（`api_jar` 可显式指定）
#
# 密码只以变量/文件形式传递，任何函数都不打印密码。

# ---- PASS / FAIL / SUMMARY -----------------------------------------------------
# 保留已有计数（重复 source 不归零）；远端脚本在同一个 shell 里调用这些函数。
: "${N_TOTAL:=0}"
: "${N_PASS:=0}"
: "${N_FAIL:=0}"

pass() { # <scene> <desc>
  N_TOTAL=$((N_TOTAL + 1))
  N_PASS=$((N_PASS + 1))
  printf 'PASS %s %s\n' "$1" "$2"
}

fail() { # <scene> <desc>
  N_TOTAL=$((N_TOTAL + 1))
  N_FAIL=$((N_FAIL + 1))
  printf 'FAIL %s %s\n' "$1" "$2"
}

have() { # <actual> <expected> <scene> <desc>
  local actual="${1-}" expected="${2-}" scene="${3-}" desc="${4-}"
  if [ "$actual" = "$expected" ]; then
    pass "$scene" "$desc"
  else
    fail "$scene" "${desc}（实际=${actual}，期望=${expected}）"
  fi
}

assert_contains() { # <haystack> <needle> <scene> <desc>
  local haystack="${1-}" needle="${2-}" scene="${3-}" desc="${4-}"
  if [ -z "$needle" ]; then
    fail "$scene" "${desc}（期望子串为空，用例编写错误）"
    return 0
  fi
  case "$haystack" in
    *"$needle"*) pass "$scene" "$desc" ;;
    *) fail "$scene" "${desc}（未包含：${needle}）" ;;
  esac
}

assert_not_contains() { # <haystack> <needle> <scene> <desc>
  local haystack="${1-}" needle="${2-}" scene="${3-}" desc="${4-}"
  if [ -z "$needle" ]; then
    fail "$scene" "${desc}（期望子串为空，用例编写错误）"
    return 0
  fi
  case "$haystack" in
    *"$needle"*) fail "$scene" "${desc}（不应包含：${needle}）" ;;
    *) pass "$scene" "$desc" ;;
  esac
}

assert_ok() { # <rc> <scene> <desc>
  local rc="${1-}" scene="${2-}" desc="${3-}"
  if [ "$rc" = "0" ]; then
    pass "$scene" "$desc"
  else
    fail "$scene" "${desc}（rc=${rc}）"
  fi
}

summary() {
  printf '\nSUMMARY total=%s pass=%s fail=%s\n' "$N_TOTAL" "$N_PASS" "$N_FAIL"
  [ "$N_FAIL" -eq 0 ]
}

# ---- JSON 字段提取（优先 python3，其次 node） ----------------------------------
# 远端（34.192 宿主与运行时镜像）都有 python3；node 只作为兜底。
# 统一入口：_e2e_json <op> <json-file> [args...]。

E2E_JSON_PY="$(cat <<'PY'
import json
import sys


def get_path(data, path):
    cur = data
    for part in [p for p in path.split('.') if p != '']:
        if isinstance(cur, list):
            try:
                cur = cur[int(part)]
            except (TypeError, ValueError, IndexError):
                return None, False
        elif isinstance(cur, dict):
            if part not in cur:
                return None, False
            cur = cur[part]
        else:
            return None, False
    return cur, True


def scalar(value):
    if value is None:
        return ''
    if value is True:
        return 'true'
    if value is False:
        return 'false'
    if isinstance(value, (dict, list)):
        return json.dumps(value, separators=(',', ':'), ensure_ascii=False)
    return str(value)


def main():
    op = sys.argv[1]
    try:
        with open(sys.argv[2], encoding='utf-8') as handle:
            data = json.load(handle)
    except Exception:
        data = None

    if op == 'field':
        value, ok = get_path(data, sys.argv[3])
        fallback = sys.argv[4] if len(sys.argv) > 4 else ''
        print(scalar(value) if ok else fallback)
    elif op == 'len':
        value, ok = get_path(data, sys.argv[3])
        print(len(value) if ok and isinstance(value, (list, dict, str)) else 0)
    elif op == 'join':
        value, ok = get_path(data, sys.argv[3])
        sep = sys.argv[4] if len(sys.argv) > 4 else ','
        print(sep.join(scalar(item) for item in value) if ok and isinstance(value, list) else '')
    elif op == 'pick':
        value, ok = get_path(data, sys.argv[3])
        wanted_key = sys.argv[4]
        wanted_value = sys.argv[5]
        field = sys.argv[6]
        fallback = sys.argv[7] if len(sys.argv) > 7 else ''
        found = None
        if ok and isinstance(value, list):
            for item in value:
                if isinstance(item, dict) and str(item.get(wanted_key)) == wanted_value:
                    found = scalar(item.get(field))
                    break
        print(fallback if found is None else found)
    elif op == 'values':
        value, ok = get_path(data, sys.argv[3])
        field = sys.argv[4]
        if ok and isinstance(value, list):
            for item in value:
                if isinstance(item, dict) and field in item:
                    print(scalar(item.get(field)))
    else:
        return 2
    return 0


sys.exit(main())
PY
)"

E2E_JSON_JS="$(cat <<'JS'
const fs = require('fs');

const [op, file, ...args] = process.argv.slice(1);

function getPath(data, path) {
  let cur = data;
  for (const part of path.split('.').filter((p) => p !== '')) {
    if (Array.isArray(cur)) {
      let index = Number(part);
      if (!Number.isInteger(index)) return [undefined, false];
      if (index < 0) index += cur.length;
      if (index < 0 || index >= cur.length) return [undefined, false];
      cur = cur[index];
    } else if (cur !== null && typeof cur === 'object') {
      if (!(part in cur)) return [undefined, false];
      cur = cur[part];
    } else {
      return [undefined, false];
    }
  }
  return [cur, true];
}

function scalar(value) {
  if (value === undefined || value === null) return '';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

let data = null;
try {
  data = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch {
  data = null;
}

let out = '';
if (op === 'field') {
  const [value, ok] = getPath(data, args[0]);
  out = ok ? scalar(value) : (args.length > 1 ? args[1] : '');
} else if (op === 'len') {
  const [value, ok] = getPath(data, args[0]);
  let count = 0;
  if (ok) {
    if (Array.isArray(value) || typeof value === 'string') count = value.length;
    else if (value !== null && typeof value === 'object') count = Object.keys(value).length;
  }
  out = String(count);
} else if (op === 'join') {
  const [value, ok] = getPath(data, args[0]);
  const sep = args.length > 1 ? args[1] : ',';
  out = ok && Array.isArray(value) ? value.map(scalar).join(sep) : '';
} else if (op === 'pick') {
  const [value, ok] = getPath(data, args[0]);
  const [key, wanted, field] = args.slice(1, 4);
  const fallback = args.length > 4 ? args[4] : '';
  let found;
  if (ok && Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === 'object' && String(item[key]) === wanted) {
        found = scalar(item[field]);
        break;
      }
    }
  }
  out = found === undefined ? fallback : found;
} else if (op === 'values') {
  const [value, ok] = getPath(data, args[0]);
  const field = args[1];
  if (ok && Array.isArray(value)) {
    const rows = [];
    for (const item of value) {
      if (item && typeof item === 'object' && field in item) rows.push(scalar(item[field]));
    }
    out = rows.join('\n');
  }
} else {
  process.exit(2);
}
process.stdout.write(out);
JS
)"

_e2e_json() { # <op> <file> [args...]
  if command -v python3 >/dev/null 2>&1; then
    # 角色名含中文：强制 UTF-8 模式，避免远端 C/POSIX locale 下 argv 解码不一致。
    PYTHONUTF8=1 python3 -c "$E2E_JSON_PY" "$@"
  elif command -v node >/dev/null 2>&1; then
    node -e "$E2E_JSON_JS" "$@"
  else
    printf ''
    return 127
  fi
}

json_field() { # <file> <dot.path> [default]
  _e2e_json field "$@"
}

json_len() { # <file> <dot.path>
  _e2e_json len "$@"
}

json_join() { # <file> <dot.path> [separator]
  _e2e_json join "$@"
}

json_pick() { # <file> <list.path> <key> <value> <field> [default]
  _e2e_json pick "$@"
}

json_values() { # <file> <list.path> <field>
  _e2e_json values "$@"
}

json_quote() { # <string> -> JSON string literal（含双引号）
  # 值从 stdin 进解释器，避免密码出现在远端 ps 的命令行参数里。
  if command -v python3 >/dev/null 2>&1; then
    printf '%s' "${1-}" | PYTHONUTF8=1 python3 -c 'import json,sys;sys.stdout.write(json.dumps(sys.stdin.read()))'
  elif command -v node >/dev/null 2>&1; then
    printf '%s' "${1-}" | node -e 'const fs=require("fs");process.stdout.write(JSON.stringify(fs.readFileSync(0,"utf8")))'
  else
    printf '""'
    return 127
  fi
}

# ---- 登录 / CSRF / 管理 API ----------------------------------------------------
csrf_token() { # <cookie-jar>
  awk '$6=="ha_csrf"{print $7}' "${1-}" 2>/dev/null | tail -1
}

_http() { # <method> <path> <jar> [json-body] -> HTTP 状态码；响应体写入 $API_BODY
  local method="$1" path="$2" jar="$3" body="${4-}" token code
  token="$(csrf_token "$jar")"
  if [ -n "$body" ]; then
    code="$(printf '%s' "$body" | curl -sS -o "${API_BODY:?}" -w '%{http_code}' \
      --max-time 30 \
      -b "$jar" -c "$jar" \
      -H "x-csrf-token: $token" \
      -H 'content-type: application/json' \
      -X "$method" "$BASE_URL$path" --data-binary @- 2>/dev/null)"
  else
    # CSRF 头对所有方法都发：DELETE/POST 即使没有 body 也要校验双提交令牌。
    code="$(curl -sS -o "${API_BODY:?}" -w '%{http_code}' \
      --max-time 30 \
      -b "$jar" -c "$jar" \
      -H "x-csrf-token: $token" \
      -X "$method" "$BASE_URL$path" 2>/dev/null)"
  fi
  printf '%s' "$code"
}

api_jar() { # <jar> <method> <path> [json-body]
  local jar="$1" method="$2" path="$3"
  shift 3
  _http "$method" "$path" "$jar" "${1-}"
}

api() { # <method> <path> [json-body] — 使用调用方当前的 $JAR
  _http "$1" "$2" "${JAR:?api requires JAR}" "${3-}"
}

login() { # <user> <password> <jar> -> HTTP 状态码；响应体写入 $API_BODY
  local user="$1" password="$2" jar="$3" body
  body="{\"username\":$(json_quote "$user"),\"password\":$(json_quote "$password")}"
  _http POST /api/auth/login "$jar" "$body"
}

change_password() { # <old> <new> <jar> -> HTTP 状态码；响应体写入 $API_BODY
  local old_password="$1" new_password="$2" jar="$3" body
  body="{\"oldPassword\":$(json_quote "$old_password"),\"newPassword\":$(json_quote "$new_password")}"
  _http POST /api/auth/change-password "$jar" "$body"
}
