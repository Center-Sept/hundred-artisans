import { createHash } from 'node:crypto'
import type { OidcTokenAuthMethod } from '@hundred-artisans/shared'
import {
  JwtError,
  verifyIdToken as verifyIdTokenWithJwks,
  type IdTokenClaims,
  type Jwk,
} from './jwt.js'

/**
 * OIDC 客户端：discovery、授权 URL、code 交换、JWKS 与 ID Token 校验。
 *
 * 出站策略：只要求绝对 http(s)、无 userinfo、长度受限；不封禁私网地址
 * （企业内网 IdP 是常态），http 仅 `HA_SSO_ALLOW_HTTP=1`（dev/E2E）放行。
 * 不跟随重定向、请求超时、响应体上限；错误只带固定码/主机名，绝不回显 IdP 响应体
 * （其中可能含 code/token）。
 */

export type OidcErrorCode =
  | 'oidc_invalid_issuer'
  | 'oidc_invalid_metadata'
  | 'oidc_discovery_failed'
  | 'oidc_token_failed'
  | 'oidc_token_response_invalid'
  | 'oidc_jwks_failed'
  | 'oidc_jwks_invalid'
  | 'oidc_response_too_large'
  | 'oidc_network'

export class OidcError extends Error {
  readonly code: OidcErrorCode

  constructor(code: OidcErrorCode, message: string = code) {
    super(message)
    this.name = 'OidcError'
    this.code = code
  }
}

export interface OidcMetadata {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
}

const DEFAULT_DISCOVERY_TTL_MS = 60 * 60 * 1000
const DEFAULT_JWKS_TTL_MS = 60 * 60 * 1000
/** 未知 kid 触发的 JWKS 重取冷却：既能跟上密钥轮换，又限制出站放大。 */
export const JWKS_REFETCH_COOLDOWN_MS = 60 * 1000
const DISCOVERY_MAX_BYTES = 256 * 1024
const JWKS_MAX_BYTES = 256 * 1024
const TOKEN_MAX_BYTES = 64 * 1024
const MAX_URL_LENGTH = 2048

export interface OidcClientOptions {
  /** 测试注入；缺省用全局 fetch。 */
  fetchImpl?: typeof fetch
  /** 测试注入时钟。 */
  now?: () => Date
  /** true 时允许 http://（仅 dev/E2E；生产必须 https）。 */
  allowHttp?: boolean
  discoveryTtlMs?: number
  jwksTtlMs?: number
  requestTimeoutMs?: number
  tokenTimeoutMs?: number
}

/** 严格规范化 issuer：绝对 URL、无 userinfo/query/fragment、去尾斜杠。 */
export function normalizeIssuer(raw: string, allowHttp: boolean): string {
  if (typeof raw !== 'string' || raw === '' || raw.length > MAX_URL_LENGTH) {
    throw new OidcError('oidc_invalid_issuer')
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new OidcError('oidc_invalid_issuer')
  }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    throw new OidcError('oidc_invalid_issuer')
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '' || url.search !== '') {
    throw new OidcError('oidc_invalid_issuer')
  }
  const normalized = url.toString().replace(/\/+$/, '')
  if (normalized === '') throw new OidcError('oidc_invalid_issuer')
  return normalized
}

function validateEndpoint(raw: unknown, allowHttp: boolean): string {
  if (typeof raw !== 'string' || raw === '' || raw.length > MAX_URL_LENGTH) {
    throw new OidcError('oidc_invalid_metadata')
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new OidcError('oidc_invalid_metadata')
  }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    throw new OidcError('oidc_invalid_metadata')
  }
  if (url.username !== '' || url.password !== '') throw new OidcError('oidc_invalid_metadata')
  return url.toString()
}

/** 管理台连通性测试展示用：失败时返回 'invalid'，不泄露完整 URL。 */
export function endpointHost(raw: string): string {
  try {
    return new URL(raw).host
  } catch {
    return 'invalid'
  }
}

/** PKCE S256：base64url(sha256(verifier))。 */
export function codeChallengeS256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) {
    const text = await response.text()
    if (Buffer.byteLength(text) > maxBytes) throw new OidcError('oidc_response_too_large')
    return text
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new OidcError('oidc_response_too_large')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
}

export interface AuthorizeUrlInput {
  metadata: OidcMetadata
  clientId: string
  redirectUri: string
  scopes: readonly string[]
  state: string
  nonce: string
  codeChallenge: string
}

