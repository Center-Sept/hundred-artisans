import {
  constants,
  createPublicKey,
  verify as cryptoVerify,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto'

/**
 * 最小 OIDC ID Token 验签实现（不引入 jose 等依赖）。
 *
 * 只接受非对称算法白名单；`none` 与 HS*（对称密钥）一律拒绝——HS* 会把
 * JWKS 里公开的公钥当成 HMAC 密钥，是经典算法混淆攻击面。RSA/EC 公钥通过
 * `crypto.createPublicKey({ format: 'jwk' })` 导入，PS* 用 PSS 填充 + 摘要长度
 * 盐，ES* 的签名是 IEEE P1363（r||s），不是 DER。
 *
 * claim 校验：iss 严格相等、aud 必须包含 client_id（多 aud 时 azp 必须等于
 * client_id）、exp/iat/nbf 允许 60s 时钟偏差、nonce 必须匹配、sub 非空。
 */

export const JWS_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
] as const

export type JwsAlgorithm = (typeof JWS_ALGORITHMS)[number]

/** 允许的时钟偏差（秒）。 */
export const JWT_CLOCK_TOLERANCE_SECONDS = 60

export type JwtErrorCode =
  | 'jwt_malformed'
  | 'jwt_unsupported_alg'
  | 'jwt_unknown_key'
  | 'jwt_bad_signature'
  | 'jwt_bad_issuer'
  | 'jwt_bad_audience'
  | 'jwt_bad_nonce'
  | 'jwt_expired'
  | 'jwt_bad_time'
  | 'jwt_missing_subject'

export class JwtError extends Error {
  readonly code: JwtErrorCode

  constructor(code: JwtErrorCode, message: string = code) {
    super(message)
    this.name = 'JwtError'
    this.code = code
  }
}

export interface Jwk {
  kty: string
  kid?: string
  use?: string
  alg?: string
  crv?: string
  n?: string
  e?: string
  x?: string
  y?: string
  [key: string]: unknown
}

export interface IdTokenClaims {
  iss: string
  sub: string
  aud: string | string[]
  exp: number
  iat?: number
  nbf?: number
  nonce?: string
  azp?: string
  [key: string]: unknown
}

const HASH_BY_ALG: Record<JwsAlgorithm, string> = {
  RS256: 'sha256',
  RS384: 'sha384',
  RS512: 'sha512',
  PS256: 'sha256',
  PS384: 'sha384',
  PS512: 'sha512',
  ES256: 'sha256',
  ES384: 'sha384',
}

function isAllowedAlg(value: unknown): value is JwsAlgorithm {
  return typeof value === 'string' && (JWS_ALGORITHMS as readonly string[]).includes(value)
}

