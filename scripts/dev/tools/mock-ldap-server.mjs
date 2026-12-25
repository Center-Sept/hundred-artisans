#!/usr/bin/env node
/**
 * mock-ldap-server.mjs — 仅用于 dev/E2E 的最小 LDAP v3 目录。
 *
 * 支持：
 * - 明文 LDAP（MOCK_LDAP_PORT，默认 9389）
 * - LDAPS（MOCK_LDAPS_PORT，默认 9390；需 MOCK_LDAPS_KEY_FILE + MOCK_LDAPS_CERT_FILE）
 * - 控制口 HTTP（MOCK_LDAP_CONTROL_PORT，默认 9391，仅 127.0.0.1）
 *
 * 协议面只实现网关客户端用到的部分：simple bind、子树搜索、unbind。
 * 行为由控制口 POST /_config 预置（服务账号、用户列表、错误码、静默），
 * 计数器由 GET /_health 读取，供 E2E 断言「空密码没有出网」等。
 *
 * 安全：控制口不回声任何 secret/密码；日志只记启动信息与连接计数。
 *
 * 部署方式（E2E 负责）：docker cp 进网关容器，docker exec -d 启动；
 * 容器内 127.0.0.1 可直连，宿主侧通过 `docker exec node mock-ldap-drive.mjs`
 * 驱动控制口。不用于任何真实目录。
 */
import { readFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'

const HOST = '127.0.0.1'
const PLAIN_PORT = Number(process.env.MOCK_LDAP_PORT ?? 9389)
const TLS_PORT = Number(process.env.MOCK_LDAPS_PORT ?? 9390)
const CONTROL_PORT = Number(process.env.MOCK_LDAP_CONTROL_PORT ?? 9391)
const MAX_FRAME = 1024 * 1024
const MAX_CONTROL_BODY = 64 * 1024

// ---- BER 编码 ------------------------------------------------------------------

function encodeLength(length) {
  if (length < 0x80) return Buffer.from([length])
  const bytes = []
  let rest = length
  while (rest > 0) {
    bytes.unshift(rest & 0xff)
    rest >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), encodeLength(content.length), content])
}

function integerContent(value) {
  if (value === 0) return Buffer.from([0])
  const bytes = []
  let rest = value
  while (rest > 0) {
    bytes.unshift(rest & 0xff)
    rest = Math.floor(rest / 256)
  }
  if ((bytes[0] & 0x80) !== 0) bytes.unshift(0)
  return Buffer.from(bytes)
}

