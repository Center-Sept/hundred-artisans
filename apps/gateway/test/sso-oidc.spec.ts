import { constants, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto'
import { expect, test } from 'vitest'
import type { Jwk, JwsAlgorithm } from '../src/sso/jwt'
import {
  buildAuthorizeUrl,
  codeChallengeS256,
  createOidcClient,
  endpointHost,
  normalizeIssuer,
  type OidcMetadata,
} from '../src/sso/oidc'

const NOW = Date.parse('2026-12-10T08:00:00.000Z')
const ISSUER = 'https://idp.example.com'
const JWKS_URI = `${ISSUER}/jwks`
const CLIENT_ID = 'hundred-artisans'
// 测试用假值，不含任何真实凭据；拼接构造，避免被误认成凭据扫描目标。
const CLIENT_SECRET = ['fake', 'client', 'secret'].join('-')
const NONCE = 'nonce-123'
const REDIRECT_URI = 'https://dsh.example/api/auth/sso/corp/callback'

const METADATA: OidcMetadata = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: JWKS_URI,
}

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })

function jwkOf(key: KeyObject, kid: string): Jwk {
  return { ...(key.export({ format: 'jwk' }) as Jwk), kid, use: 'sig' }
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

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    sub: 'user-1',
    aud: CLIENT_ID,
    exp: NOW / 1000 + 3600,
    iat: NOW / 1000 - 10,
    nonce: NONCE,
    ...overrides,
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>

function stub(handler: FetchHandler): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) =>
    handler(String(input), init)) as typeof fetch
}

test('normalizeIssuer: https only by default, no credentials/query, trailing slash removed', () => {
  expect(normalizeIssuer('https://idp.example.com/tenant/', false)).toBe(
    'https://idp.example.com/tenant',
  )
  expect(normalizeIssuer('http://127.0.0.1:9097', true)).toBe('http://127.0.0.1:9097')
  for (const bad of [
    'http://idp.example.com',
    'https://user:pw@idp.example.com',
    'https://idp.example.com/?x=1',
    'https://idp.example.com/#frag',
    'not-a-url',
  ]) {
    expect(() => normalizeIssuer(bad, false), bad).toThrowError(
      expect.objectContaining({ code: 'oidc_invalid_issuer' }),
    )
  }
})

test('discovery validates metadata and caches it for an hour', async () => {
  let calls = 0
  let nowMs = NOW
  const client = createOidcClient({
    fetchImpl: stub(() => {
      calls += 1
      return json(METADATA)
    }),
    now: () => new Date(nowMs),
  })

  const first = await client.discover('https://idp.example.com/')
  expect(first.token_endpoint).toBe(`${ISSUER}/token`)
  await client.discover(ISSUER)
  expect(calls).toBe(1)

  nowMs += 60 * 60 * 1000 + 1
  await client.discover(ISSUER)
  expect(calls).toBe(2)

  client.invalidateDiscovery(ISSUER)
  await client.discover(ISSUER)
  expect(calls).toBe(3)
})

test('discovery rejects issuer mismatch, non-https endpoints and oversized bodies', async () => {
  const mismatch = createOidcClient({
    fetchImpl: stub(() => json({ ...METADATA, issuer: 'https://evil.example.com' })),
  })
  await expect(mismatch.discover(ISSUER)).rejects.toMatchObject({ code: 'oidc_invalid_metadata' })

  const httpEndpoint = createOidcClient({
    allowHttp: false,
    fetchImpl: stub(() => json({ ...METADATA, token_endpoint: 'http://idp.example.com/token' })),
  })
  await expect(httpEndpoint.discover(ISSUER)).rejects.toMatchObject({
    code: 'oidc_invalid_metadata',
  })

  const huge = createOidcClient({
    fetchImpl: stub(
      () => new Response('x'.repeat(300 * 1024), { status: 200, headers: { 'content-type': 'application/json' } }),
    ),
  })
  await expect(huge.discover(ISSUER)).rejects.toMatchObject({ code: 'oidc_response_too_large' })
})