export function buildAuthorizeUrl(input: AuthorizeUrlInput): string {
  const url = new URL(input.metadata.authorization_endpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', input.clientId)
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('scope', input.scopes.join(' '))
  url.searchParams.set('state', input.state)
  url.searchParams.set('nonce', input.nonce)
  url.searchParams.set('code_challenge', input.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

export interface ExchangeCodeInput {
  metadata: OidcMetadata
  clientId: string
  clientSecret: string
  tokenAuthMethod: OidcTokenAuthMethod
  code: string
  redirectUri: string
  codeVerifier: string
}

export interface TokenResult {
  idToken: string
  accessToken: string | undefined
  tokenType: string | undefined
}

export interface VerifyIdTokenInput {
  token: string
  metadata: OidcMetadata
  clientId: string
  nonce: string
  nowMs?: number
}

interface CacheEntry<T> {
  value: T
  fetchedAt: number
}

export class OidcClient {
  readonly #fetch: typeof fetch
  readonly #now: () => Date
  readonly #allowHttp: boolean
  readonly #discoveryTtlMs: number
  readonly #jwksTtlMs: number
  readonly #requestTimeoutMs: number
  readonly #tokenTimeoutMs: number
  readonly #discovery = new Map<string, CacheEntry<OidcMetadata>>()
  readonly #jwks = new Map<string, CacheEntry<Jwk[]>>()

  constructor(options: OidcClientOptions = {}) {
    this.#fetch = options.fetchImpl ?? fetch
    this.#now = options.now ?? (() => new Date())
    this.#allowHttp = options.allowHttp === true
    this.#discoveryTtlMs = options.discoveryTtlMs ?? DEFAULT_DISCOVERY_TTL_MS
    this.#jwksTtlMs = options.jwksTtlMs ?? DEFAULT_JWKS_TTL_MS
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 5_000
    this.#tokenTimeoutMs = options.tokenTimeoutMs ?? 10_000
  }

  get allowHttp(): boolean {
    return this.#allowHttp
  }

  /** issuer 更新后清掉 discovery 缓存；下一轮登录重新取 metadata。 */
  invalidateDiscovery(issuerRaw: string): void {
    try {
      this.#discovery.delete(normalizeIssuer(issuerRaw, this.#allowHttp))
    } catch {
      // 非法 issuer 本来就没有缓存项。
    }
  }

  clearCaches(): void {
    this.#discovery.clear()
    this.#jwks.clear()
  }

  async #fetchJson(
    url: string,
    init: RequestInit | undefined,
    timeoutMs: number,
    maxBytes: number,
    failureCode: OidcErrorCode,
  ): Promise<unknown> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await this.#fetch(url, {
        ...init,
        redirect: 'manual',
        signal: controller.signal,
      })
      if (response.status >= 300 && response.status < 400) {
        throw new OidcError(failureCode, 'redirect not allowed')
      }
      if (!response.ok) throw new OidcError(failureCode, `http ${response.status}`)
      const text = await readCapped(response, maxBytes)
      try {
        return JSON.parse(text) as unknown
      } catch {
        throw new OidcError(failureCode, 'response is not JSON')
      }
    } catch (error) {
      if (error instanceof OidcError) throw error
      throw new OidcError('oidc_network')
    } finally {
      clearTimeout(timer)
    }
  }

  async discover(issuerRaw: string): Promise<OidcMetadata> {
    const issuer = normalizeIssuer(issuerRaw, this.#allowHttp)
    const cached = this.#discovery.get(issuer)
    const nowMs = this.#now().getTime()
    if (cached !== undefined && nowMs - cached.fetchedAt < this.#discoveryTtlMs) {
      return cached.value
    }

    const body = await this.#fetchJson(
      `${issuer}/.well-known/openid-configuration`,
      undefined,
      this.#requestTimeoutMs,
      DISCOVERY_MAX_BYTES,
      'oidc_discovery_failed',
    )
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new OidcError('oidc_invalid_metadata')
    }
    const record = body as Record<string, unknown>
    let metadataIssuer: string
    try {
      metadataIssuer = normalizeIssuer(String(record.issuer ?? ''), this.#allowHttp)
    } catch {
      throw new OidcError('oidc_invalid_metadata')
    }
    if (metadataIssuer !== issuer) throw new OidcError('oidc_invalid_metadata')

    const metadata: OidcMetadata = {
      issuer: metadataIssuer,
      authorization_endpoint: validateEndpoint(record.authorization_endpoint, this.#allowHttp),
      token_endpoint: validateEndpoint(record.token_endpoint, this.#allowHttp),
      jwks_uri: validateEndpoint(record.jwks_uri, this.#allowHttp),
    }
    this.#discovery.set(issuer, { value: metadata, fetchedAt: nowMs })
    return metadata
  }

  async exchangeCode(input: ExchangeCodeInput): Promise<TokenResult> {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    })
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    }
    if (input.tokenAuthMethod === 'client_secret_basic') {
      // RFC 6749 §2.3.1：client_id/secret 先做 form-urlencode 再拼 Basic。
      const encoded = `${encodeURIComponent(input.clientId)}:${encodeURIComponent(input.clientSecret)}`
      headers.authorization = `Basic ${Buffer.from(encoded).toString('base64')}`
    } else {
      params.set('client_id', input.clientId)
      params.set('client_secret', input.clientSecret)
    }

    const body = await this.#fetchJson(
      input.metadata.token_endpoint,
      { method: 'POST', headers, body: params.toString() },
      this.#tokenTimeoutMs,
      TOKEN_MAX_BYTES,
      'oidc_token_failed',
    )
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new OidcError('oidc_token_response_invalid')
    }
    const record = body as Record<string, unknown>
    if (record.error !== undefined) throw new OidcError('oidc_token_failed')
    if (typeof record.id_token !== 'string' || record.id_token === '') {
      throw new OidcError('oidc_token_response_invalid')
    }
    return {
      idToken: record.id_token,
      accessToken: typeof record.access_token === 'string' ? record.access_token : undefined,
      tokenType: typeof record.token_type === 'string' ? record.token_type : undefined,
    }
  }

  async #getJwks(uri: string, force: boolean): Promise<Jwk[]> {
    const cached = this.#jwks.get(uri)
    const nowMs = this.#now().getTime()
    if (cached !== undefined) {
      const fresh = nowMs - cached.fetchedAt < this.#jwksTtlMs
      const refetchAllowed = nowMs - cached.fetchedAt >= JWKS_REFETCH_COOLDOWN_MS
      if (!force && fresh) return cached.value
      if (force && !refetchAllowed) return cached.value
    }

    const body = await this.#fetchJson(
      uri,
      undefined,
      this.#requestTimeoutMs,
      JWKS_MAX_BYTES,
      'oidc_jwks_failed',
    )
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new OidcError('oidc_jwks_invalid')
    }
    const keysRaw = (body as Record<string, unknown>).keys
    if (!Array.isArray(keysRaw)) throw new OidcError('oidc_jwks_invalid')
    const keys = keysRaw.filter(
      (item): item is Jwk =>
        typeof item === 'object' &&
        item !== null &&
        !Array.isArray(item) &&
        typeof (item as { kty?: unknown }).kty === 'string',
    )
    if (keys.length === 0) throw new OidcError('oidc_jwks_invalid')
    this.#jwks.set(uri, { value: keys, fetchedAt: nowMs })
    return keys
  }

  /**
   * 验证 ID Token。未知 kid 时触发一次限频 JWKS 重取再验一次，
   * 其余错误（签名/iss/aud/nonce/时间）直接失败。
   */
  async verifyIdToken(input: VerifyIdTokenInput): Promise<IdTokenClaims> {
    const issuer = normalizeIssuer(input.metadata.issuer, this.#allowHttp)
    const nowMs = input.nowMs ?? this.#now().getTime()
    const options = {
      issuer,
      clientId: input.clientId,
      nonce: input.nonce,
      nowMs,
    }

    const jwks = await this.#getJwks(input.metadata.jwks_uri, false)
    try {
      return verifyIdTokenWithJwks(input.token, jwks, options)
    } catch (error) {
      if (error instanceof JwtError && error.code === 'jwt_unknown_key') {
        const refreshed = await this.#getJwks(input.metadata.jwks_uri, true)
        return verifyIdTokenWithJwks(input.token, refreshed, options)
      }
      throw error
    }
  }
}

export function createOidcClient(options: OidcClientOptions = {}): OidcClient {
  return new OidcClient(options)
}
