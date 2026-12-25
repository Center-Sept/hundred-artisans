/**
 * 纯 Node 的 LDAP v3 客户端：simple bind + 子树搜索，无第三方依赖。
 *
 * 安全约束：
 * - 只接受 ldap:/ldaps:；明文默认拒绝（测试/内网需显式开关）。
 * - 空密码在本地拒绝，绝不发出「未认证绑定」（RFC 4513 会当成匿名成功）。
 * - 目录返回的 diagnosticMessage 只解析不记录、不回显。
 * - 搜索结果 0 条/多条都失败；多条绝不取第一条。
 */

import { isIP, connect as netConnect, type Socket } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import {
  BerError,
  LdapFrameDecoder,
  application,
  boolean,
  context,
  decodeChildren,
  decodeElement,
  enumerated,
  integer,
  isApplication,
  octetString,
  readInteger,
  readOctetString,
  readUtf8,
  sequence,
  type BerElement,
} from './ber.js'
import { LdapFilterError, encodeFilter, parseLdapFilter, userFilterFor, type LdapFilter } from './filter.js'

export interface LdapProviderConfig {
  url: string
  baseDn: string
  /** null = 匿名绑定；此时 bindSecret 必须为 null。 */
  bindDn: string | null
  bindSecret: string | null
  userFilter: string
  attrUsername: string
  attrEmail: string | null
  attrDisplayName: string | null
  caPem: string | null
}

export interface LdapUserRecord {
  dn: string
  subject: string
  username: string
  email: string | null
  displayName: string | null
}

export type LdapErrorCode =
  | 'ldap_url_invalid'
  | 'ldap_plaintext_forbidden'
  | 'ldap_connect_failed'
  | 'ldap_tls_failed'
  | 'ldap_timeout'
  | 'ldap_protocol_error'
  | 'ldap_filter_invalid'
  | 'ldap_bind_failed'
  | 'ldap_invalid_credentials'
  | 'ldap_empty_credential'
  | 'ldap_user_not_found'
  | 'ldap_ambiguous'
  | 'ldap_base_dn_not_found'
  | 'ldap_search_failed'
  | 'ldap_unavailable'

export class LdapError extends Error {
  override name = 'LdapError'
  readonly code: LdapErrorCode
  readonly resultCode: number | undefined

  constructor(code: LdapErrorCode, resultCode?: number) {
    super(code)
    this.code = code
    this.resultCode = resultCode
  }
}

export interface LdapClientOptions {
  allowPlaintext?: boolean
  connectTimeoutMs?: number
  operationTimeoutMs?: number
}

export interface LdapTestResult {
  urlHost: string
  baseDn: string
  tls: boolean
}

/**
 * 管理台连通性测试所需的窄接口。登录服务只需要 `authenticate`，
 * 管理路由只要 `testConnection`，两者分开便于测试时各自注入假实现。
 */
export interface LdapConnectionTester {
  testConnection(config: LdapProviderConfig): Promise<LdapTestResult>
}

interface Target {
  tls: boolean
  host: string
  port: number
}

interface Pending {
  onMessage: (op: BerElement) => void
  isDone: () => boolean
  resolve: () => void
  reject: (error: LdapError) => void
  timer: NodeJS.Timeout
}

interface Connection {
  socket: Socket | TLSSocket
  decoder: LdapFrameDecoder
  pending: Map<number, Pending>
  nextId: number
  closed: boolean
}

interface LdapSearchEntry {
  dn: string
  attributes: Map<string, Buffer[]>
}

interface LdapResult {
  resultCode: number
  matchedDn: string
}

const RESULT_SUCCESS = 0
const RESULT_NO_SUCH_OBJECT = 32

const SCOPE_BASE = 0
const SCOPE_SUBTREE = 2
const DEREF_NEVER = 0

const UNBIND_REQUEST = 2
const BIND_REQUEST = 0
const BIND_RESPONSE = 1
const SEARCH_REQUEST = 3
const SEARCH_RESULT_ENTRY = 4
const SEARCH_RESULT_DONE = 5