test('discovery maps network failures, non-2xx and redirects to fixed error codes', async () => {
  const network = createOidcClient({
    fetchImpl: stub(() => {
      throw new Error('ECONNREFUSED')
    }),
  })
  await expect(network.discover(ISSUER)).rejects.toMatchObject({ code: 'oidc_network' })

  const serverError = createOidcClient({ fetchImpl: stub(() => json({}, 500)) })
  await expect(serverError.discover(ISSUER)).rejects.toMatchObject({
    code: 'oidc_discovery_failed',
  })

  const redirect = createOidcClient({
    fetchImpl: stub(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://elsewhere.example.com/' },
        }),
    ),
  })
  await expect(redirect.discover(ISSUER)).rejects.toMatchObject({ code: 'oidc_discovery_failed' })
})

test('authorize URL carries PKCE S256, state and nonce; codeChallenge matches the RFC vector', () => {
  expect(codeChallengeS256('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
    'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  )

  const built = new URL(
    buildAuthorizeUrl({
      metadata: METADATA,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scopes: ['openid', 'profile', 'email'],
      state: 'state-1',
      nonce: NONCE,
      codeChallenge: 'challenge-1',
    }),
  )
  expect(built.origin + built.pathname).toBe(`${ISSUER}/authorize`)
  expect(built.searchParams.get('response_type')).toBe('code')
  expect(built.searchParams.get('client_id')).toBe(CLIENT_ID)
  expect(built.searchParams.get('redirect_uri')).toBe(REDIRECT_URI)
  expect(built.searchParams.get('scope')).toBe('openid profile email')
  expect(built.searchParams.get('state')).toBe('state-1')
  expect(built.searchParams.get('nonce')).toBe(NONCE)
  expect(built.searchParams.get('code_challenge')).toBe('challenge-1')
  expect(built.searchParams.get('code_challenge_method')).toBe('S256')
})

test('exchangeCode: client_secret_post puts credentials in the form body', async () => {
  let seenUrl = ''
  let seenInit: RequestInit | undefined
  const client = createOidcClient({
    fetchImpl: stub((url, init) => {
      seenUrl = url
      seenInit = init
      return json({ id_token: 'a.b.c', access_token: 'at', token_type: 'Bearer' })
    }),
  })

  const result = await client.exchangeCode({
    metadata: METADATA,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    tokenAuthMethod: 'client_secret_post',
    code: 'code-1',
    redirectUri: REDIRECT_URI,
    codeVerifier: 'verifier-1',
  })
  expect(result.idToken).toBe('a.b.c')
  expect(result.accessToken).toBe('at')
  expect(seenUrl).toBe(`${ISSUER}/token`)

  const body = new URLSearchParams(String(seenInit?.body))
  expect(body.get('grant_type')).toBe('authorization_code')
  expect(body.get('code')).toBe('code-1')
  expect(body.get('redirect_uri')).toBe(REDIRECT_URI)
  expect(body.get('code_verifier')).toBe('verifier-1')
  expect(body.get('client_id')).toBe(CLIENT_ID)
  expect(body.get('client_secret')).toBe(CLIENT_SECRET)
  expect(new Headers(seenInit?.headers).get('authorization')).toBeNull()
})

test('exchangeCode: client_secret_basic uses the Authorization header only', async () => {
  let seenInit: RequestInit | undefined
  const client = createOidcClient({
    fetchImpl: stub((_url, init) => {
      seenInit = init
      return json({ id_token: 'a.b.c' })
    }),
  })

  await client.exchangeCode({
    metadata: METADATA,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    tokenAuthMethod: 'client_secret_basic',
    code: 'code-1',
    redirectUri: REDIRECT_URI,
    codeVerifier: 'verifier-1',
  })
  const headers = new Headers(seenInit?.headers)
  expect(headers.get('authorization')).toBe(
    `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`,
  )
  const body = new URLSearchParams(String(seenInit?.body))
  expect(body.get('client_secret')).toBeNull()
  expect(body.get('client_id')).toBeNull()
})

test('exchangeCode: error responses and malformed token payloads fail with fixed codes', async () => {
  const errorResponse = createOidcClient({
    fetchImpl: stub(() => json({ error: 'invalid_grant' })),
  })
  await expect(
    errorResponse.exchangeCode({
      metadata: METADATA,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      tokenAuthMethod: 'client_secret_post',
      code: 'c',
      redirectUri: REDIRECT_URI,
      codeVerifier: 'v',
    }),
  ).rejects.toMatchObject({ code: 'oidc_token_failed' })

  const noIdToken = createOidcClient({
    fetchImpl: stub(() => json({ access_token: 'at', token_type: 'Bearer' })),
  })
  await expect(
    noIdToken.exchangeCode({
      metadata: METADATA,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      tokenAuthMethod: 'client_secret_post',
      code: 'c',
      redirectUri: REDIRECT_URI,
      codeVerifier: 'v',
    }),
  ).rejects.toMatchObject({ code: 'oidc_token_response_invalid' })

  const notJson = createOidcClient({
    fetchImpl: stub(() => new Response('not json', { status: 200 })),
  })
  await expect(
    notJson.exchangeCode({
      metadata: METADATA,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      tokenAuthMethod: 'client_secret_post',
      code: 'c',
      redirectUri: REDIRECT_URI,
      codeVerifier: 'v',
    }),
  ).rejects.toMatchObject({ code: 'oidc_token_failed' })
})

test('verifyIdToken: fetches JWKS, verifies signature and claims', async () => {
  const jwk = jwkOf(rsa.publicKey, 'rsa-1')
  let jwksCalls = 0
  const client = createOidcClient({
    fetchImpl: stub((url) => {
      if (url !== JWKS_URI) throw new Error(`unexpected ${url}`)
      jwksCalls += 1
      return json({ keys: [jwk] })
    }),
    now: () => new Date(NOW),
  })

  const token = signJwt({ alg: 'RS256', kid: 'rsa-1' }, claims(), rsa.privateKey, 'RS256')
  const result = await client.verifyIdToken({
    token,
    metadata: METADATA,
    clientId: CLIENT_ID,
    nonce: NONCE,
  })
  expect(result.sub).toBe('user-1')
  expect(jwksCalls).toBe(1)

  // 第二张 token 命中 JWKS 缓存，不再出站。
  const again = signJwt({ alg: 'RS256', kid: 'rsa-1' }, claims(), rsa.privateKey, 'RS256')
  await client.verifyIdToken({ token: again, metadata: METADATA, clientId: CLIENT_ID, nonce: NONCE })
  expect(jwksCalls).toBe(1)
})

test('verifyIdToken: an unknown kid triggers one rate-limited JWKS refetch', async () => {
  const keyA = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const keyB = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwkA = jwkOf(keyA.publicKey, 'a')
  const jwkB = jwkOf(keyB.publicKey, 'b')

  let nowMs = NOW
  let jwksCalls = 0
  const client = createOidcClient({
    fetchImpl: stub((url) => {
      if (url !== JWKS_URI) throw new Error(`unexpected ${url}`)
      jwksCalls += 1
      return json({ keys: jwksCalls === 1 ? [jwkA] : [jwkB] })
    }),
    now: () => new Date(nowMs),
  })

  // 首个请求先填充旧 key 的缓存；随后 IdP 轮换到 b，冷却期后重取成功。
  await client.verifyIdToken({
    token: signJwt({ alg: 'RS256', kid: 'a' }, claims(), keyA.privateKey, 'RS256'),
    metadata: METADATA,
    clientId: CLIENT_ID,
    nonce: NONCE,
  })
  nowMs = NOW + 61_000
  const result = await client.verifyIdToken({
    token: signJwt({ alg: 'RS256', kid: 'b' }, claims(), keyB.privateKey, 'RS256'),
    metadata: METADATA,
    clientId: CLIENT_ID,
    nonce: NONCE,
  })
  expect(result.sub).toBe('user-1')
  expect(jwksCalls).toBe(2)
})

test('endpointHost never echoes full URLs', () => {
  expect(endpointHost('https://idp.example.com/jwks?x=1')).toBe('idp.example.com')
  expect(endpointHost('not a url')).toBe('invalid')
})
