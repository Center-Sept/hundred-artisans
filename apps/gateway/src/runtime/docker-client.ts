/**
 * 受限 Docker API 代理的 HTTP 客户端。
 *
 * - 只发 origin-form 路径（无 `/v1.4x` 前缀；代理会剥离版本前缀，无前缀同样是合法 Docker API）；
 * - 每个请求带 `x-docker-proxy-token` 令牌头，令牌本身绝不写日志、绝不出现在错误信息里；
 * - 非 2xx 抛 `DockerApiError { status, message }`。
 */

/** 代理的令牌头名字（与 apps/docker-proxy/src/server.ts 的 TOKEN_HEADER 一致）。 */
export const TOKEN_HEADER = 'x-docker-proxy-token'

const DEFAULT_TIMEOUT_MS = 10_000
const MAX_ERROR_MESSAGE_LENGTH = 500
/** `requestRaw` 的响应体上限：日志 tail=200 远小于这个值，超出即中止读取。 */
export const MAX_RAW_RESPONSE_BYTES = 256 * 1024
/**
 * `requestBinary` 的响应体上限。代理允许最多 1 MiB 的 archive 上传，相应的 tar
 * 响应（单文件 256 KiB + 头/填充）也在这个量级；超出即中止读取。
 */
export const MAX_BINARY_RESPONSE_BYTES = 1024 * 1024
/** 非 2xx 响应只读取这么多字节来拼错误信息（足够覆盖 Docker 的 JSON message）。 */
const MAX_ERROR_BODY_BYTES = 8 * 1024

export interface DockerClient {
  request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>
  /**
   * 原样返回响应体字节。Docker 的容器日志接口是非 TTY 的 8 字节帧复用流，
   * 解码成文本会破坏长度前缀，因此必须拿原始字节。
   */
  requestRaw(method: string, path: string): Promise<Buffer>
  /**
   * 发送/接收原始字节（Docker archive 接口）。`method` 只用 GET/PUT；
   * GET 时忽略 `body`。非 2xx 抛带 status 的 `DockerApiError`（404 由调用方映射）。
   */
  requestBinary(
    method: string,
    path: string,
    body: Buffer,
    contentType: string,
  ): Promise<Buffer>
}

export interface DockerClientOptions {
  /** 例如 http://127.0.0.1:23750；末尾斜杠会被去掉。 */
  baseUrl: string
  token: string
  timeoutMs?: number
  /** 测试注入用；默认全局 fetch。 */
  fetchImpl?: typeof fetch
}

export class DockerApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'DockerApiError'
    this.status = status
  }
}

/** 环境变量缺失/非法时抛出；只点名变量，绝不回显它的值。 */
export class DockerProxyConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DockerProxyConfigError'
  }
}

export interface DockerClientConfig {
  baseUrl: string
  token: string
}

/** 从环境读 `DOCKER_PROXY_URL` 与 `DOCKER_PROXY_TOKEN`；缺一个就 fail closed。 */
export function loadDockerClientConfig(env: NodeJS.ProcessEnv = process.env): DockerClientConfig {
  const rawUrl = env.DOCKER_PROXY_URL
  if (rawUrl === undefined || rawUrl === '') {
    throw new DockerProxyConfigError('DOCKER_PROXY_URL is required for the docker runtime driver')
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new DockerProxyConfigError('DOCKER_PROXY_URL must be an absolute http(s) URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DockerProxyConfigError('DOCKER_PROXY_URL must be an absolute http(s) URL')
  }
  // 凭据只许走 DOCKER_PROXY_TOKEN；URL 里的 userinfo 会进错误信息/日志，直接拒绝。
  if (parsed.username !== '' || parsed.password !== '') {
    throw new DockerProxyConfigError('DOCKER_PROXY_URL must not embed credentials')
  }
  const token = env.DOCKER_PROXY_TOKEN
  if (token === undefined || token === '') {
    throw new DockerProxyConfigError('DOCKER_PROXY_TOKEN is required for the docker runtime driver')
  }
  return { baseUrl: rawUrl.replace(/\/+$/, ''), token }
}

/** 把令牌从任意文本里抹掉（纵深防御：上游错误信息可能回显请求头）。 */
function redact(value: string, token: string): string {
  if (token === '') return value
  return value.split(token).join('[redacted]')
}

function errorMessage(status: number, rawBody: string, token: string): string {
  let message = ''
  try {
    const parsed: unknown = JSON.parse(rawBody)
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'message' in parsed &&
      typeof (parsed as { message: unknown }).message === 'string'
    ) {
      message = (parsed as { message: string }).message
    }
  } catch {
    message = rawBody
  }
  if (message === '') message = `docker proxy returned HTTP ${status}`
  const redacted = redact(message, token)
  return redacted.length > MAX_ERROR_MESSAGE_LENGTH ? `${redacted.slice(0, MAX_ERROR_MESSAGE_LENGTH)}…` : redacted
}

