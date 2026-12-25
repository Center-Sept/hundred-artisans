#!/usr/bin/env node
/**
 * mock-oidc-server.mjs — 仅用于 dev/E2E 的最小 OIDC IdP。
 *
 * 与真实 IdP 的差别只有「用户怎么认证」这一步：`POST /_config` 预置下一次
 * 授权要签发的身份（subject/email/name/preferred_username/deny）。其余端点
 * （discovery / authorize / token / jwks）按 OIDC 授权码 + PKCE(S256) 流程实现，
 * ID Token 用启动时现场生成的 RSA 密钥签 RS256，供网关真实验签。
 *
 * 部署方式（E2E 脚本负责）：把本文件 docker cp 进网关容器，在容器内以
 * `docker exec -d ... node /tmp/mock-oidc-server.mjs` 启动，监听 127.0.0.1:9097。
 * 网关（同容器）可直连；E2E 通过 `docker exec ... curl` 驱动 authorize/_config，
 * 浏览器侧只需要网关自己的 start/callback。
 *
 * 不打印任何 code/token/secret；请求日志只记方法与路径（不含查询串）。
 *
 * 用法：
 *   node mock-oidc-server.mjs            # 默认 127.0.0.1:9097
 *   MOCK_OIDC_PORT=9097 MOCK_OIDC_HOST=127.0.0.1 MOCK_OIDC_ISSUER=http://127.0.0.1:9097 node ...
 */
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { createServer } from 'node:http'

const PORT = Number(process.env.MOCK_OIDC_PORT ?? 9097)
const HOST = process.env.MOCK_OIDC_HOST ?? '127.0.0.1'
const ISSUER = (process.env.MOCK_OIDC_ISSUER ?? `http://${HOST}:${PORT}`).replace(/\/+$/, '')
const MAX_BODY = 64 * 1024

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'mock-oidc-1', use: 'sig', alg: 'RS256' }

/** 下一次 authorize 签发的身份；`deny=true` 时返回 access_denied。 */
let nextLogin = {
  subject: 'mock-subject-1',
  email: 'mock.user@example.com',
  name: 'Mock User',
  preferredUsername: null,
  deny: false,
}

/** code -> { clientId, redirectUri, nonce, codeChallenge, claims }；一次性。 */
const codes = new Map()

function base64url(input) {
  return Buffer.from(input).toString('base64url')
}

function signIdToken(claims) {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: JWK.kid }))
  const payload = base64url(JSON.stringify(claims))
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey)
  return `${header}.${payload}.${signature.toString('base64url')}`
}

function json(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(data)
}

