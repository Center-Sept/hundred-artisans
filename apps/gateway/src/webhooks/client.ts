import { request as httpRequest, type RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createGuardedLookup, type WebhookUrlPolicy } from './security.js'

export interface WebhookPostInput {
  url: URL
  body: string
  headers: Record<string, string>
  policy: WebhookUrlPolicy
  timeoutMs: number
}

export interface WebhookPostResult {
  ok: boolean
  status?: number
  /** 固定错误码；不含目标地址、URL 或响应正文。 */
  error?: string
}

const MAX_RESPONSE_BYTES = 4096

/**
 * 单次投递：不跟随重定向、限制响应读取量、DNS 解析与连接使用同一结果
 * （防 SSRF 与 rebinding）。任何异常都折叠成固定错误码。
 */
export function postWebhook(input: WebhookPostInput): Promise<WebhookPostResult> {
  return new Promise((resolve) => {
    const { url } = input
    const isHttps = url.protocol === 'https:'
    const options: RequestOptions = {
      method: 'POST',
      protocol: url.protocol,
      // URL.hostname 对 IPv6 字面量带方括号；Node 的连接层要裸地址。
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port === '' ? undefined : Number(url.port),
      path: `${url.pathname}${url.search}`,
      headers: {
        ...input.headers,
        'content-length': Buffer.byteLength(input.body),
      },
      // 每次投递新建连接，确保 lookup 的校验结果就是本次实际连接的地址。
      agent: false,
      lookup: createGuardedLookup(input.policy),
    }
    let settled = false
    const finish = (result: WebhookPostResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    const request = (isHttps ? httpsRequest : httpRequest)(options, (response) => {
      const status = response.statusCode ?? 0
      let seen = 0
      response.on('data', (chunk: Buffer) => {
        seen += chunk.length
        if (seen > MAX_RESPONSE_BYTES) response.destroy()
      })
      response.on('end', () => {
        if (status >= 200 && status < 300) finish({ ok: true, status })
        else finish({ ok: false, status, error: `http_${status}` })
      })
      // 超过读取上限被主动 destroy 时不会触发 end；状态码已经拿到，按状态收尾。
      response.on('close', () => {
        if (status >= 200 && status < 300) finish({ ok: true, status })
        else finish({ ok: false, status, error: `http_${status}` })
      })
      response.on('error', () => finish({ ok: false, status, error: 'response_error' }))
    })
    request.setTimeout(input.timeoutMs, () => {
      request.destroy(new Error('timeout'))
    })
    request.on('error', (error: NodeJS.ErrnoException) => {
      const message = error.message
      if (message === 'timeout' || message === 'address_blocked' || message === 'dns_empty') {
        finish({ ok: false, error: message })
        return
      }
      const code = error.code
      finish({
        ok: false,
        error: code !== undefined && /^[A-Z0-9_]+$/.test(code) ? code.toLowerCase() : 'network_error',
      })
    })
    request.end(input.body)
  })
}
