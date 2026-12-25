FROM node:24-bookworm-slim AS build

# argon2 / better-sqlite3 may fall back to compiling from source when prebuilds
# are unavailable for the target platform; keep the toolchain in the builder so
# that never fails the image build.
# APT_MIRROR (optional) replaces the Debian archive host for networks that
# intercept plain-HTTP apt traffic. Value is scheme+host, e.g.
# APT_MIRROR=https://mirrors.aliyun.com (a trailing slash is tolerated).
# The slim image ships no CA bundle at all, so apt could not verify any HTTPS
# mirror. Seed one from Node's bundled roots (Node keeps its own Mozilla store),
# keeping TLS verification on. EXTRA_CA_B64 (optional) is a base64 PEM root for
# a TLS-intercepting corporate proxy, appended to that bundle for apt and
# installed into the system store for later HTTPS calls.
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
  && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
  && if [ -f /usr/local/share/ca-certificates/extra-ca.crt ]; then update-ca-certificates; fi \
  && rm -rf /var/lib/apt/lists/*

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

WORKDIR /repo

# Manifests first for better layer caching.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/gateway/package.json apps/gateway/
COPY apps/admin-ui/package.json apps/admin-ui/
RUN pnpm install --frozen-lockfile --filter @hundred-artisans/gateway...

# Sources.
COPY packages/shared packages/shared
COPY apps/gateway apps/gateway

RUN pnpm --filter @hundred-artisans/shared build \
  && pnpm --filter @hundred-artisans/gateway build

# Collect the gateway plus its production-only dependency tree (workspace
# packages copied as real files, not symlinks).
RUN pnpm --filter @hundred-artisans/gateway deploy --prod /out

# --- runtime stage ---------------------------------------------------------
FROM node:24-bookworm-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /out ./

# The compose file mounts the named volume here; create it owned by the
# unprivileged user so a fresh volume is writable.
RUN mkdir -p /data && chown node:node /data

USER node

EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
