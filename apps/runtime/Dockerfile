# 租户运行时镜像：固定版本 dsh + 最小工具集，非 root，适配只读 rootfs + 命名卷。
#
# 构建分三段（共享 base → builder → runtime）：
# - base：只装运行期需要的包，并完成 CA 引导；
# - builder：在 base 之上临时装编译工具链，装 dsh、按需跑指定依赖的安装脚本、现编 spawn-helper；
# - runtime：回到 base，只以 COPY 方式拿到已构建好的全局 node_modules、dsh 启动 shim，
#   以及按角色安装用的 skills/toolkit。base 带 python3（toolkit 脚本只用标准库），
#   仍没有 make / g++ 及其依赖（gcc/libc6-dev 等）。
#
# APT_MIRROR / EXTRA_CA_B64 语义与 apps/gateway/Dockerfile 一致：基础镜像不带 CA 包，先用 Node 自带
# 的 Mozilla 根证书种出 bundle，保证 apt 走 HTTPS 时仍能校验；EXTRA_CA_B64（可选）是企业 TLS 拦截
# 代理的根证书 PEM（base64），追加进 bundle 并装进系统信任库。TLS 校验始终开启，本镜像不提供任何
# 关闭校验的开关。值示例：APT_MIRROR=https://mirrors.aliyun.com（末尾斜杠可有可无）。
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

FROM ${NODE_IMAGE} AS base

