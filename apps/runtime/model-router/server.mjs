#!/usr/bin/env node
/**
 * 租户本地模型路由层（OpenAI Chat Completions 兼容，零依赖）。
 *
 * dsh 的 provider baseURL 指向本服务（127.0.0.1），请求里的 model=auto 时按
 * policy.mjs 的规则换成具体模型再转发到公司网关；显式指定模型的请求原样透传。
 *
 * 环境变量：
 *   MODEL_ROUTER_UPSTREAM  真实上游（必填，如 http://198.51.100.30:13000/v1）
 *   MODEL_ROUTER_PORT      监听端口，默认 3090
 *   MODEL_ROUTER_HOST      监听地址，默认 127.0.0.1（只给同容器内的 dsh 用）
 *   MODEL_ROUTER_LONG_TOKENS / MODEL_ROUTER_CODE_TOKENS  策略阈值（可选）
 */
import http from 'node:http'
import { Readable } from 'node:stream'
import { AUTO_MODEL, chooseModel } from './policy.mjs'
import { upstreamUrlFor } from './upstream-path.mjs'

const UPSTREAM = (process.env.MODEL_ROUTER_UPSTREAM ?? '').replace(/\/+$/, '')
const PORT = Number(process.env.MODEL_ROUTER_PORT ?? 3090)
const HOST = process.env.MODEL_ROUTER_HOST ?? '127.0.0.1'
const MAX_BODY_BYTES = 64 * 1024 * 1024
const NO_UPSTREAM_MSG = 'MODEL_ROUTER_UPSTREAM is not configured'

function log(message) {
  // 统一前缀，方便在容器日志里 grep；不打印任何请求内容或凭据。
  process.stdout.write(`[model-router] ${message}\n`)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** 转发上游；请求头里只保留认证/内容类型，响应原样流式回传。 */
async function forward(req, res, path, body) {
  const target = upstreamUrlFor(UPSTREAM, path)
  if (target === null) {
    log(`rejected path=${path}`)
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: { message: 'unsupported endpoint', type: 'model_router_error' } }))
    return
  }
  const headers = {}
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase()
    if (['host', 'content-length', 'connection', 'accept-encoding', 'transfer-encoding'].includes(lower)) {
      continue
    }
    if (typeof value === 'string') headers[name] = value
    else if (Array.isArray(value)) headers[name] = value.join(', ')
  }
  headers['content-type'] = 'application/json'
  headers['content-length'] = String(body.length)

  let upstream
  try {
    upstream = await fetch(target, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(900_000),
    })
  } catch (err) {
    log(`upstream error: ${err?.name ?? 'Error'}`)
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: { message: 'model router upstream unavailable', type: 'model_router_error' } }))
    return
  }

  const responseHeaders = {}
  upstream.headers.forEach((value, name) => {
    if (['content-length', 'content-encoding', 'transfer-encoding', 'connection'].includes(name.toLowerCase())) {
      return
    }
    responseHeaders[name] = value
  })
  if (upstream.headers.get('x-model-router') !== null) {
    responseHeaders['x-model-router'] = upstream.headers.get('x-model-router')
  }
  res.writeHead(upstream.status, responseHeaders)
  if (upstream.body === null) {
    res.end()
    return
  }
  Readable.fromWeb(upstream.body).pipe(res)
}

const server = http.createServer((req, res) => {
  const url = req.url ?? '/'
  const path = url.split('?')[0] ?? '/'

  if (path === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ status: 'ok', upstream: UPSTREAM === '' ? null : 'configured' }))
    return
  }

  // 模型清单：透传上游并在列表里补一个 auto，避免 dsh/客户端按 /v1/models 校验时看不到它。
  if (req.method === 'GET' && path === '/v1/models') {
    if (UPSTREAM === '') {
      res.writeHead(501, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { message: NO_UPSTREAM_MSG, type: 'model_router_error' } }))
      return
    }
    const headers = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string' && !['host', 'connection', 'accept-encoding'].includes(name.toLowerCase())) {
        headers[name] = value
      }
    }
    const target = upstreamUrlFor(UPSTREAM, path)
    if (target === null) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { message: 'unsupported endpoint', type: 'model_router_error' } }))
      return
    }
    fetch(target, { headers, signal: AbortSignal.timeout(30_000) })
      .then(async (upstream) => {
        const text = await upstream.text()
        let payload
        try {
          payload = JSON.parse(text)
        } catch {
          res.writeHead(upstream.status, { 'content-type': 'application/json; charset=utf-8' })
          res.end(text)
          return
        }
        if (Array.isArray(payload?.data) && !payload.data.some((model) => model?.id === AUTO_MODEL)) {
          payload.data.unshift({ id: AUTO_MODEL, object: 'model', owned_by: 'model-router' })
        }
        const body = Buffer.from(JSON.stringify(payload), 'utf8')
        res.writeHead(upstream.status, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(body.length),
        })
        res.end(body)
      })
      .catch(() => {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: { message: 'model list unavailable', type: 'model_router_error' } }))
      })
    return
  }

  if (req.method !== 'POST' || path !== '/v1/chat/completions') {
    // Only the two endpoints above exist; this router is not a general relay.
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: { message: 'unsupported endpoint', type: 'model_router_error' } }))
    return
  }

  readBody(req)
    .then(async (raw) => {
      let parsed
      try {
        parsed = JSON.parse(raw.toString('utf8'))
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: { message: 'invalid JSON body', type: 'invalid_request_error' } }))
        return
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: { message: 'invalid request body', type: 'invalid_request_error' } }))
        return
      }

      const requested = typeof parsed.model === 'string' ? parsed.model : ''
      let model = requested
      let reason = 'explicit'
      if (requested === '' || requested === AUTO_MODEL) {
        const decision = chooseModel(parsed, {
          longContextTokens: Number(process.env.MODEL_ROUTER_LONG_TOKENS ?? 60_000),
          codeTokens: Number(process.env.MODEL_ROUTER_CODE_TOKENS ?? 24_000),
        })
        model = decision.model
        reason = decision.reason
        log(
          `auto -> ${model} reason=${reason} input≈${decision.inputTokens} tools=${decision.tools}`,
        )
      } else {
        log(`explicit -> ${model}`)
      }

      parsed.model = model
      const body = Buffer.from(JSON.stringify(parsed), 'utf8')
      // 把决策写在响应头里，便于排障时不用翻日志（dsh 不读这个头）。
      res.setHeader('x-model-router', `${model};${reason}`)
      await forward(req, res, path, body)
    })
    .catch((err) => {
      if (res.headersSent) {
        res.destroy()
        return
      }
      res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { message: String(err?.message ?? 'request failed'), type: 'model_router_error' } }))
    })
})

server.listen(PORT, HOST, () => {
  log(`listening on ${HOST}:${PORT} upstream=${UPSTREAM === '' ? '(unset)' : 'configured'}`)
})
