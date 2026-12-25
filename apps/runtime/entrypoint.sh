#!/bin/sh
set -eu

# 显式参数透传：`docker run <image> dsh --version` 之类直接执行，不启动 web。
if [ "$#" -gt 0 ]; then
  exec "$@"
fi

# 取容器自身一个具体的 IPv4 地址：dsh 只接受具体本地接口字面量，拒绝 0.0.0.0 / ::。
# 跳过 IPv6、回环 127.* 与链路本地 169.254.*；找不到就失败退出（fail closed）。
pick_ipv4() {
  for ip in $(hostname -I); do
    case "$ip" in
      *:*|"") continue ;;
    esac
    case "$ip" in
      127.*|169.254.*) continue ;;
      [0-9]*.[0-9]*.[0-9]*.[0-9]*) printf '%s' "$ip"; return 0 ;;
    esac
  done
  return 1
}
if ! bind_ip="$(pick_ipv4)"; then
  echo "hundred-artisans-entrypoint: no usable container IPv4 address (hostname -I: '$(hostname -I 2>/dev/null || true)')" >&2
  exit 1
fi

port="${TENANT_PORT:-3080}"

# 角色 skill 与最小工具链：网关按角色下发 HA_SKILLS，镜像内 /opt/hundred-artisans 含全套；
# 这里只把本角色允许的部分装进两处布局，并清理上次托管但已不在列表里的目录。
# 同步失败只告警、不阻断启动（没有 skill 的实例仍可用）。
sync_bin="/usr/local/bin/hundred-artisans-sync-skills"
if [ -x "$sync_bin" ]; then
  if ! "$sync_bin"; then
    echo "hundred-artisans-entrypoint: skill sync failed; continuing" >&2
  fi
fi

# 模型配置覆盖层：HA_MODEL_PATCH_B64 是整份 dsh --patch YAML 的 base64。
# 解码后写到容器内 tmpfs 的随机文件名（mktemp 天然 0600；容器停止即消失，不落 home 卷），
# 再用 --patch 交给 dsh；解码失败清掉半成品并退出，避免静默启动一个没有模型的实例。
# 写入后 unset 变量，dsh 派生的工具/终端子进程不再从环境继承它。
#
# 说明（安全边界）：dsh 本身必须能读到模型 apiKey（调用模型需要），同一个容器里的
# tenant 也是这份 key 的合法使用者，所以「容器内进程读不到 key」不是本设计的目标，
# 也无法由入口脚本保证；这里只避免把明文长期留在持久卷上、避免通过环境变量大范围继承。
#
# 参数顺序很关键，实测 dsh 0.2.2-rc.5 的解析行为：
# - `dsh --patch p.yml web ...` 报 "--profile <name> is required"（选项在 profile 名前不生效）；
# - `dsh web --patch p.yml ...` 正常，但 --patch 必须在第一个 web 应用选项（--no-open 等）之前：
#   一旦遇到应用选项，根命令就不再继续解析自己的选项，后面的 --patch 会被当成 web 应用参数
#   并报 "unknown option '--patch'"。
model_patch_file=""
if [ -n "${HA_MODEL_PATCH_B64:-}" ]; then
  patch_dst="$(mktemp "${TMPDIR:-/tmp}/team-model.patch.XXXXXX")" || {
    echo "hundred-artisans-entrypoint: cannot create the model patch file" >&2
    exit 1
  }
  if ! printf '%s' "$HA_MODEL_PATCH_B64" | base64 -d > "$patch_dst"; then
    rm -f "$patch_dst"
    echo "hundred-artisans-entrypoint: HA_MODEL_PATCH_B64 is not valid base64" >&2
    exit 1
  fi
  chmod 600 "$patch_dst"
  unset HA_MODEL_PATCH_B64
  model_patch_file="$patch_dst"
fi

# 角色能力覆盖层：HA_ROLE_PATCH_B64 是另一份 dsh --patch YAML 的 base64。
# 与模型 patch 同样的落点与失败语义；作为第二个 --patch 传入，后写覆盖模型 patch。
# 解码/落盘失败一律退出（fail closed），不带能力约束的实例不应静默启动。
role_patch_file=""
if [ -n "${HA_ROLE_PATCH_B64:-}" ]; then
  role_dst="$(mktemp "${TMPDIR:-/tmp}/team-role.patch.XXXXXX")" || {
    echo "hundred-artisans-entrypoint: cannot create the role patch file" >&2
    exit 1
  }
  if ! printf '%s' "$HA_ROLE_PATCH_B64" | base64 -d > "$role_dst"; then
    rm -f "$role_dst"
    echo "hundred-artisans-entrypoint: HA_ROLE_PATCH_B64 is not valid base64" >&2
    exit 1
  fi
  chmod 600 "$role_dst"
  unset HA_ROLE_PATCH_B64
  role_patch_file="$role_dst"
fi

# 分层上下文：HA_CONTEXT_B64 是生效上下文 Markdown 的 base64。
# 解码到 tmpfs 后交给 hundred-artisans-sync-context，写入 $DSH_AGENTS_HOME/AGENTS.md 的托管块：
# 已有块整体替换，块外用户内容原样保留。dsh 在首个 agent/pre-step 读入指令基线，
# 所以「启动时写文件」等于「新会话生效、在聊会话不被打断」。
# 解码/写入失败一律退出（fail closed）：不带系统安全基线约束的实例不应静默启动。
# 成功后 unset，dsh 派生的子进程不再从环境继承整段上下文。
if [ -n "${HA_CONTEXT_B64:-}" ]; then
  context_sync="/usr/local/bin/hundred-artisans-sync-context"
  if [ ! -x "$context_sync" ]; then
    echo "hundred-artisans-entrypoint: HA_CONTEXT_B64 is set but $context_sync is missing" >&2
    exit 1
  fi
  context_dst="$(mktemp "${TMPDIR:-/tmp}/team-context.XXXXXX")" || {
    echo "hundred-artisans-entrypoint: cannot create the context file" >&2
    exit 1
  }
  if ! printf '%s' "$HA_CONTEXT_B64" | base64 -d > "$context_dst"; then
    rm -f "$context_dst"
    echo "hundred-artisans-entrypoint: HA_CONTEXT_B64 is not valid base64" >&2
    exit 1
  fi
  chmod 600 "$context_dst"
  unset HA_CONTEXT_B64
  if ! "$context_sync" "$context_dst"; then
    rm -f "$context_dst"
    echo "hundred-artisans-entrypoint: failed to write the managed context block" >&2
    exit 1
  fi
  rm -f "$context_dst"
