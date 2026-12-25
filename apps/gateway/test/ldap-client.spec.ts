import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import {
  createServer as createNetServer,
  type AddressInfo,
  type Server,
  type Socket,
} from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, expect, test } from 'vitest'
import {
  LdapFrameDecoder,
  application,
  decodeChildren,
  decodeElement,
  enumerated,
  integer,
  isApplication,
  octetString,
  readInteger,
  readUtf8,
  sequence,
  setOf,
  type BerElement,
} from '../src/sso/ldap/ber'
import {
  LdapClient,
  LdapError,
  formatObjectGuid,
  type LdapProviderConfig,
} from '../src/sso/ldap/client'

interface MockEntry {
  dn: string
  attributes: Record<string, Buffer | string | string[]>
}

interface MockBehavior {
  serviceBind?: { dn: string; secret: string; resultCode?: number }
  entries?: MockEntry[]
  searchResultCode?: number
  userBindResultCode?: number
  noResponse?: boolean
}

interface MockState {
  connections: number
  serviceBinds: number
  userBinds: number
  searches: number
  scopes: number[]
  baseDns: string[]
  filters: BerElement[]
  attributeLists: string[][]
  events: string[]
}

function makeResult(messageId: number, applicationTag: number, resultCode: number): Buffer {
  return sequence([
    integer(messageId),
    // 隐式标签：结果字段直接位于 APPLICATION 标签下。
    application(
      applicationTag,
      Buffer.concat([enumerated(resultCode), octetString(''), octetString('')]),
      true,
    ),
  ])
}

function makeEntry(messageId: number, entry: MockEntry): Buffer {
  const attributes = Object.entries(entry.attributes).map(([name, value]) => {
    const values = Array.isArray(value) ? value : [value]
    return sequence([octetString(name), setOf(values.map((item) => octetString(item)))])
  })
  return sequence([
    integer(messageId),
    application(4, Buffer.concat([octetString(entry.dn), sequence(attributes)]), true),
  ])
}

class MockLdapServer {
  readonly state: MockState = {
    connections: 0,
    serviceBinds: 0,
    userBinds: 0,
    searches: 0,
    scopes: [],
    baseDns: [],
    filters: [],
    attributeLists: [],
    events: [],
  }
  readonly #behavior: MockBehavior
  readonly #server: Server
  readonly #sockets = new Set<Socket>()
  port = 0

  constructor(behavior: MockBehavior, tlsMaterial?: { key: string; cert: string }) {
    this.#behavior = behavior
    const handler = (socket: Socket): void => {
      this.state.connections += 1
      this.#sockets.add(socket)
      socket.on('close', () => this.#sockets.delete(socket))
      socket.on('error', () => {})
      const decoder = new LdapFrameDecoder()
      socket.on('data', (chunk: Buffer) => {
        let frames: Buffer[]
        try {
          frames = decoder.push(chunk)
        } catch {
          socket.destroy()
          return
        }
        for (const frame of frames) this.#handle(socket, frame)
      })
    }
    this.#server =
      tlsMaterial === undefined
        ? createNetServer(handler)
        : createTlsServer({ key: tlsMaterial.key, cert: tlsMaterial.cert }, handler)
    this.#server.on('tlsClientError', () => {})
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve))
    this.port = (this.#server.address() as AddressInfo).port
    return this.port
  }