/** 创建受限 Docker API 客户端。 */
export function createDockerClient(options: DockerClientOptions): DockerClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, '')
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  function buildInit(method: string, body: unknown, accept: string): RequestInit {
    const headers: Record<string, string> = {
      [TOKEN_HEADER]: options.token,
      accept,
    }
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    }
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    return init
  }

  function assertOriginForm(path: string): void {
    if (!path.startsWith('/') || path.startsWith('//')) {
      throw new Error('docker client: request path must be origin-form')
    }
  }

  /**
   * 边读边计数并中止超限响应，避免恶意/异常容器用超大响应撑爆网关内存。
   * 先看 content-length（chunked 响应没有该头），再在流式读取时重复校验。
   */
  async function readBoundedBody(response: Response, limit: number): Promise<Buffer> {
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > limit) {
      await response.body?.cancel()
      throw new Error(`docker client: response exceeds ${limit} bytes`)
    }
    const chunks: Buffer[] = []
    let total = 0
    if (response.body !== null) {
      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > limit) {
          await reader.cancel()
          throw new Error(`docker client: response exceeds ${limit} bytes`)
        }
        chunks.push(Buffer.from(value))
      }
    }
    return Buffer.concat(chunks)
  }

  /**
   * 读取错误响应的**前缀**用于拼错误信息：只读有限字节后取消流，绝不因错误体过大
   * 而把真实状态码变成 generic Error。读取失败按空体处理。
   */
  async function readErrorPrefix(response: Response): Promise<string> {
    if (response.body === null) return ''
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    try {
      while (total < MAX_ERROR_BODY_BYTES) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = Buffer.from(value)
        const remaining = MAX_ERROR_BODY_BYTES - total
        chunks.push(chunk.subarray(0, remaining))
        total += Math.min(chunk.length, remaining)
        if (chunk.length > remaining) {
          await reader.cancel()
          break
        }
      }
    } catch {
      // 错误体只是诊断信息，读失败不影响抛出带真实 status 的 DockerApiError。
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  return {
    async request<T>(method: string, path: string, body?: unknown): Promise<T> {
      assertOriginForm(path)

      const response = await fetchImpl(`${baseUrl}${path}`, buildInit(method, body, 'application/json'))
      const text = await response.text()

      if (!response.ok) {
        throw new DockerApiError(response.status, errorMessage(response.status, text, options.token))
      }
      if (text === '') return undefined as T
      try {
        return JSON.parse(text) as T
      } catch {
        // Docker 的 `/_ping` 返回纯文本 "OK"；其余 2xx 接口都应返回 JSON。
        return undefined as T
      }
    },

    async requestRaw(method: string, path: string): Promise<Buffer> {
      assertOriginForm(path)

      const response = await fetchImpl(`${baseUrl}${path}`, buildInit(method, undefined, '*/*'))
      const bytes = await readBoundedBody(response, MAX_RAW_RESPONSE_BYTES)

      if (!response.ok) {
        throw new DockerApiError(
          response.status,
          errorMessage(response.status, bytes.toString('utf8'), options.token),
        )
      }
      return bytes
    },

    async requestBinary(
      method: string,
      path: string,
      body: Buffer,
      contentType: string,
    ): Promise<Buffer> {
      assertOriginForm(path)
      if (method !== 'GET' && method !== 'PUT') {
        throw new Error('docker client: requestBinary only supports GET and PUT')
      }

      const headers: Record<string, string> = {
        [TOKEN_HEADER]: options.token,
        accept: '*/*',
      }
      const init: RequestInit = {
        method,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      }
      // 只有带请求体（PUT）时才声明 content-type；GET archive 没有请求体。
      if (method === 'PUT') {
        headers['content-type'] = contentType
        headers['content-length'] = String(body.length)
        init.body = body
      }

      const response = await fetchImpl(`${baseUrl}${path}`, init)
      // 先判状态再读体：错误响应可能很大，不能被成功路径的字节上限变成 generic Error。
      if (!response.ok) {
        throw new DockerApiError(
          response.status,
          errorMessage(response.status, await readErrorPrefix(response), options.token),
        )
      }
      return readBoundedBody(response, MAX_BINARY_RESPONSE_BYTES)
    },
  }
}

/**
 * 就绪检查用：按环境配置探测 docker-proxy 的 `GET /_ping`（代理白名单允许）。
 * 配置缺失、网络错误与非 2xx 一律返回 false；不抛出、不记录令牌。
 */
export async function pingDockerProxyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 2000,
): Promise<boolean> {
  try {
    const { baseUrl, token } = loadDockerClientConfig(env)
    const client = createDockerClient({ baseUrl, token, timeoutMs })
    await client.request('GET', '/_ping')
    return true
  } catch {
    return false
  }
}
