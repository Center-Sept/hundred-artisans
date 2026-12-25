import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns'
import type { LookupFunction } from 'node:net'
import type { SecretRecord } from '../secrets/crypto.js'

const SECRET_PREFIX = 'whsec_'
const NONCE_BYTES = 12

/** 订阅签名密钥：`whsec_` + 32 字节随机数的 base64url。 */
export function generateWebhookSecret(): string {
  return `${SECRET_PREFIX}${randomBytes(32).toString('base64url')}`
}

/** AAD 绑定订阅 id：密文被挪到别的订阅下时解密必然失败。 */
function additionalData(subscriptionId: number): Buffer {
  return Buffer.from(`webhook:${subscriptionId}`)
}

export function encryptWebhookSecret(
  key: Buffer,
  subscriptionId: number,
  secret: string,
): SecretRecord {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(additionalData(subscriptionId))
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
  return { nonce, ciphertext, tag: cipher.getAuthTag() }
}

export function decryptWebhookSecret(
  key: Buffer,
  subscriptionId: number,
  record: SecretRecord,
): string {
  const decipher = createDecipheriv('aes-256-gcm', key, record.nonce)
  decipher.setAAD(additionalData(subscriptionId))
  decipher.setAuthTag(record.tag)
  const plaintext = Buffer.concat([decipher.update(record.ciphertext), decipher.final()])
  return plaintext.toString('utf8')
}

/**
 * Stripe 风格的签名头：`t=<unix>,v1=<hex>`，对 `<t>.<body>` 做 HMAC-SHA256。
 * 接收方应校验时间戳窗口（建议 5 分钟）并先比较签名再解析正文。
 */
export function signWebhookPayload(
  secret: string,
  timestamp: number,
  body: string,
): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
  return `t=${timestamp},v1=${mac}`
}

export interface WebhookUrlPolicy {
  /** 允许 http://（默认只允许 https，本地/内网联调才显式打开）。 */
  allowHttp: boolean
  /** 允许解析到回环/私网/链路本地地址（默认关闭，防 SSRF）。 */
  allowPrivate: boolean
}

export type WebhookUrlCheck =
  | { ok: true; url: URL }
  | { ok: false; reason: 'invalid_url' | 'unsupported_scheme' | 'url_userinfo' | 'http_not_allowed' }

/** 创建/更新时只做语法与协议检查；地址解析在每次投递前做。 */
export function checkWebhookUrl(raw: string, policy: WebhookUrlPolicy): WebhookUrlCheck {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) {
    return { ok: false, reason: 'invalid_url' }
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: 'invalid_url' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'unsupported_scheme' }
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: 'url_userinfo' }
  }
  if (url.protocol === 'http:' && !policy.allowHttp) {
    return { ok: false, reason: 'http_not_allowed' }
  }
  if (url.hostname === '') return { ok: false, reason: 'invalid_url' }
  return { ok: true, url }
}

function ipv4IsPublic(address: string): boolean {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false
  }
  const [a, b, c] = parts
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false
  if (a === 198 && (b === 18 || b === 19)) return false
  if (a === 198 && b === 51 && c === 100) return false
  if (a === 203 && b === 0 && c === 113) return false
  if (a >= 224) return false
  return true
}

/** 只覆盖常见保留网段；IPv6 一律按前缀保守判断，未知前缀按公网处理。 */
function ipv6IsPublic(address: string): boolean {
  const lower = address.toLowerCase()
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped !== null) return ipv4IsPublic(mapped[1])
  if (lower === '::' || lower === '::1') return false
  const first = lower.startsWith('::') ? 0 : Number.parseInt(lower.split(':')[0], 16)
  if (Number.isNaN(first)) return false
  if ((first & 0xfe00) === 0xfc00) return false // fc00::/7
  if ((first & 0xffc0) === 0xfe80) return false // fe80::/10
  if ((first & 0xff00) === 0xff00) return false // ff00::/8
  if (first === 0x2001 && lower.startsWith('2001:db8:')) return false // 文档网段
  if (first === 0x2002) return false // 6to4，避免绕过 IPv4 判断
  return true
}

export function isPublicAddress(address: string): boolean {
  return address.includes(':') ? ipv6IsPublic(address) : ipv4IsPublic(address)
}

/**
 * 把 DNS 解析限制在公网地址上，并把校验过的地址直接交给连接层，
 * 避免「先解析校验、再解析连接」之间被 DNS rebinding 换地址。
 */
export function createGuardedLookup(policy: WebhookUrlPolicy): LookupFunction {
  return ((hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error !== null) {
        callback(error)
        return
      }
      if (addresses.length === 0) {
        callback(new Error('dns_empty'))
        return
      }
      if (!policy.allowPrivate) {
        for (const entry of addresses) {
          if (!isPublicAddress(entry.address)) {
            callback(new Error('address_blocked'))
            return
          }
        }
      }
      if (options.all === true) callback(null, addresses)
      else callback(null, addresses[0].address, addresses[0].family)
    })
  }) as unknown as LookupFunction
}
