# 受限 Docker API 代理：把 Docker Engine API 收窄成固定白名单，供网关驱动租户容器。
# 本包零运行期依赖，运行镜像只带编译后的 dist 与 package.json，以非 root 用户 node 运行。

FROM node:24-bookworm-slim AS build

WORKDIR /app

# 先装依赖（只有构建期的 typescript/@types/node），利用层缓存。
COPY package.json ./
RUN npm install --ignore-scripts --no-audit --no-fund

# tsconfig.docker.json 内联了仓库根 tsconfig.base.json 的编译选项：构建上下文是
# apps/docker-proxy，看不到仓库根文件，不能直接继承。
COPY tsconfig.docker.json ./
COPY src ./src
RUN npx tsc -p tsconfig.docker.json

# --- runtime ---------------------------------------------------------------
FROM node:24-bookworm-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/package.json ./
COPY --from=build /app/dist ./dist

USER node

EXPOSE 23750

# 监听地址不在这里设默认值：代码默认严格 127.0.0.1。
# - compose 部署由 compose 显式设置 DOCKER_PROXY_HOST=0.0.0.0（网关才能按服务名访问）；
# - dev / 宿主网络方式直接运行时保持默认 127.0.0.1，不要把代理暴露到其它网卡。
# socket 组权限同样由部署侧处理（docker socket 通常是 root:<docker gid> 0660，node 用户不在组内）。
CMD ["node", "dist/index.js"]