const integer = (value) => tlv(0x02, integerContent(value))
const enumerated = (value) => tlv(0x0a, integerContent(value))
const octetString = (value) =>
  tlv(0x04, Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8'))
const sequence = (children) => tlv(0x30, Buffer.concat(children))
const setOf = (children) => tlv(0x31, Buffer.concat(children))
// APPLICATION 标签：class=0x40，constructed=0x20。
const application = (tag, content) => tlv(0x60 | tag, content)

function makeResult(messageId, applicationTag, resultCode) {
  return sequence([
    integer(messageId),
    application(
      applicationTag,
      Buffer.concat([enumerated(resultCode), octetString(''), octetString('')]),
    ),
  ])
}

function makeEntry(messageId, entry, attributes) {
  const encoded = attributes.map(([name, values]) =>
    sequence([octetString(name), setOf(values.map((value) => octetString(value)))]),
  )
  return sequence([
    integer(messageId),
    application(4, Buffer.concat([octetString(entry.dn), sequence(encoded)])),
  ])
}

// ---- BER 解码（仅 definite length） -------------------------------------------

function decodeElement(buffer, offset = 0) {
  if (offset + 2 > buffer.length) return null
  const tag = buffer[offset]
  if ((tag & 0x1f) === 0x1f) throw new Error('high tag number unsupported')
  let cursor = offset + 1
  let length = buffer[cursor]
  cursor += 1
  if (length === 0x80) throw new Error('indefinite length unsupported')
  if ((length & 0x80) !== 0) {
    const count = length & 0x7f
    if (count > 4) throw new Error('length too large')
    if (cursor + count > buffer.length) return null
    length = 0
    for (let index = 0; index < count; index += 1) length = length * 256 + buffer[cursor + index]
    cursor += count
  }
  if (cursor + length > buffer.length) return null
  return { tag, content: buffer.subarray(cursor, cursor + length), end: cursor + length }
}

function decodeChildren(content) {
  const children = []
  let offset = 0
  while (offset < content.length) {
    const element = decodeElement(content, offset)
    if (element === null) throw new Error('truncated element')
    children.push(element)
    offset = element.end
  }
  return children
}

function readInteger(element) {
  let value = 0
  for (const byte of element.content) value = value * 256 + byte
  return value
}

function readText(element) {
  return element.content.toString('utf8')
}

const isApplication = (element, tag) => (element.tag & 0xe0) === 0x60 && (element.tag & 0x1f) === tag

/** 与网关 LdapFrameDecoder 对齐：按外层 TLV 长度切帧，支持分片/粘包。 */
class FrameDecoder {
  #buffer = Buffer.alloc(0)

  push(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk])
    const frames = []
    for (;;) {
      const header = decodeElement(this.#buffer, 0)
      if (header === null) {
        if (this.#buffer.length > MAX_FRAME) throw new Error('frame too large')
        break
      }
      if (header.end > MAX_FRAME) throw new Error('frame too large')
      frames.push(this.#buffer.subarray(0, header.end))
      this.#buffer = this.#buffer.subarray(header.end)
    }
    return frames
  }
}

// ---- mock 行为与计数 -----------------------------------------------------------

/**
 * 控制口可设置的行为（全部是测试数据，不是生产凭据）：
 * - serviceBind: { dn, secret, resultCode? } | null
 * - users: [{ dn, username, password, email?, displayName?, usernameAttr?, objectGuidHex?, entryUUID? }]
 * - searchResultCode / userBindResultCode: 覆盖返回码（如 32/49）
 * - noResponse: 只收不回（测超时）
 */
let behavior = {
  serviceBind: null,
  users: [],
  searchResultCode: 0,
  userBindResultCode: null,
  noResponse: false,
}

const stats = {
  connections: 0,
  serviceBinds: 0,
  userBinds: 0,
  searches: 0,
  unbinds: 0,
  tlsConnections: 0,
}

function resetStats() {
  for (const key of Object.keys(stats)) stats[key] = 0
}

function normalizeUsers(input) {
  if (!Array.isArray(input)) return []
  const users = []
  for (const item of input) {
    if (item === null || typeof item !== 'object') continue
    if (typeof item.dn !== 'string' || typeof item.username !== 'string') continue
    users.push({
      dn: item.dn,
      username: item.username,
      password: typeof item.password === 'string' ? item.password : '',
      email: typeof item.email === 'string' ? item.email : null,
      displayName: typeof item.displayName === 'string' ? item.displayName : null,
      usernameAttr:
        typeof item.usernameAttr === 'string' && /^[A-Za-z][A-Za-z0-9.-]{0,63}$/.test(item.usernameAttr)
          ? item.usernameAttr
          : 'uid',
      objectGuidHex:
        typeof item.objectGuidHex === 'string' && /^[0-9a-fA-F]{32}$/.test(item.objectGuidHex)
          ? item.objectGuidHex
          : null,
      entryUUID: typeof item.entryUUID === 'string' ? item.entryUUID : null,
    })
  }
  return users
}

function attributesFor(user) {
  const attributes = [[user.usernameAttr, [user.username]]]
  if (user.email !== null) attributes.push(['mail', [user.email]])
  if (user.displayName !== null) attributes.push(['displayName', [user.displayName]])
  if (user.objectGuidHex !== null) {
    attributes.push(['objectGUID', [Buffer.from(user.objectGuidHex, 'hex')]])
  }
  if (user.entryUUID !== null) attributes.push(['entryUUID', [user.entryUUID]])
  return attributes
}

function handleMessage(socket, frame) {
  const outer = decodeElement(frame, 0)
  if (outer === null) return
  const parts = decodeChildren(outer.content)
  if (parts.length < 2) return
  const messageId = readInteger(parts[0])
  const op = parts[1]

  if (isApplication(op, 0)) {
    // BindRequest: version, name, simple [0] credentials。
    const fields = decodeChildren(op.content)
    const dn = fields.length > 1 ? readText(fields[1]) : ''
    const secret = fields.length > 2 ? fields[2].content.toString('utf8') : ''
    if (dn === '') {
      // 匿名绑定：直接成功（网关正常路径不会走到这里）。
      socket.write(makeResult(messageId, 1, 0))
      return
    }
    if (behavior.serviceBind !== null && behavior.serviceBind.dn === dn) {
      stats.serviceBinds += 1
      const ok = behavior.serviceBind.secret === secret
      socket.write(makeResult(messageId, 1, ok ? (behavior.serviceBind.resultCode ?? 0) : 49))
      return
    }
    stats.userBinds += 1
    if (typeof behavior.userBindResultCode === 'number') {
      socket.write(makeResult(messageId, 1, behavior.userBindResultCode))
      return
    }
    const user = behavior.users.find((item) => item.dn === dn)
    const ok = user !== undefined && user.password !== '' && user.password === secret
    socket.write(makeResult(messageId, 1, ok ? 0 : 49))
    return
  }

  if (isApplication(op, 3)) {
    stats.searches += 1
    if (behavior.noResponse) return
    for (const user of behavior.users) {
      socket.write(makeEntry(messageId, user, attributesFor(user)))
    }
    socket.write(makeResult(messageId, 5, behavior.searchResultCode))
    return
  }

  if (isApplication(op, 2)) {
    stats.unbinds += 1
    socket.end()
  }
}

// ---- 监听 ----------------------------------------------------------------------

function handleConnection(socket) {
  socket.on('error', () => {})
  const decoder = new FrameDecoder()
  socket.on('data', (chunk) => {
    let frames
    try {
      frames = decoder.push(chunk)
    } catch {
      socket.destroy()
      return
    }
    for (const frame of frames) {
      try {
        handleMessage(socket, frame)
      } catch {
        socket.destroy()
        return
      }
    }
  })
}

const plainServer = createNetServer((socket) => {
  stats.connections += 1
  handleConnection(socket)
})

let tlsServer = null
const keyFile = process.env.MOCK_LDAPS_KEY_FILE
const certFile = process.env.MOCK_LDAPS_CERT_FILE
if (typeof keyFile === 'string' && keyFile !== '' && typeof certFile === 'string' && certFile !== '') {
  tlsServer = createTlsServer({
    key: readFileSync(keyFile),
    cert: readFileSync(certFile),
  })
  tlsServer.on('tlsClientError', () => {})
  tlsServer.on('connection', () => {
    stats.connections += 1
  })
  tlsServer.on('secureConnection', (socket) => {
    stats.tlsConnections += 1
    handleConnection(socket)
  })
}

// ---- 控制口 --------------------------------------------------------------------

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_CONTROL_BODY) {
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

function healthBody() {
  return {
    ok: true,
    plainPort: PLAIN_PORT,
    tlsPort: tlsServer === null ? null : TLS_PORT,
    tls: tlsServer !== null,
    users: behavior.users.length,
    serviceBindConfigured: behavior.serviceBind !== null,
    searchResultCode: behavior.searchResultCode,
    userBindResultCode: behavior.userBindResultCode,
    noResponse: behavior.noResponse,
    ...stats,
  }
}

async function handleControl(req, res) {
  const route = `${req.method} ${req.url ?? '/'}`
  if (route === 'GET /_health') return json(res, 200, healthBody())
  if (route === 'POST /_reset') {
    resetStats()
    return json(res, 200, { ok: true })
  }
  if (route === 'POST /_config') {
    let parsed
    try {
      parsed = JSON.parse(await readBody(req))
    } catch {
      return json(res, 400, { error: 'invalid_json' })
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return json(res, 400, { error: 'invalid_request' })
    }
    if (parsed.resetCounters === true) resetStats()
    if (parsed.serviceBind === null) {
      behavior.serviceBind = null
    } else if (parsed.serviceBind !== undefined) {
      const bind = parsed.serviceBind
      if (typeof bind?.dn === 'string' && typeof bind?.secret === 'string') {
        behavior.serviceBind = {
          dn: bind.dn,
          secret: bind.secret,
          ...(typeof bind.resultCode === 'number' ? { resultCode: bind.resultCode } : {}),
        }
      }
    }
    if (parsed.users !== undefined) behavior.users = normalizeUsers(parsed.users)
    if (typeof parsed.searchResultCode === 'number') behavior.searchResultCode = parsed.searchResultCode
    if (parsed.userBindResultCode === null) behavior.userBindResultCode = null
    else if (typeof parsed.userBindResultCode === 'number') {
      behavior.userBindResultCode = parsed.userBindResultCode
    }
    if (typeof parsed.noResponse === 'boolean') behavior.noResponse = parsed.noResponse
    // 不回显任何 secret/密码；只确认接收到的形状。
    return json(res, 200, {
      ok: true,
      users: behavior.users.length,
      serviceBindConfigured: behavior.serviceBind !== null,
    })
  }
  return json(res, 404, { error: 'not_found' })
}

const controlServer = createHttpServer((req, res) => {
  handleControl(req, res).catch(() => json(res, 500, { error: 'internal' }))
})

plainServer.listen(PLAIN_PORT, HOST, () => {
  console.log(`mock-ldap plain listening on ${HOST}:${PLAIN_PORT}`)
})
if (tlsServer !== null) {
  tlsServer.listen(TLS_PORT, HOST, () => {
    console.log(`mock-ldap tls listening on ${HOST}:${TLS_PORT}`)
  })
}
controlServer.listen(CONTROL_PORT, HOST, () => {
  console.log(`mock-ldap control listening on ${HOST}:${CONTROL_PORT}`)
})

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    plainServer.close(() => process.exit(0))
    if (tlsServer !== null) tlsServer.close()
    controlServer.close()
  })
}