function redirect(res, location) {
  res.writeHead(302, { location, 'cache-control': 'no-store' })
  res.end()
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('body_too_large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function parseForm(body) {
  const params = new URLSearchParams(body)
  const out = {}
  for (const [key, value] of params) out[key] = value
  return out
}

function stringOrNull(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

async function handleConfig(req, res) {
  let parsed
  try {
    parsed = JSON.parse(await readBody(req))
  } catch {
    return json(res, 400, { error: 'invalid_json' })
  }
  if (parsed === null || typeof parsed !== 'object') {
    return json(res, 400, { error: 'invalid_request' })
  }
  nextLogin = {
    subject:
      typeof parsed.subject === 'string' && parsed.subject !== ''
        ? parsed.subject
        : nextLogin.subject,
    email: typeof parsed.email === 'string' && parsed.email !== '' ? parsed.email : nextLogin.email,
    name: typeof parsed.name === 'string' && parsed.name !== '' ? parsed.name : nextLogin.name,
    preferredUsername: stringOrNull(parsed.preferredUsername),
    deny: parsed.deny === true,
  }
  // 不回显 subject/email 之外的任何内容；这里全是测试身份，不是密钥。
  json(res, 200, { ok: true, subject: nextLogin.subject, deny: nextLogin.deny })
}

function handleAuthorize(url, res) {
  const params = url.searchParams
  const clientId = params.get('client_id')
  const redirectUri = params.get('redirect_uri')
  const state = params.get('state')
  const nonce = params.get('nonce')
  const challenge = params.get('code_challenge')
  const method = params.get('code_challenge_method')
  if (
    clientId === null ||
    redirectUri === null ||
    state === null ||
    nonce === null ||
    challenge === null ||
    method !== 'S256' ||
    params.get('response_type') !== 'code'
  ) {
    return json(res, 400, { error: 'invalid_request' })
  }
  if (nextLogin.deny) {
    const target = new URL(redirectUri)
    target.searchParams.set('error', 'access_denied')
    target.searchParams.set('state', state)
    return redirect(res, target.toString())
  }
  const code = randomBytes(24).toString('base64url')
  codes.set(code, {
    clientId,
    redirectUri,
    nonce,
    codeChallenge: challenge,
    claims: {
      sub: nextLogin.subject,
      email: nextLogin.email,
      email_verified: true,
      name: nextLogin.name,
      ...(nextLogin.preferredUsername === null
        ? {}
        : { preferred_username: nextLogin.preferredUsername }),
    },
  })
  const target = new URL(redirectUri)
  target.searchParams.set('code', code)
  target.searchParams.set('state', state)
  redirect(res, target.toString())
}

async function handleToken(req, res) {
  let body
  try {
    body = parseForm(await readBody(req))
  } catch {
    return json(res, 400, { error: 'invalid_request' })
  }
  if (body.grant_type !== 'authorization_code' || typeof body.code !== 'string') {
    return json(res, 400, { error: 'unsupported_grant_type' })
  }
  // client 认证：Basic 或 post；mock 只校验「与授权请求的 client_id 一致」，
  // 不校验 secret 值（真实 IdP 校验，网关侧已按配置发送）。
  let clientId = body.client_id ?? null
  const authorization = req.headers.authorization
  if (typeof authorization === 'string' && authorization.startsWith('Basic ')) {
    const decoded = Buffer.from(authorization.slice(6), 'base64').toString('utf8')
    clientId = decoded.slice(0, decoded.indexOf(':'))
  }
  if (clientId === null || typeof body.client_secret !== 'string' || body.client_secret === '') {
    if (!(typeof authorization === 'string' && authorization.startsWith('Basic '))) {
      return json(res, 401, { error: 'invalid_client' })
    }
  }
  const entry = codes.get(body.code)
  if (entry === undefined) return json(res, 400, { error: 'invalid_grant' })
  codes.delete(body.code)
  if (entry.clientId !== clientId) return json(res, 400, { error: 'invalid_grant' })
  if (entry.redirectUri !== body.redirect_uri) return json(res, 400, { error: 'invalid_grant' })
  const verifier = body.code_verifier
  if (typeof verifier !== 'string') return json(res, 400, { error: 'invalid_grant' })
  const computed = createHash('sha256').update(verifier).digest('base64url')
  if (computed !== entry.codeChallenge) return json(res, 400, { error: 'invalid_grant' })

  const now = Math.floor(Date.now() / 1000)
  const idToken = signIdToken({
    iss: ISSUER,
    aud: entry.clientId,
    azp: entry.clientId,
    iat: now,
    exp: now + 300,
    nonce: entry.nonce,
    ...entry.claims,
  })
  json(res, 200, {
    access_token: randomBytes(16).toString('base64url'),
    token_type: 'Bearer',
    expires_in: 300,
    id_token: idToken,
  })
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', ISSUER)
  const route = `${req.method} ${url.pathname}`
  res.on('finish', () => {
    console.log(`${route} ${res.statusCode}`)
  })
  if (route === 'GET /.well-known/openid-configuration') {
    return json(res, 200, {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      scopes_supported: ['openid', 'profile', 'email'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
    })
  }
  if (route === 'GET /authorize') return handleAuthorize(url, res)
  if (route === 'POST /token') return void handleToken(req, res)
  if (route === 'GET /jwks') return json(res, 200, { keys: [JWK] })
  if (route === 'POST /_config') return void handleConfig(req, res)
  if (route === 'GET /_health') return json(res, 200, { ok: true })
  json(res, 404, { error: 'not_found' })
})

server.listen(PORT, HOST, () => {
  console.log(`mock-oidc listening on ${HOST}:${PORT} issuer=${ISSUER}`)
})

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close(() => process.exit(0))
  })
}