function nullIfEmpty(value: string | null): string | null {
  return value === null || value === '' ? null : value
}

function normalizeAttributeName(name: string): string {
  return name.split(';')[0]!.trim().toLowerCase()
}

function attributeString(attributes: Map<string, Buffer[]>, name: string): string | null {
  const values = attributes.get(normalizeAttributeName(name))
  if (values === undefined || values.length === 0) return null
  const text = values[0]!.toString('utf8')
  return text === '' ? null : text
}

/**
 * AD objectGUID 的二进制是 GUID 结构的 little-endian 形式（前三段），
 * 转为常见 UUID 文本时需要前 8 字节内做二次翻转。
 */
export function formatObjectGuid(guid: Buffer): string {
  if (guid.length !== 16) throw new LdapError('ldap_protocol_error')
  const hex = (index: number): string => guid[index]!.toString(16).padStart(2, '0')
  return (
    `${hex(3)}${hex(2)}${hex(1)}${hex(0)}-` +
    `${hex(5)}${hex(4)}-` +
    `${hex(7)}${hex(6)}-` +
    `${hex(8)}${hex(9)}-` +
    `${hex(10)}${hex(11)}${hex(12)}${hex(13)}${hex(14)}${hex(15)}`
  )
}

function parseResult(op: BerElement): LdapResult {
  const children = decodeChildren(op.content)
  if (children.length < 3) throw new LdapError('ldap_protocol_error')
  // 第三段 diagnosticMessage 只解析即丢弃：目录诊断文本不进入错误、日志与审计。
  readUtf8(children[2]!)
  return {
    resultCode: readInteger(children[0]!),
    matchedDn: readUtf8(children[1]!),
  }
}

function parseSearchEntry(op: BerElement): LdapSearchEntry {
  const children = decodeChildren(op.content)
  if (children.length < 2) throw new LdapError('ldap_protocol_error')
  const dn = readUtf8(children[0]!)
  const attributes = new Map<string, Buffer[]>()
  for (const item of decodeChildren(children[1]!.content)) {
    const parts = decodeChildren(item.content)
    if (parts.length < 2) throw new LdapError('ldap_protocol_error')
    const name = normalizeAttributeName(readUtf8(parts[0]!))
    const values = decodeChildren(parts[1]!.content).map((value) => readOctetString(value))
    attributes.set(name, values)
  }
  return { dn, attributes }
}

function toUserRecord(
  entry: LdapSearchEntry,
  config: LdapProviderConfig,
  loginUsername: string,
): LdapUserRecord {
  const username =
    attributeString(entry.attributes, config.attrUsername)?.trim() || loginUsername
  const email =
    config.attrEmail === null ? null : attributeString(entry.attributes, config.attrEmail)
  const displayName =
    config.attrDisplayName === null
      ? null
      : attributeString(entry.attributes, config.attrDisplayName)

  let subject: string | null = null
  const guid = entry.attributes.get('objectguid')?.[0]
  if (guid !== undefined) {
    if (guid.length === 16) {
      subject = formatObjectGuid(guid)
    } else {
      const text = guid.toString('utf8').trim().toLowerCase()
      if (text !== '') subject = text
    }
  }
  if (subject === null) {
    const entryUuid = attributeString(entry.attributes, 'entryUUID')
    if (entryUuid !== null) subject = entryUuid.toLowerCase()
  }
  if (subject === null) subject = `dn:${entry.dn}`

  return {
    dn: entry.dn,
    subject,
    username,
    email: nullIfEmpty(email),
    displayName: nullIfEmpty(displayName),
  }
}

export class LdapClient {
  readonly #allowPlaintext: boolean
  readonly #connectTimeoutMs: number
  readonly #operationTimeoutMs: number