ARG APT_MIRROR=""
ARG EXTRA_CA_B64=""
RUN mkdir -p /etc/ssl/certs /usr/local/share/ca-certificates \
  && node -e "const fs=require('fs'),tls=require('tls');fs.writeFileSync('/etc/ssl/certs/ca-certificates.crt',tls.rootCertificates.join('\n')+'\n')" \
  && if [ -n "$EXTRA_CA_B64" ]; then \
      printf '%s' "$EXTRA_CA_B64" | base64 -d > /usr/local/share/ca-certificates/extra-ca.crt \
      && cat /usr/local/share/ca-certificates/extra-ca.crt >> /etc/ssl/certs/ca-certificates.crt; \
    fi; \
    if [ -n "$APT_MIRROR" ]; then \
      base="${APT_MIRROR%/}"; \
      for f in /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list; do \
        [ -f "$f" ] || continue; \
        sed -i -E \
          -e "s#https?://security\.debian\.org/debian-security#${base}/debian-security#g" \
          -e "s#https?://security\.debian\.org#${base}/debian-security#g" \
          -e "s#https?://deb\.debian\.org/debian-security#${base}/debian-security#g" \
          -e "s#https?://deb\.debian\.org/debian#${base}/debian#g" \
          "$f"; \
      done; \
    fi \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
       ca-certificates git openssh-client curl jq bubblewrap procps tini python3 \
  && if [ -f /usr/local/share/ca-certificates/extra-ca.crt ]; then update-ca-certificates; fi \
  && rm -rf /var/lib/apt/lists/*

# --- builder：临时工具链 + 全局 dsh ---------------------------------------------
FROM base AS builder

ARG NPM_REGISTRY="https://registry.npmjs.org"
RUN apt-get update \
  && apt-get install -y --no-install-recommends make g++ \
  && rm -rf /var/lib/apt/lists/*

# 全局安装 dsh：先 --ignore-scripts（不执行任何依赖脚本），安装源用权威 registry，可用
# --build-arg NPM_REGISTRY= 覆盖。注意：全局安装不产生 lockfile，顶层 dsh 版本固定、其传递依赖树
# 允许浮动——这是本镜像已知的供应链限制，见 README。
RUN npm install -g --ignore-scripts --no-audit --no-fund \
      --registry "$NPM_REGISTRY" \
      @deepseek-ai/dsh@0.2.2-rc.5

# 只对确实需要安装脚本的具名依赖做 opt-in 重建（其余保持 script 未执行）：
# - node-pty：校验/补齐原生件（其 prebuild.js 只检查 prebuild 目录，不联网）；spawn-helper 另由下一步现编；
# - protobufjs：执行其 postinstall；
# - @deepseek-ai/dsh-subprocess-local：恢复 node-pty spawn-helper 的可执行位。
# 前缀指向 dsh 包根，确保能找到嵌套依赖。
# 注意：koffi 不在其中——它的原生件已随可选包 @koromix/koffi-linux-<arch> 一并安装（构建内实测
# koffi.node 存在且运行时正常加载），而其 install 脚本会去 GitHub 拉预编译件（本构建网络无法访问），
# 既非必需也会挂起，故不执行。
RUN cd /usr/local/lib/node_modules/@deepseek-ai/dsh \
  && timeout 180 npm rebuild --foreground-scripts --registry "$NPM_REGISTRY" \
       node-pty protobufjs @deepseek-ai/dsh-subprocess-local

# 腾讯文档 skill 依赖 mcporter：租户是只读 rootfs + 非 root，运行期无法 `npm install -g`，
# 所以在构建期装到独立前缀，运行期整树拷贝再暴露到 PATH。版本与 tencent-docs/setup.sh
# 自动安装的版本保持一致（0.8.1）；--ignore-scripts 足以运行（依赖均为纯 JS/可选预编译件）。
RUN npm install --prefix /opt/hundred-artisans/mcporter --ignore-scripts --no-audit --no-fund \
      --registry "$NPM_REGISTRY" mcporter@0.8.1

# 该 node-pty 包的 Linux prebuilds 只有 pty.node、缺 spawn-helper（其 binding.gyp 仅在 macOS 上构建
# 该目标），而运行时从 pty.node 同目录加载 spawn-helper，故用上面同一个工具链现编一个放进去。
RUN set -eux; \
    pty=/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/node-pty; \
    helper_dir="$pty/prebuilds/linux-$(node -p 'process.arch')"; \
    mkdir -p "$helper_dir"; \
    g++ -O2 -o "$helper_dir/spawn-helper" "$pty/src/unix/spawn-helper.cc"; \
    chmod 755 "$helper_dir/spawn-helper"; \
    test -x "$helper_dir/spawn-helper"

# 构建期即在 builder 内做一次 node-pty 生成进程冒烟（真实 require 并 spawn /bin/true）。
RUN set -eux; \
    node -e "const p=require('/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/node-pty');const t=p.spawn('/bin/true',[],{});t.on('exit',(c)=>{if(c!==0){console.error('spawn exit',c);process.exit(1)}console.log('node-pty spawn ok')})"

# --- runtime：只含运行期依赖 ----------------------------------------------------
FROM base AS runtime

# 全局 node_modules 与 dsh 启动 shim：只拷贝 dsh 自身的树，避免覆盖 base 里的 npm/corepack。
COPY --from=builder /usr/local/lib/node_modules/@deepseek-ai /usr/local/lib/node_modules/@deepseek-ai
RUN set -eux; \
    bin="$(node -p "require('/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json').bin.dsh")"; \
    ln -sf "/usr/local/lib/node_modules/@deepseek-ai/dsh/${bin}" /usr/local/bin/dsh

# 非 root 用户 dsh（uid 10001），预建租户目录结构与 home 内的落点。
RUN useradd --uid 10001 --create-home --home-dir /home/artisan --shell /bin/bash dsh \
  && mkdir -p /home/artisan/workspace /home/artisan/.dsh /home/artisan/.agents /home/artisan/.ssh \
  && chmod 700 /home/artisan/.ssh \
  && chown -R dsh:dsh /home/artisan

# 按角色安装的 skill 与最小工具链：由 scripts/dev/stage-runtime-assets.sh 在构建前从
# 工作区（enterprise/.claude/skills、enterprise/scripts/deploy）按 allowlist 落到 assets/。
# assets/ 是构建期临时目录（gitignore），镜像内只读，由入口脚本按 HA_SKILLS 复制进租户 home。
COPY --chown=dsh:dsh assets/skills /opt/hundred-artisans/skills
COPY --chown=dsh:dsh assets/toolkit /opt/hundred-artisans/toolkit
# 角色 patch 引用的 MCP server（零依赖 Node 脚本，server 由 `node` 启动）。非 root 只读可执行。
COPY mcp /opt/hundred-artisans/mcp
RUN chmod 755 /opt/hundred-artisans/mcp /opt/hundred-artisans/mcp/*.mjs

# mcporter（腾讯文档 skill）：.bin/mcporter 是包内相对符号链接，整树拷贝后仍有效；
# 软链进 /usr/local/bin，skill 的 setup.sh 通过 command -v mcporter 命中后不再尝试全局安装。
COPY --from=builder /opt/hundred-artisans/mcporter /opt/hundred-artisans/mcporter
RUN ln -sf /opt/hundred-artisans/mcporter/node_modules/.bin/mcporter /usr/local/bin/mcporter \
  && test -x /opt/hundred-artisans/mcporter/node_modules/mcporter/dist/cli.js \
  && mcporter --help >/dev/null

# 模型自动路由层（零依赖）：入口脚本把 dsh 的 baseURL 改到 127.0.0.1 上的本服务，
# 由它按任务把 model=auto 换成具体模型后转发到原上游。
COPY model-router /opt/hundred-artisans/model-router
RUN chmod 755 /opt/hundred-artisans/model-router /opt/hundred-artisans/model-router/*.mjs

# 入口脚本与 skill / 上下文同步脚本。
COPY entrypoint.sh /usr/local/bin/hundred-artisans-entrypoint
COPY sync-skills.sh /usr/local/bin/hundred-artisans-sync-skills
COPY sync-context.sh /usr/local/bin/hundred-artisans-sync-context
RUN chmod 755 /usr/local/bin/hundred-artisans-entrypoint /usr/local/bin/hundred-artisans-sync-skills \
    /usr/local/bin/hundred-artisans-sync-context

# 运行期约定。DSH_AGENTS_HOME 必须指向 home 卷内（skills / 用户级 AGENTS.md 走 ~/.agents，
# 不随 DSH_HOME 走）；否则会落在镜像层或被多租户共享。
# NARB_DISABLE_NATIVE_CACHE=1：dsh 的 node-addon 加载器默认把 .node 物化到 os.tmpdir()，
# 而只读 rootfs 下 /tmp 是 tmpfs（Docker 默认 noexec），dlopen 会报
# "failed to map segment from shared object"。直接加载镜像内已可执行的二进制即可。
ENV HOME=/home/artisan \
    DSH_HOME=/home/artisan/.dsh \
    DSH_AGENTS_HOME=/home/artisan/.agents \
    TENANT_PORT=3080 \
    NARB_DISABLE_NATIVE_CACHE=1

# 只读 rootfs 下 /home/artisan 由命名卷承载（首次启动要写 DSH_HOME），/tmp 由 tmpfs 承载。
VOLUME ["/home/artisan"]

USER dsh
WORKDIR /home/artisan/workspace

EXPOSE 3080

ENTRYPOINT ["tini", "--", "/usr/local/bin/hundred-artisans-entrypoint"]