/** 严格 base64url：拒绝标准 base64 的 `+`/`/` 与空白，避免宽松解码歧义。 */
function base64UrlDecode(segment: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new JwtError('jwt_malformed', 'segment is not base64url')
  }
  return Buffer.from(segment.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

function base64UrlJson(segment: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(base64UrlDecode(segment).toString('utf8'))
  } catch (error) {
    if (error instanceof JwtError) throw error
    throw new JwtError('jwt_malformed', 'segment is not JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new JwtError('jwt_malformed', 'segment is not a JSON object')
  }
  return parsed as Record<string, unknown>
}

interface DecodedJws {
  header: Record<string, unknown>
  claims: Record<string, unknown>
  signingInput: Buffer
  signature: Buffer
}

/** 解码紧凑 JWS（不做任何信任判断）。 */
export function decodeJws(token: string): DecodedJws {
  const parts = token.split('.')
  if (parts.length !== 3) throw new JwtError('jwt_malformed', 'compact JWS must have three parts')
  const [headerPart, claimsPart, signaturePart] = parts as [string, string, string]
  return {
    header: base64UrlJson(headerPart),
    claims: base64UrlJson(claimsPart),
    signingInput: Buffer.from(`${headerPart}.${claimsPart}`),
    signature: base64UrlDecode(signaturePart),
  }
}

function keyMatchesAlgorithm(jwk: Jwk, alg: JwsAlgorithm): boolean {
  if (alg.startsWith('RS') || alg.startsWith('PS')) return jwk.kty === 'RSA'
  if (alg === 'ES256') return jwk.kty === 'EC' && jwk.crv === 'P-256'
  if (alg === 'ES384') return jwk.kty === 'EC' && jwk.crv === 'P-384'
  return false
}

function importKey(jwk: Jwk): KeyObject {
  return createPublicKey({ key: jwk as JsonWebKey, format: 'jwk' })
}

function verifySignature(
  alg: JwsAlgorithm,
  key: KeyObject,
  signingInput: Buffer,
  signature: Buffer,
): boolean {
  const hash = HASH_BY_ALG[alg]
  try {
    if (alg.startsWith('PS')) {
      return cryptoVerify(
        hash,
        signingInput,
        {
          key,
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
        },
        signature,
      )
    }
    if (alg.startsWith('ES')) {
      return cryptoVerify(hash, signingInput, { key, dsaEncoding: 'ieee-p1363' }, signature)
    }
    return cryptoVerify(
      hash,
      signingInput,
      { key, padding: constants.RSA_PKCS1_PADDING },
      signature,
    )
  } catch {
    return false
  }
}

export interface VerifyIdTokenOptions {
  /** 期望的 issuer（已规范化，去尾斜杠）。 */
  issuer: string
  clientId: string
  /** 发起授权时生成的 nonce；必须与 ID Token 一致。 */
  nonce: string
  /** 当前时间（毫秒）；测试注入。 */
  nowMs?: number
  toleranceSeconds?: number
}

/**
 * 用一组 JWKS 公钥验证 ID Token。只有签名通过且 claims 全部符合预期才返回。
 *
 * 未提供 kid 时（少见）会尝试集合中所有类型匹配的密钥；提供 kid 但集合里
 * 没有对应项时抛 `jwt_unknown_key`，由调用方决定是否触发一次限频重取。
 */
export function verifyIdToken(
  token: string,
  jwks: readonly Jwk[],
  options: VerifyIdTokenOptions,
): IdTokenClaims {
  const { header, claims, signingInput, signature } = decodeJws(token)

  const alg = header.alg
  if (!isAllowedAlg(alg)) throw new JwtError('jwt_unsupported_alg')
  // 我们不认识任何 JWS 扩展；带 crit 的 token 必须拒绝（RFC 7515 §4.1.11）。
  if (header.crit !== undefined) throw new JwtError('jwt_unsupported_alg')

  const headerKid = typeof header.kid === 'string' ? header.kid : undefined
  const candidates = jwks.filter(
    (jwk) =>
      keyMatchesAlgorithm(jwk, alg) &&
      (headerKid === undefined || jwk.kid === headerKid) &&
      (jwk.use === undefined || jwk.use === 'sig'),
  )
  if (candidates.length === 0) {
    if (headerKid !== undefined) throw new JwtError('jwt_unknown_key')
    throw new JwtError('jwt_bad_signature')
  }

  let signatureOk = false
  for (const jwk of candidates) {
    try {
      if (verifySignature(alg, importKey(jwk), signingInput, signature)) {
        signatureOk = true
        break
      }
    } catch {
      // 非法 JWK 直接跳过；集合里其余密钥仍可尝试。
    }
  }
  if (!signatureOk) throw new JwtError('jwt_bad_signature')

  const tolerance = options.toleranceSeconds ?? JWT_CLOCK_TOLERANCE_SECONDS
  const nowSeconds =
    (options.nowMs ?? Date.now()) / 1000

  if (claims.iss !== options.issuer) throw new JwtError('jwt_bad_issuer')

  const audience = claims.aud
  const audiences =
    typeof audience === 'string'
      ? [audience]
      : Array.isArray(audience) && audience.every((item) => typeof item === 'string')
        ? (audience as string[])
        : null
  if (audiences === null || !audiences.includes(options.clientId)) {
    throw new JwtError('jwt_bad_audience')
  }
  if (audiences.length > 1 && claims.azp !== options.clientId) {
    throw new JwtError('jwt_bad_audience')
  }
  if (claims.azp !== undefined && claims.azp !== options.clientId) {
    throw new JwtError('jwt_bad_audience')
  }

  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) {
    throw new JwtError('jwt_bad_time')
  }
  if (nowSeconds > claims.exp + tolerance) throw new JwtError('jwt_expired')
  if (claims.iat !== undefined) {
    if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat)) {
      throw new JwtError('jwt_bad_time')
    }
    if (claims.iat > nowSeconds + tolerance) throw new JwtError('jwt_bad_time')
  }
  if (claims.nbf !== undefined) {
    if (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf)) {
      throw new JwtError('jwt_bad_time')
    }
    if (claims.nbf > nowSeconds + tolerance) throw new JwtError('jwt_bad_time')
  }

  if (claims.nonce !== options.nonce) throw new JwtError('jwt_bad_nonce')

  if (typeof claims.sub !== 'string' || claims.sub === '') {
    throw new JwtError('jwt_missing_subject')
  }

  return claims as IdTokenClaims
}