  async close(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy()
    await new Promise<void>((resolve) => this.#server.close(() => resolve()))
  }

  #handle(socket: Socket, frame: Buffer): void {
    const { element } = decodeElement(frame)
    const parts = decodeChildren(element.content)
    const messageId = readInteger(parts[0]!)
    const op = parts[1]!

    if (isApplication(op, 0)) {
      const fields = decodeChildren(op.content)
      const dn = readUtf8(fields[1]!)
      const secret = fields[2]!.content.toString('utf8')
      const service = this.#behavior.serviceBind
      if (
        service !== undefined &&
        service.dn === dn &&
        service.secret === secret
      ) {
        this.state.serviceBinds += 1
        this.state.events.push('service-bind')
        socket.write(makeResult(messageId, 1, service.resultCode ?? 0))
      } else {
        this.state.userBinds += 1
        this.state.events.push('user-bind')
        socket.write(makeResult(messageId, 1, this.#behavior.userBindResultCode ?? 0))
      }
      return
    }

    if (isApplication(op, 3)) {
      this.state.searches += 1
      this.state.events.push('search')
      const fields = decodeChildren(op.content)
      this.state.baseDns.push(readUtf8(fields[0]!))
      this.state.scopes.push(readInteger(fields[1]!))
      this.state.filters.push(fields[6]!)
      this.state.attributeLists.push(decodeChildren(fields[7]!.content).map(readUtf8))
      if (this.#behavior.noResponse === true) return
      for (const entry of this.#behavior.entries ?? []) {
        socket.write(makeEntry(messageId, entry))
      }
      socket.write(makeResult(messageId, 5, this.#behavior.searchResultCode ?? 0))
      return
    }

    if (isApplication(op, 2)) {
      this.state.events.push('unbind')
      socket.end()
    }
  }
}

function config(port: number, overrides: Partial<LdapProviderConfig> = {}): LdapProviderConfig {
  return {
    url: `ldap://127.0.0.1:${port}`,
    baseDn: 'dc=example,dc=com',
    bindDn: 'cn=svc,dc=example,dc=com',
    bindSecret: 'svc-secret',
    userFilter: '(uid={username})',
    attrUsername: 'uid',
    attrEmail: 'mail',
    attrDisplayName: 'displayName',
    caPem: null,
    ...overrides,
  }
}

const GUID_BYTES = Buffer.from(Array.from({ length: 16 }, (_, index) => index + 1))
const GUID_TEXT = '04030201-0605-0807-090a-0b0c0d0e0f10'

function aliceEntry(): MockEntry {
  return {
    dn: 'uid=alice,ou=people,dc=example,dc=com',
    attributes: {
      uid: 'alice',
      mail: 'alice@example.com',
      displayName: 'Alice',
      objectGUID: GUID_BYTES,
    },
  }
}

function makeTlsMaterial(): { dir: string; key: string; cert: string } | null {
  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-ldap-tls-'))
  try {
    const cnf = join(dir, 'openssl.cnf')
    writeFileSync(
      cnf,
      [
        '[req]',
        'prompt = no',
        'distinguished_name = dn',
        'x509_extensions = v3',
        '[dn]',
        'CN = 127.0.0.1',
        '[v3]',
        'subjectAltName = IP:127.0.0.1',
        'basicConstraints = critical,CA:TRUE',
        'keyUsage = digitalSignature,keyEncipherment',
        'extendedKeyUsage = serverAuth',
        '',
      ].join('\n'),
    )
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-sha256',
        '-nodes',
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
        '-days',
        '1',
        '-config',
        cnf,
      ],
      { stdio: 'ignore' },
    )
    return {
      dir,
      key: readFileSync(join(dir, 'key.pem'), 'utf8'),
      cert: readFileSync(join(dir, 'cert.pem'), 'utf8'),
    }
  } catch {
    rmSync(dir, { recursive: true, force: true })
    return null
  }
}

const tlsMaterial = makeTlsMaterial()
const servers: MockLdapServer[] = []

async function start(behavior: MockBehavior, tls = false): Promise<MockLdapServer> {
  const server = new MockLdapServer(
    behavior,
    tls && tlsMaterial !== null ? { key: tlsMaterial.key, cert: tlsMaterial.cert } : undefined,
  )
  await server.listen()
  servers.push(server)
  return server
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
})

async function waitForEvent(server: MockLdapServer, event: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (server.state.events.includes(event)) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`missing event: ${event}`)
}

afterAll(() => {
  if (tlsMaterial !== null) rmSync(tlsMaterial.dir, { recursive: true, force: true })
})

test('formatObjectGuid converts AD binary GUID to canonical UUID', () => {
  expect(formatObjectGuid(GUID_BYTES)).toBe(GUID_TEXT)
  expect(() => formatObjectGuid(Buffer.alloc(15))).toThrow(LdapError)
})

test('authenticate: service bind → subtree search → user bind; objectGUID is the subject', async () => {
  const server = await start({
    serviceBind: { dn: 'cn=svc,dc=example,dc=com', secret: 'svc-secret' },
    entries: [aliceEntry()],
  })
  const client = new LdapClient({ allowPlaintext: true })
  const record = await client.authenticate(config(server.port), 'alice', 'user-secret')
  await waitForEvent(server, 'unbind')

  expect(record).toEqual({
    dn: 'uid=alice,ou=people,dc=example,dc=com',
    subject: GUID_TEXT,
    username: 'alice',
    email: 'alice@example.com',
    displayName: 'Alice',
  })
  expect(server.state.events).toEqual(['service-bind', 'search', 'user-bind', 'unbind'])
  expect(server.state.scopes).toEqual([2])
  expect(server.state.baseDns).toEqual(['dc=example,dc=com'])
  expect(server.state.attributeLists[0]![0]).toBe('uid')
  expect(new Set(server.state.attributeLists[0])).toEqual(
    new Set(['uid', 'objectGUID', 'entryUUID', 'mail', 'displayName']),
  )

  const filter = server.state.filters[0]!
  expect(filter.tag).toBe(0xa3)
  // RFC 4511 使用 IMPLICIT TAGS：[3] 直接包含 attr/value，没有内层 SEQUENCE。
  const assertion = decodeChildren(filter.content)
  expect(readUtf8(assertion[0]!)).toBe('uid')
  expect(readUtf8(assertion[1]!)).toBe('alice')
})

test('anonymous bind: no service bind, entryUUID lowercased, dn fallback', async () => {
  const server = await start({
    entries: [
      {
        dn: 'uid=bob,ou=people,dc=example,dc=com',
        attributes: { uid: 'bob', entryUUID: 'ABCD-1234' },
      },
    ],
  })
  const client = new LdapClient({ allowPlaintext: true })
  const record = await client.authenticate(
    config(server.port, { bindDn: null, bindSecret: null, attrEmail: null, attrDisplayName: null }),
    'bob',
    'user-secret',
  )
  expect(record.subject).toBe('abcd-1234')
  expect(record.email).toBeNull()
  expect(record.displayName).toBeNull()
  await waitForEvent(server, 'unbind')
  expect(server.state.events).toEqual(['search', 'user-bind', 'unbind'])
  expect(server.state.serviceBinds).toBe(0)

  const fallback = await start({
    entries: [{ dn: 'uid=carol,dc=example,dc=com', attributes: { uid: 'carol' } }],
  })
  const second = await client.authenticate(
    config(fallback.port, { bindDn: null, bindSecret: null, attrEmail: null, attrDisplayName: null }),
    'carol',
    'user-secret',
  )
  expect(second.subject).toBe('dn:uid=carol,dc=example,dc=com')
})

test('ambiguous search fails closed before the user bind', async () => {
  const server = await start({
    serviceBind: { dn: 'cn=svc,dc=example,dc=com', secret: 'svc-secret' },
    entries: [aliceEntry(), { ...aliceEntry(), dn: 'uid=alice,ou=other,dc=example,dc=com' }],
  })
  const client = new LdapClient({ allowPlaintext: true })
  const error = await client.authenticate(config(server.port), 'alice', 'user-secret').catch(
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(LdapError)
  expect((error as LdapError).code).toBe('ldap_ambiguous')
  expect(server.state.userBinds).toBe(0)
})

test('zero results, bad user secret and empty secret have distinct fixed codes', async () => {
  const empty = await start({ entries: [] })
  const client = new LdapClient({ allowPlaintext: true })
  const notFound = await client
    .authenticate(config(empty.port, { bindDn: null, bindSecret: null }), 'nobody', 'secret')
    .catch((reason: unknown) => reason)
  expect((notFound as LdapError).code).toBe('ldap_user_not_found')

  const badPassword = await start({
    serviceBind: { dn: 'cn=svc,dc=example,dc=com', secret: 'svc-secret' },
    entries: [aliceEntry()],
    userBindResultCode: 49,
  })
  const rejected = await client
    .authenticate(config(badPassword.port), 'alice', 'wrong')
    .catch((reason: unknown) => reason)
  expect((rejected as LdapError).code).toBe('ldap_invalid_credentials')

  const untouched = await start({ entries: [aliceEntry()] })
  const emptyPassword = await client
    .authenticate(config(untouched.port, { bindDn: null, bindSecret: null }), 'alice', '')
    .catch((reason: unknown) => reason)
  expect((emptyPassword as LdapError).code).toBe('ldap_empty_credential')
  expect(untouched.state.connections).toBe(0)
})

test('service bind failure, missing base DN and timeouts keep fixed codes', async () => {
  const serviceFailure = await start({
    serviceBind: {
      dn: 'cn=svc,dc=example,dc=com',
      secret: 'svc-secret',
      resultCode: 49,
    },
    entries: [aliceEntry()],
  })
  const client = new LdapClient({ allowPlaintext: true })
  const bindError = await client
    .authenticate(config(serviceFailure.port), 'alice', 'secret')
    .catch((reason: unknown) => reason)
  expect((bindError as LdapError).code).toBe('ldap_bind_failed')
  expect(serviceFailure.state.searches).toBe(0)

  const missingBase = await start({ searchResultCode: 32, entries: [] })
  const baseError = await client
    .authenticate(config(missingBase.port, { bindDn: null, bindSecret: null }), 'alice', 'secret')
    .catch((reason: unknown) => reason)
  expect((baseError as LdapError).code).toBe('ldap_base_dn_not_found')

  const silent = await start({ noResponse: true })
  const timeoutClient = new LdapClient({
    allowPlaintext: true,
    connectTimeoutMs: 500,
    operationTimeoutMs: 150,
  })
  const timeoutError = await timeoutClient
    .authenticate(config(silent.port, { bindDn: null, bindSecret: null }), 'alice', 'secret')
    .catch((reason: unknown) => reason)
  expect((timeoutError as LdapError).code).toBe('ldap_timeout')
})

test('plaintext LDAP is refused unless explicitly enabled', async () => {
  const client = new LdapClient()
  const error = await client
    .authenticate(config(1), 'alice', 'secret')
    .catch((reason: unknown) => reason)
  expect((error as LdapError).code).toBe('ldap_plaintext_forbidden')

  const server = await start({
    entries: [aliceEntry()],
  })
  const allowed = new LdapClient({ allowPlaintext: true })
  await expect(
    allowed.authenticate(config(server.port, { bindDn: null, bindSecret: null }), 'alice', 'secret'),
  ).resolves.toBeDefined()
})

test('testConnection verifies the base DN with a base-scope search', async () => {
  const server = await start({
    serviceBind: { dn: 'cn=svc,dc=example,dc=com', secret: 'svc-secret' },
    entries: [{ dn: 'dc=example,dc=com', attributes: {} }],
  })
  const client = new LdapClient({ allowPlaintext: true })
  const result = await client.testConnection(config(server.port))
  expect(result).toEqual({
    urlHost: `127.0.0.1:${server.port}`,
    baseDn: 'dc=example,dc=com',
    tls: false,
  })
  expect(server.state.scopes).toEqual([0])
  expect(server.state.attributeLists[0]).toEqual(['1.1'])
  expect(server.state.filters[0]!.tag).toBe(0x87)
})

test.skipIf(tlsMaterial === null)('LDAPS: trusts a configured CA PEM and fails closed otherwise', async () => {
  const server = await start(
    {
      serviceBind: { dn: 'cn=svc,dc=example,dc=com', secret: 'svc-secret' },
      entries: [aliceEntry()],
    },
    true,
  )
  const url = `ldaps://127.0.0.1:${server.port}`
  const client = new LdapClient()
  const record = await client.authenticate(
    config(server.port, { url, caPem: tlsMaterial!.cert }),
    'alice',
    'user-secret',
  )
  expect(record.subject).toBe(GUID_TEXT)

  const untrusted = await client
    .authenticate(config(server.port, { url }), 'alice', 'user-secret')
    .catch((reason: unknown) => reason)
  expect((untrusted as LdapError).code).toBe('ldap_tls_failed')
})