  constructor(options: LdapClientOptions = {}) {
    this.#allowPlaintext = options.allowPlaintext === true
    this.#connectTimeoutMs = options.connectTimeoutMs ?? 5_000
    this.#operationTimeoutMs = options.operationTimeoutMs ?? 8_000
  }

  /**
   * 服务绑定（若配置）→ 子树搜索 → 用搜到的 DN 与该用户密码二次绑定。
   * 成功后返回目录中的账号资料；认证失败一律固定错误码。
   */
  async authenticate(
    config: LdapProviderConfig,
    username: string,
    credential: string,
  ): Promise<LdapUserRecord> {
    const target = this.#parseTarget(config.url)
    if (!target.tls && !this.#allowPlaintext) throw new LdapError('ldap_plaintext_forbidden')
    // 空密码绝不出网：未认证绑定会被目录当成匿名并返回成功。
    if (credential === '') throw new LdapError('ldap_empty_credential')
    if (config.bindDn !== null && (config.bindSecret === null || config.bindSecret === '')) {
      throw new LdapError('ldap_bind_failed')
    }

    let filter: LdapFilter
    try {
      filter = userFilterFor(config.userFilter, username)
    } catch (error) {
      if (error instanceof LdapFilterError) throw new LdapError('ldap_filter_invalid')
      throw error
    }

    const deadline = Date.now() + this.#operationTimeoutMs
    const connection = await this.#open(config, target)
    try {
      if (config.bindDn !== null) {
        await this.#bind(connection, config.bindDn, config.bindSecret!, deadline, 'service')
      }

      const attributes = new Set<string>([config.attrUsername, 'objectGUID', 'entryUUID'])
      if (config.attrEmail !== null) attributes.add(config.attrEmail)
      if (config.attrDisplayName !== null) attributes.add(config.attrDisplayName)

      const outcome = await this.#search(
        connection,
        config,
        filter,
        [...attributes],
        SCOPE_SUBTREE,
        2,
        deadline,
      )
      if (outcome.resultCode === RESULT_NO_SUCH_OBJECT) {
        throw new LdapError('ldap_base_dn_not_found', outcome.resultCode)
      }
      if (outcome.resultCode !== RESULT_SUCCESS) {
        throw new LdapError('ldap_search_failed', outcome.resultCode)
      }
      if (outcome.entries.length === 0) throw new LdapError('ldap_user_not_found')
      if (outcome.entries.length > 1) throw new LdapError('ldap_ambiguous')

      const entry = outcome.entries[0]!
      if (entry.dn === '') throw new LdapError('ldap_user_not_found')
      const record = toUserRecord(entry, config, username)
      await this.#bind(connection, entry.dn, credential, deadline, 'user')
      return record
    } finally {
      this.#close(connection)
    }
  }

  /** 连通性测试：服务绑定 + base 作用域搜索，只验证目录可达与 base DN 存在。 */
  async testConnection(config: LdapProviderConfig): Promise<LdapTestResult> {
    const target = this.#parseTarget(config.url)
    if (!target.tls && !this.#allowPlaintext) throw new LdapError('ldap_plaintext_forbidden')
    if (config.bindDn !== null && (config.bindSecret === null || config.bindSecret === '')) {
      throw new LdapError('ldap_bind_failed')
    }

    const filter = parseLdapFilter('(objectClass=*)')
    const deadline = Date.now() + this.#operationTimeoutMs
    const connection = await this.#open(config, target)
    try {
      if (config.bindDn !== null) {
        await this.#bind(connection, config.bindDn, config.bindSecret!, deadline, 'service')
      }
      const outcome = await this.#search(
        connection,
        config,
        filter,
        ['1.1'],
        SCOPE_BASE,
        1,
        deadline,
      )
      if (outcome.resultCode === RESULT_NO_SUCH_OBJECT) {
        throw new LdapError('ldap_base_dn_not_found', outcome.resultCode)
      }
      if (outcome.resultCode !== RESULT_SUCCESS) {
        throw new LdapError('ldap_search_failed', outcome.resultCode)
      }
      return {
        urlHost: `${target.host}:${target.port}`,
        baseDn: config.baseDn,
        tls: target.tls,
      }
    } finally {
      this.#close(connection)
    }
  }

