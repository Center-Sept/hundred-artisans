#!/bin/sh
# stage-runtime-assets.sh — copy the whitelisted skills and deploy toolkit from the
# enterprise workspace into apps/runtime/assets/, the runtime image's build context.
#
# The hundred-artisans repo is a standalone open-source repo and does NOT contain the enterprise
# skills/toolkit; they live in the workspace parent (the deployer enterprise workspace). If those
# sources are absent this script fails with a clear message instead of shipping an image
# with no skills.
#
# assets/ is build-time scratch: it is gitignored and cleared before every copy.
# Only the whitelisted entries below are copied — never .env, credentials or personal config.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
WORKSPACE=$(CDPATH= cd -- "$ROOT/.." && pwd)
SKILLS_SRC="$WORKSPACE/.claude/skills"
DEPLOY_SRC="$WORKSPACE/scripts/deploy"
ASSETS="$ROOT/apps/runtime/assets"

# Must match the allowlists in apps/runtime/sync-skills.sh (skills) and the task rulings.
SKILLS="enterprise-code-scan enterprise-deploy enterprise-launch-merge enterprise-lifecycle enterprise-ticket tencent-docs tencent-meeting-mcp"
TOOLKIT_ENTRIES="jump-deploy jump-deploy.conf jump-fe jump-fe.conf jump-logs jump-logs.conf lib README.md enterprise-ops enterprise-workspace-init workspace-repos.json tools/oag tools/merge-request tools/jenkins tools/jump-run tools/ctr-deploy tools/dbq tools/DbQ.java tools/db-account tools/rediscmd.py"

if [ ! -d "$SKILLS_SRC" ] || [ ! -d "$DEPLOY_SRC" ]; then
  {
    echo "stage-runtime-assets: workspace sources not found." >&2
    echo "  expected $SKILLS_SRC" >&2
    echo "  expected $DEPLOY_SRC" >&2
    echo "The enterprise runtime image is built from the deployer enterprise workspace; the standalone" >&2
    echo "hundred-artisans repo alone cannot produce it." >&2
  }
  exit 1
fi

echo "== staging runtime assets -> $ASSETS =="
rm -rf "$ASSETS"
mkdir -p "$ASSETS/skills" "$ASSETS/toolkit"

set -f
for name in $SKILLS; do
  src="$SKILLS_SRC/$name"
  if [ ! -d "$src" ]; then
    echo "stage-runtime-assets: missing skill source $src" >&2
    exit 1
  fi
  cp -R "$src" "$ASSETS/skills/$name"
done
set +f

for entry in $TOOLKIT_ENTRIES; do
  src="$DEPLOY_SRC/$entry"
  if [ ! -e "$src" ]; then
    echo "stage-runtime-assets: missing toolkit source $src" >&2
    exit 1
  fi
  parent=$(dirname "$ASSETS/toolkit/$entry")
  mkdir -p "$parent"
  cp -R "$src" "$ASSETS/toolkit/$entry"
done

# MCP server（角色 patch 里的 stdio 行）：
# - enterprise-ops：把 enterprise-ops 子命令与只读分析工具暴露给 agent。脚本按自身位置找
#   ../enterprise-ops，所以必须落在 toolkit/mcp/ 下（与 toolkit 同级）。
# - enterprise-oag：OAG(Jira) 工单只读（写由 ENTERPRISE_ALLOW_WRITE 控制，租户内默认关闭）。
mkdir -p "$ASSETS/toolkit/mcp"
cp "$DEPLOY_SRC/mcp/enterprise_ops_mcp.py" "$ASSETS/toolkit/mcp/enterprise_ops_mcp.py"
cp "$DEPLOY_SRC/dsh-toolkit/mcp/oag_mcp.py" "$ASSETS/toolkit/mcp/oag_mcp.py"

# 知识库离线索引（kb_search / kb_read / glossary / test_index 用）。由知识库发布链生成，
# 属于个人工作区里的构建产物；缺失时只是那几个工具报「索引不可用」，不影响其他能力。
KB_INDEX_SRC="$WORKSPACE/temp/opsagent/kb_index.json"
if [ -f "$KB_INDEX_SRC" ]; then
  cp "$KB_INDEX_SRC" "$ASSETS/toolkit/mcp/kb_index.json"
else
  echo "stage-runtime-assets: warning: $KB_INDEX_SRC 不存在，镜像将不带知识库索引" >&2
fi

# Drop OS/junk and anything that could carry local state or secrets. The allowlist
# already excludes those, this is a second line of defence.
find "$ASSETS" \( -name '.DS_Store' -o -name '.env' -o -name '*.log' \
  -o -name '__pycache__' -o -name '.git' \) -exec rm -rf {} + 2>/dev/null || true

# 镜像内以非 root 用户（dsh，uid 10001）读取/执行这些资产；staging 可能运行在 umask 077
# 下（夜间任务），必须显式归一化属主权限，否则 COPY 进镜像后是 700/600，MCP/dbq 全部起不来。
# Dockerfile 用 `COPY --chown=dsh:dsh` 把镜像内属主改成 dsh，因此宿主 staging 目录只对属主开放。
chmod -R u+rwX,go-rwx "$ASSETS"
if find "$ASSETS" -not -perm -u+r -print -quit | grep -q .; then
  echo "stage-runtime-assets: assets are not owner-readable after chmod" >&2
  exit 1
fi

echo "== staged =="
ls "$ASSETS/skills" | sed 's/^/  skill: /'
echo "  toolkit entries: $TOOLKIT_ENTRIES"
du -sh "$ASSETS"
