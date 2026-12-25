import { constants, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto'
import { expect, test } from 'vitest'
import { verifyIdToken, type Jwk, type JwsAlgorithm } from '../src/sso/jwt'

const NOW = Date.parse('2026-12-10T08:00:00.000Z')
const ISSUER = 'https://idp.example.com'
const CLIENT_ID = 'hundred-artisans'
const NONCE = 'nonce-123'

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })

function jwkOf(key: KeyObject, kid: string): Jwk {
  return { ...(key.export({ format: 'jwk' }) as Jwk), kid, use: 'sig' }
}

const RSA_JWK = jwkOf(rsa.publicKey, 'rsa-1')
const EC_JWK = jwkOf(ec.publicKey, 'ec-1')

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    sub: 'user-1',
    aud: CLIENT_ID,
    exp: NOW / 1000 + 300,
    iat: NOW / 1000 - 10,
    nonce: NONCE,
    ...overrides,
  }
}

function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  key: KeyObject,
  alg: JwsAlgorithm,
): string {
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url')
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`)
  const hash = alg.endsWith('256') ? 'sha256' : alg.endsWith('384') ? 'sha384' : 'sha512'
  let signature: Buffer
  if (alg.startsWith('PS')) {
    signature = cryptoSign(hash, signingInput, {
      key,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    })
  } else if (alg.startsWith('ES')) {
    signature = cryptoSign(hash, signingInput, { key, dsaEncoding: 'ieee-p1363' })
  } else {
    signature = cryptoSign(hash, signingInput, { key })
  }
  return `${encodedHeader}.${encodedPayload}.${signature.toString('base64url')}`
}

function options() {
  return { issuer: ISSUER, clientId: CLIENT_ID, nonce: NONCE, nowMs: NOW }
}

test('RS256: a valid token verifies and returns its claims', () => {
  const token = signJwt({ alg: 'RS256', kid: 'rsa-1', typ: 'JWT' }, claims(), rsa.privateKey, 'RS256')
  const result = verifyIdToken(token, [RSA_JWK], options())
  expect(result.sub).toBe('user-1')
  expect(result.iss).toBe(ISSUER)
  expect(result.nonce).toBe(NONCE)
})

test('PS256 and ES256 also verify (PSS padding and raw r||s signatures)', () => {
  const ps = signJwt({ alg: 'PS256', kid: 'rsa-1' }, claims(), rsa.privateKey, 'PS256')
  expect(verifyIdToken(ps, [RSA_JWK], options()).sub).toBe('user-1')

  const es = signJwt({ alg: 'ES256', kid: 'ec-1' }, claims(), ec.privateKey, 'ES256')
  expect(verifyIdToken(es, [EC_JWK], options()).sub).toBe('user-1')
})

test('tampered payload breaks the signature', () => {
  const token = signJwt({ alg: 'RS256', kid: 'rsa-1' }, claims(), rsa.privateKey, 'RS256')
  const [header, , signature] = token.split('.')
  const tamperedPayload = Buffer.from(
    JSON.stringify(claims({ sub: 'attacker' })),
  ).toString('base64url')
  expect(() =>
    verifyIdToken(`${header}.${tamperedPayload}.${signature}`, [RSA_JWK], options()),
  ).toThrowError(expect.objectContaining({ code: 'jwt_bad_signature' }))
})

test('none and HS256 are rejected; tokens with crit are rejected', () => {
  const payload = Buffer.from(JSON.stringify(claims())).toString('base64url')
  const noneHeader = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')
  expect(() => verifyIdToken(`${noneHeader}.${payload}.AA`, [RSA_JWK], options())).toThrowError(
    expect.objectContaining({ code: 'jwt_unsupported_alg' }),
  )

  const hsToken = signJwt({ alg: 'HS256', kid: 'rsa-1' }, claims(), rsa.privateKey, 'RS256')
  expect(() => verifyIdToken(hsToken, [RSA_JWK], options())).toThrowError(
    expect.objectContaining({ code: 'jwt_unsupported_alg' }),
  )

  const crit = signJwt(
    { alg: 'RS256', kid: 'rsa-1', crit: ['exp'] },
    claims(),
    rsa.privateKey,
    'RS256',
  )
  expect(() => verifyIdToken(crit, [RSA_JWK], options())).toThrowError(
    expect.objectContaining({ code: 'jwt_unsupported_alg' }),
  )
})

test('issuer, audience, azp and nonce are enforced', () => {
  const wrongIssuer = signJwt(
    { alg: 'RS256', kid: 'rsa-1' },
    claims({ iss: 'https://other.example.com' }),
    rsa.privateKey,
    'RS256',
  )
  expect(() => verifyIdToken(wrongIssuer, [RSA_JWK], options())).toThrowError(
    expect.objectContaining({ code: 'jwt_bad_issuer' }),
  )

  const wrongAud = signJwt(
    { alg: 'RS256', kid: 'rsa-1' },
    claims({ aud: 'someone-else' }),
    rsa.privateKey,
    'RS256',
  )
  expect(() => verifyIdToken(wrongAud, [RSA_JWK], options())).toThrowError(
    expect.objectContaining({ code: 'jwt_bad_audience' }),
  )

  const multiAudNoAzp = signJwt(
    { alg: 'RS256', kid: 'rsa-1' },
    claims({ aud: [CLIENT_ID, 'other'] }),
    rsa.privateKey,
    'RS256',
  )
  expect(() => verifyIdToken(multiAudNoAzp, [RSA_JWK], options())).toThrowError(
    expect.objectContaining({ code: 'jwt_bad_audience' }),
  )

  const multiAudWithAzp = signJwt(
    { alg: 'RS256', kid: 'rsa-1' },
    claims({ aud: [CLIENT_ID, 'other'], azp: CLIENT_ID }),
    rsa.privateKey,
    'RS256',
  )
  expect(verifyIdToken(multiAudWithAzp, [RSA_JWK], options()).sub).toBe('user-1')

  const wrongNonce = signJwt(
    { alg: 'RS256', kid: 'rsa-1' },
    claims({ nonce: 'replayed' }),
    rsa.privateKey,
    'RS256',
  )
  expect(() => verifyIdToken(wrongNonce, [RSA_JWK], options())).toThrowError(
    expect.objectContaining({ code: 'jwt_bad_nonce' }),
  )
})

test('expired tokens and far-future iat are rejected; small skew is tolerated', () => {
  const expired = signJwt(
    { alg: 'RS256', kid: 'rsa-1' },
    claims({ exp: NOW / 1000 - 61 }),
    rsa.privateKey,
    'RS256',
  )
  expect(() => verifyIdToken(expired, [RSA_JWK], options())).toThrowError(
    expect.objectContaining({ code: 'jwt_expired' }),
  )

  const slightSkew = signJwt(
    { alg: 'RS256', kid: 'rsa-1' },
    claims({ exp: NOW / 1000 - 30 }),
    rsa.privateKey,
    'RS256',
  )
  expect(verifyIdToken(slightSkew, [RSA_JWK], options()).sub).toBe('user-1')

  const futureIat = signJwt(
    { alg: 'RS256', kid: 'rsa-1' },
    claims({ iat: NOW / 1000 + 120 }),
    rsa.privateKey,
    'RS256',
  )
  expect(() => verifyIdToken(futureIat, [RSA_JWK], options())).toThrowError(
    expect.objectContaining({ code: 'jwt_bad_time' }),
  )
})

test('unknown kid and key-type mismatch fail closed', () => {
  const unknownKid = signJwt(
    { alg: 'RS256', kid: 'rotated' },
    claims(),
    rsa.privateKey,
    'RS256',
  )
  expect(() => verifyIdToken(unknownKid, [RSA_JWK], options())).toThrowError(
    expect.objectContaining({ code: 'jwt_unknown_key' }),
  )

  // kid 匹配但密钥类型与 alg 不符：集合里没有可用于 RS256 的候选密钥。
  const rsaToken = signJwt({ alg: 'RS256', kid: 'ec-1' }, claims(), rsa.privateKey, 'RS256')
  expect(() => verifyIdToken(rsaToken, [EC_JWK], options())).toThrowError(
    expect.objectContaining({ code: 'jwt_unknown_key' }),
  )
})

test('missing sub and malformed compact JWS are rejected', () => {
  const noSub = signJwt(
    { alg: 'RS256', kid: 'rsa-1' },
    claims({ sub: '' }),
    rsa.privateKey,
    'RS256',
  )
  expect(() => verifyIdToken(noSub, [RSA_JWK], options())).toThrowError(
    expect.objectContaining({ code: 'jwt_missing_subject' }),
  )

  expect(() => verifyIdToken('only.two', [RSA_JWK], options())).toThrowError(
    expect.objectContaining({ code: 'jwt_malformed' }),
  )
})