  #parseTarget(raw: string): Target {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      throw new LdapError('ldap_url_invalid')
    }
    if (url.protocol !== 'ldap:' && url.protocol !== 'ldaps:') {
      throw new LdapError('ldap_url_invalid')
    }
    if (
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== '' ||
      (url.pathname !== '' && url.pathname !== '/')
    ) {
      throw new LdapError('ldap_url_invalid')
    }
    const host = url.hostname.replace(/^\[/, '').replace(/\]$/, '')
    if (host === '') throw new LdapError('ldap_url_invalid')
    const tls = url.protocol === 'ldaps:'
    const port = url.port === '' ? (tls ? 636 : 389) : Number(url.port)
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      throw new LdapError('ldap_url_invalid')
    }
    return { tls, host, port }
  }

  async #open(config: LdapProviderConfig, target: Target): Promise<Connection> {
    return await new Promise<Connection>((resolve, reject) => {
      const socket: Socket | TLSSocket = target.tls
        ? tlsConnect({
            host: target.host,
            port: target.port,
            servername: isIP(target.host) === 0 ? target.host : undefined,
            ca: config.caPem ?? undefined,
            rejectUnauthorized: true,
          })
        : netConnect({ host: target.host, port: target.port })

      const timer = setTimeout(() => {
        socket.destroy()
        reject(new LdapError('ldap_timeout'))
      }, this.#connectTimeoutMs)

      const onError = (): void => {
        clearTimeout(timer)
        socket.destroy()
        reject(new LdapError(target.tls ? 'ldap_tls_failed' : 'ldap_connect_failed'))
      }
      socket.once('error', onError)
      socket.once(target.tls ? 'secureConnect' : 'connect', () => {
        clearTimeout(timer)
        socket.off('error', onError)
        const connection: Connection = {
          socket,
          decoder: new LdapFrameDecoder(),
          pending: new Map(),
          nextId: 1,
          closed: false,
        }
        socket.on('error', () => this.#destroy(connection, 'ldap_connect_failed'))
        socket.on('close', () => {
          connection.closed = true
          this.#rejectAll(connection, 'ldap_unavailable')
        })
        socket.on('data', (chunk: Buffer) => this.#onData(connection, chunk))
        resolve(connection)
      })
    })
  }

  #onData(connection: Connection, chunk: Buffer): void {
    let frames: Buffer[]
    try {
      frames = connection.decoder.push(chunk)
    } catch {
      this.#destroy(connection, 'ldap_protocol_error')
      return
    }

    for (const frame of frames) {
      let messageId: number
      let op: BerElement
      try {
        const { element } = decodeElement(frame)
        if (element.tag !== 0x30) throw new BerError('LDAPMessage is not a sequence')
        const parts = decodeChildren(element.content)
        if (parts.length < 2) throw new BerError('LDAPMessage too short')
        messageId = readInteger(parts[0]!)
        op = parts[1]!
      } catch {
        this.#destroy(connection, 'ldap_protocol_error')
        return
      }

      const pending = connection.pending.get(messageId)
      if (pending === undefined) continue
      try {
        pending.onMessage(op)
        if (pending.isDone()) {
          clearTimeout(pending.timer)
          connection.pending.delete(messageId)
          pending.resolve()
        }
      } catch (error) {
        clearTimeout(pending.timer)
        connection.pending.delete(messageId)
        pending.reject(error instanceof LdapError ? error : new LdapError('ldap_protocol_error'))
      }
    }
  }

  #request(
    connection: Connection,
    op: Buffer,
    deadline: number,
    onMessage: (response: BerElement) => void,
    isDone: () => boolean,
  ): Promise<void> {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return Promise.reject(new LdapError('ldap_timeout'))
    const messageId = connection.nextId
    connection.nextId = connection.nextId >= 0x7fffffff ? 1 : connection.nextId + 1

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.pending.delete(messageId)
        this.#destroy(connection, 'ldap_timeout')
        reject(new LdapError('ldap_timeout'))
      }, remaining)
      connection.pending.set(messageId, { onMessage, isDone, resolve, reject, timer })
      try {
        connection.socket.write(sequence([integer(messageId), op]))
      } catch {
        clearTimeout(timer)
        connection.pending.delete(messageId)
        reject(new LdapError('ldap_connect_failed'))
      }
    })
  }

  async #bind(
    connection: Connection,
    dn: string,
    credential: string,
    deadline: number,
    kind: 'service' | 'user',
  ): Promise<void> {
    // LDAP 使用隐式标签：APPLICATION 0 直接替代 SEQUENCE 标签，内容不再套一层。
    const op = application(
      BIND_REQUEST,
      Buffer.concat([
        integer(3),
        octetString(dn),
        context(0, Buffer.from(credential, 'utf8'), false),
      ]),
      true,
    )
    let result: LdapResult | null = null
    await this.#request(
      connection,
      op,
      deadline,
      (response) => {
        if (!isApplication(response, BIND_RESPONSE)) throw new LdapError('ldap_protocol_error')
        result = parseResult(response)
      },
      () => result !== null,
    )
    const outcome = result!
    if (outcome.resultCode === RESULT_SUCCESS) return
    if (kind === 'user' && outcome.resultCode === 49) {
      throw new LdapError('ldap_invalid_credentials', outcome.resultCode)
    }
    throw new LdapError('ldap_bind_failed', outcome.resultCode)
  }

  async #search(
    connection: Connection,
    config: LdapProviderConfig,
    filter: LdapFilter,
    attributes: readonly string[],
    scope: number,
    sizeLimit: number,
    deadline: number,
  ): Promise<{ entries: LdapSearchEntry[]; resultCode: number }> {
    const op = application(
      SEARCH_REQUEST,
      Buffer.concat([
        octetString(config.baseDn),
        enumerated(scope),
        enumerated(DEREF_NEVER),
        integer(sizeLimit),
        integer(5),
        boolean(false),
        encodeFilter(filter),
        sequence(attributes.map((attribute) => octetString(attribute))),
      ]),
      true,
    )
    const entries: LdapSearchEntry[] = []
    let done: LdapResult | null = null
    await this.#request(
      connection,
      op,
      deadline,
      (response) => {
        if (isApplication(response, SEARCH_RESULT_ENTRY)) {
          entries.push(parseSearchEntry(response))
          // sizeLimit=2 只是请求，恶意/异常目录可以无视它持续推送。收到第二条
          // 即失败关闭，绝不无限缓冲条目。
          if (entries.length > 1) throw new LdapError('ldap_ambiguous')
          return
        }
        if (isApplication(response, SEARCH_RESULT_DONE)) {
          done = parseResult(response)
          return
        }
        throw new LdapError('ldap_protocol_error')
      },
      () => done !== null,
    )
    return { entries, resultCode: done!.resultCode }
  }

  #close(connection: Connection): void {
    if (connection.closed) return
    connection.closed = true
    try {
      const messageId = connection.nextId
      connection.socket.write(
        sequence([integer(messageId), application(UNBIND_REQUEST, Buffer.alloc(0), false)]),
      )
      connection.socket.end()
    } catch {
      connection.socket.destroy()
    }
    // 服务器不配合关闭时兜底，不让测试/进程挂着。
    setTimeout(() => connection.socket.destroy(), 200).unref()
  }

  #rejectAll(connection: Connection, code: LdapErrorCode): void {
    for (const pending of connection.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new LdapError(code))
    }
    connection.pending.clear()
  }

  #destroy(connection: Connection, code: LdapErrorCode): void {
    if (connection.closed) return
    connection.closed = true
    this.#rejectAll(connection, code)
    connection.socket.destroy()
  }
}
