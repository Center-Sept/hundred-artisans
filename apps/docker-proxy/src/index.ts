import { createProxyServer, type ProxyConfig } from './server.js'
import { parseKnowledgeBind } from './validation.js'

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]
  if (value === undefined || value === '') {
    throw new Error(`${name} 未设置`)
  }
  return value
}

function parsePort(raw: string): number {
  if (!/^[0-9]+$/.test(raw)) throw new Error(`DOCKER_PROXY_PORT 不是合法端口：${raw}`)
  const port = Number.parseInt(raw, 10)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`DOCKER_PROXY_PORT 超出范围：${raw}`)
  }
  return port
}

function parsePositiveInt(raw: string, name: string): number {
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} 不是合法正整数：${raw}`)
  const value = Number.parseInt(raw, 10)
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} 超出范围：${raw}`)
  return value
}

/**
 * 从环境变量解析配置。
 *
 * - `DOCKER_PROXY_TOKEN`（必填）：未设置即拒绝启动，绝不使用空令牌或默认值；
 * - `DOCKER_PROXY_PORT`：默认 23750；
 * - `DOCKER_SOCKET`：默认 `/var/run/docker.sock`；
 * - `DOCKER_PROXY_HOST`：默认 `127.0.0.1`（仅回环）。容器部署时由 compose 显式设为 `0.0.0.0`；
 * - `DOCKER_PROXY_GATEWAY_CONTAINER`：默认 `hundred-artisans-gateway`，只允许该容器接入租户网络；
 * - `DOCKER_PROXY_KNOWLEDGE_MOUNT`：可选的共享知识库只读挂载（`<宿主路径>:/home/artisan/knowledge:ro`），
 *   未配置时不放行任何宿主路径挂载；
 * - `DOCKER_PROXY_UPSTREAM_TIMEOUT_MS`：默认 30000，上游空闲超时。
 */
export function loadConfig(env: NodeJS.ProcessEnv): ProxyConfig {
  const knowledgeBind = parseKnowledgeBind(env.DOCKER_PROXY_KNOWLEDGE_MOUNT)
  return {
    token: requiredEnv(env, 'DOCKER_PROXY_TOKEN'),
    socketPath: env.DOCKER_SOCKET || '/var/run/docker.sock',
    port: parsePort(env.DOCKER_PROXY_PORT || '23750'),
    host: env.DOCKER_PROXY_HOST || '127.0.0.1',
    gatewayContainer: env.DOCKER_PROXY_GATEWAY_CONTAINER || 'hundred-artisans-gateway',
    ...(knowledgeBind === null ? {} : { knowledgeBind }),
    upstreamTimeoutMs: parsePositiveInt(env.DOCKER_PROXY_UPSTREAM_TIMEOUT_MS || '30000', 'DOCKER_PROXY_UPSTREAM_TIMEOUT_MS'),
  }
}

const config = loadConfig(process.env)
const server = createProxyServer(config)

server.listen(config.port, config.host, () => {
  // 只打印监听信息，不打印令牌。
  process.stdout.write(`docker-proxy listening on ${config.host}:${config.port}\n`)
})

function shutdown(signal: string): void {
  process.stdout.write(`docker-proxy received ${signal}, shutting down\n`)
  server.close(() => {
    process.exit(0)
  })
}

process.on('SIGINT', () => {
  shutdown('SIGINT')
})
process.on('SIGTERM', () => {
  shutdown('SIGTERM')
})
