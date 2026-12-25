FROM node:24-bookworm-slim AS build

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

WORKDIR /repo

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/gateway/package.json apps/gateway/
COPY apps/admin-ui/package.json apps/admin-ui/
RUN pnpm install --frozen-lockfile --filter @hundred-artisans/admin-ui...

COPY packages/shared packages/shared
COPY apps/admin-ui apps/admin-ui

RUN pnpm --filter @hundred-artisans/admin-ui build

# --- runtime stage ---------------------------------------------------------
FROM nginx:alpine AS runtime

COPY apps/admin-ui/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/admin-ui/dist /usr/share/nginx/html

EXPOSE 80