fi

# 模型网关 apiKey：dsh 的 provider 配置用 `apiKeyEnv: NAME` 引用环境变量（schema 只收
# credential-ref，不收字面量）。把 HA_MODEL_API_KEY 的值导出到 patch 里声明的那个名字，
# 再 unset 通用变量。多个 provider 各用不同 apiKeyEnv 时只支持第一个——本期只有公司网关一个。
# 变量名必须像 shell 标识符，否则拒绝启动，避免把配置内容当成代码。
if [ -n "${HA_MODEL_API_KEY:-}" ]; then
  if [ -n "$model_patch_file" ]; then
    # 只读模型 patch：角色 patch 里没有 apiKeyEnv。
    api_key_env="$(awk '/^[[:space:]]*apiKeyEnv:[[:space:]]*/{print $2; exit}' "$model_patch_file" 2>/dev/null || true)"
    case "$api_key_env" in
      '')
        ;;
      [A-Za-z_]*)
        case "$api_key_env" in
          *[!A-Za-z0-9_]*)
            echo "hundred-artisans-entrypoint: apiKeyEnv name in the model patch is not a valid shell identifier" >&2
            exit 1
            ;;
        esac
        export "$api_key_env=$HA_MODEL_API_KEY"
        ;;
      *)
        echo "hundred-artisans-entrypoint: apiKeyEnv name in the model patch is not a valid shell identifier" >&2
        exit 1
        ;;
    esac
  fi
  unset HA_MODEL_API_KEY
fi

# 模型自动路由：dsh 的 provider baseURL 改为容器内 127.0.0.1 的路由层，
# 路由层按任务把 model=auto 换成具体模型后转发到原 baseURL。原地址从 patch
# 里读出来，不在这里硬编码；HA_MODEL_ROUTER=0 可关闭（baseURL 保持原样）。
router_port="${MODEL_ROUTER_PORT:-3090}"
if [ -n "$model_patch_file" ] && [ "${HA_MODEL_ROUTER:-1}" != "0" ]; then
  upstream="$(awk '/^[[:space:]]*baseURL:[[:space:]]*/{print $2; exit}' "$model_patch_file" 2>/dev/null || true)"
  case "$upstream" in
    http://*|https://*) ;;
    *)
      echo "hundred-artisans-entrypoint: model patch has no usable baseURL; auto router disabled" >&2
      upstream=""
      ;;
  esac
  if [ -n "$upstream" ]; then
    upstream="${upstream%/}"
    # 只改 provider 的 baseURL 行，其余配置原样保留。
    sed -i "s|^\([[:space:]]*baseURL:[[:space:]]*\).*|\1http://127.0.0.1:${router_port}/v1|" "$model_patch_file"
    (
      while :; do
        MODEL_ROUTER_UPSTREAM="$upstream" MODEL_ROUTER_PORT="$router_port" \
          node /opt/hundred-artisans/model-router/server.mjs || true
        sleep 1
      done
    ) &
    # 等路由层就绪再交给 dsh；10 秒内起不来就明确报错（模型请求会失败，但容器仍可登录排障）。
    ready=0
    i=0
    while [ "$i" -lt 20 ]; do
      if curl -fsS -m 1 "http://127.0.0.1:${router_port}/healthz" >/dev/null 2>&1; then
        ready=1
        break
      fi
      i=$((i + 1))
      sleep 0.5
    done
    if [ "$ready" = "1" ]; then
      echo "hundred-artisans-entrypoint: model router ready on 127.0.0.1:${router_port}" >&2
    else
      echo "hundred-artisans-entrypoint: model router did not become ready; model calls will fail" >&2
    fi
  fi
fi

# 位置参数数组，避免字符串拼接与 eval。--patch（若有）紧跟 profile 名。
# 顺序固定：模型 patch 在前、角色 patch 在后（后写覆盖同一行 config）。
set -- web
if [ -n "$model_patch_file" ]; then
  set -- "$@" --patch "$model_patch_file"
fi
if [ -n "$role_patch_file" ]; then
  set -- "$@" --patch "$role_patch_file"
fi
set -- "$@" --no-open --host "$bind_ip" --port "$port"

if [ -n "${HA_PUBLIC_URL:-}" ]; then
  set -- "$@" --public-url "$HA_PUBLIC_URL"
fi

# HA_TRUSTED_HOSTS 为逗号分隔；按逗号切分、去空白后逐个追加 --trusted-host。
# 切分期间关闭通配（set -f），避免条目中的 * 等被当成 glob 展开。
if [ -n "${HA_TRUSTED_HOSTS:-}" ]; then
  old_ifs="$IFS"
  IFS=','
  set -f
  for host in $HA_TRUSTED_HOSTS; do
    host="$(printf '%s' "$host" | tr -d '[:space:]')"
    [ -n "$host" ] || continue
    set -- "$@" --trusted-host "$host"
  done
  set +f
  IFS="$old_ifs"
fi

exec dsh "$@"
