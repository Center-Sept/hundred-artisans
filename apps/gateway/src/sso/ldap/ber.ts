/**
 * 最小 BER 编解码（LDAP v3 用到的子集），不引入第三方依赖。
 *
 * 只支持 definite length；拒绝 indefinite、high-tag-number、超过 1 MiB 的
 * 消息、超过 32 层的嵌套与超过 4096 个元素。LDAP 客户端只解析自己协议的
 * 响应，不需要通用 ASN.1。
 */

export const MAX_MESSAGE_BYTES = 1024 * 1024
export const MAX_DEPTH = 32
export const MAX_ELEMENTS = 4096

export class BerError extends Error {
  override name = 'BerError'
}

const TAG_SEQUENCE = 0x30
const TAG_SET = 0x31
const TAG_INTEGER = 0x02
const TAG_ENUMERATED = 0x0a
const TAG_OCTET_STRING = 0x04
const TAG_BOOLEAN = 0x01
const TAG_NULL = 0x05

const CLASS_APPLICATION = 0x40
const CLASS_CONTEXT = 0x80
const CONSTRUCTED = 0x20
const TAG_NUMBER_MASK = 0x1f

export interface BerElement {
  /** 完整标识字节（含 class/constructed/编号）。 */
  tag: number
  constructed: boolean
  content: Buffer
}

export function isApplication(element: BerElement, number: number): boolean {
  return (
    (element.tag & 0xc0) === CLASS_APPLICATION && (element.tag & TAG_NUMBER_MASK) === number
  )
}

export function isUniversal(element: BerElement, tag: number): boolean {
  return element.tag === tag
}

function encodeLength(length: number): Buffer {
  if (!Number.isSafeInteger(length) || length < 0) throw new BerError('invalid length')
  if (length > MAX_MESSAGE_BYTES) throw new BerError('value too large')
  if (length < 0x80) return Buffer.from([length])
  const bytes: number[] = []
  let remaining = length
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff)
    remaining = Math.floor(remaining / 256)
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

export function tlv(tag: number, content: Buffer): Buffer {
  if ((tag & TAG_NUMBER_MASK) === TAG_NUMBER_MASK) throw new BerError('high-tag-number forbidden')
  return Buffer.concat([Buffer.from([tag]), encodeLength(content.length), content])
}

export function sequence(items: readonly Buffer[]): Buffer {
  return tlv(TAG_SEQUENCE, Buffer.concat(items))
}

export function setOf(items: readonly Buffer[]): Buffer {
  return tlv(TAG_SET, Buffer.concat(items))
}

function integerContent(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0) throw new BerError('only non-negative integers')
  if (value === 0) return Buffer.from([0])
  const bytes: number[] = []
  let remaining = value
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff)
    remaining = Math.floor(remaining / 256)
  }
  if ((bytes[0]! & 0x80) !== 0) bytes.unshift(0)
  return Buffer.from(bytes)
}

export function integer(value: number): Buffer {
  return tlv(TAG_INTEGER, integerContent(value))
}

export function enumerated(value: number): Buffer {
  return tlv(TAG_ENUMERATED, integerContent(value))
}

export function octetString(value: string | Buffer): Buffer {
  return tlv(TAG_OCTET_STRING, typeof value === 'string' ? Buffer.from(value, 'utf8') : value)
}

export function boolean(value: boolean): Buffer {
  return tlv(TAG_BOOLEAN, Buffer.from([value ? 0xff : 0x00]))
}

export function nullValue(): Buffer {
  return tlv(TAG_NULL, Buffer.alloc(0))
}

export function application(number: number, content: Buffer, constructed: boolean): Buffer {
  if (number < 0 || number > 30) throw new BerError('application tag out of range')
  return tlv(CLASS_APPLICATION | (constructed ? CONSTRUCTED : 0) | number, content)
}

export function context(number: number, content: Buffer, constructed: boolean): Buffer {
  if (number < 0 || number > 30) throw new BerError('context tag out of range')
  return tlv(CLASS_CONTEXT | (constructed ? CONSTRUCTED : 0) | number, content)
}

interface Counters {
  elements: number
}

function readLength(
  buffer: Buffer,
  offset: number,
): { contentLength: number; headerBytes: number } | null {
  if (offset >= buffer.length) return null
  const first = buffer[offset]!
  if (first === 0x80) throw new BerError('indefinite length forbidden')
  if (first < 0x80) return { contentLength: first, headerBytes: 1 }
  const count = first & 0x7f
  if (count === 0 || count > 4) throw new BerError('unsupported length encoding')
  if (offset + 1 + count > buffer.length) return null
  let length = 0
  for (let index = 0; index < count; index += 1) {
    length = length * 256 + buffer[offset + 1 + index]!
  }
  if (length > MAX_MESSAGE_BYTES) throw new BerError('value too large')
  return { contentLength: length, headerBytes: 1 + count }
}

function readTlv(
  buffer: Buffer,
  offset: number,
  depth: number,
  counters: Counters,
): { element: BerElement; end: number } {
  if (depth > MAX_DEPTH) throw new BerError('nesting too deep')
  counters.elements += 1
  if (counters.elements > MAX_ELEMENTS) throw new BerError('too many elements')
  if (offset >= buffer.length) throw new BerError('truncated element')

  const tag = buffer[offset]!
  if ((tag & TAG_NUMBER_MASK) === TAG_NUMBER_MASK) throw new BerError('high-tag-number forbidden')
  const length = readLength(buffer, offset + 1)
  if (length === null) throw new BerError('truncated length')
  const start = offset + 1 + length.headerBytes
  const end = start + length.contentLength
  if (end > buffer.length) throw new BerError('truncated content')
  return {
    element: {
      tag,
      constructed: (tag & CONSTRUCTED) !== 0,
      content: buffer.subarray(start, end),
    },
    end,
  }
}

export function decodeElement(
  buffer: Buffer,
  offset = 0,
): { element: BerElement; end: number } {
  return readTlv(buffer, offset, 0, { elements: 0 })
}

export function decodeChildren(buffer: Buffer, depth = 0): BerElement[] {
  const counters: Counters = { elements: 0 }
  const children: BerElement[] = []
  let offset = 0
  while (offset < buffer.length) {
    const { element, end } = readTlv(buffer, offset, depth + 1, counters)
    children.push(element)
    offset = end
  }
  return children
}

export function readInteger(element: BerElement): number {
  if (element.tag !== TAG_INTEGER && element.tag !== TAG_ENUMERATED) {
    throw new BerError('expected INTEGER/ENUMERATED')
  }
  const content = element.content
  if (content.length === 0 || content.length > 4) throw new BerError('unsupported integer size')
  if ((content[0]! & 0x80) !== 0) throw new BerError('negative integer forbidden')
  let value = 0
  for (const byte of content) value = value * 256 + byte
  return value
}

export function readBoolean(element: BerElement): boolean {
  if (element.tag !== TAG_BOOLEAN || element.content.length !== 1) {
    throw new BerError('expected BOOLEAN')
  }
  return element.content[0] !== 0x00
}

export function readOctetString(element: BerElement): Buffer {
  if (element.tag !== TAG_OCTET_STRING) throw new BerError('expected OCTET STRING')
  return element.content
}

export function readUtf8(element: BerElement): string {
  return readOctetString(element).toString('utf8')
}

/**
 * 增量分帧：LDAPMessage 是 top-level SEQUENCE，按长度取出完整帧。
 * 支持 TCP 分片与粘包；任何非法长度立即抛错（调用方应断连接）。
 *
 * 缓冲按容量翻倍增长、消费后压缩，保证「大帧被拆成大量小分片」时
 * 总拷贝量是 O(n) 而不是每次 push 都拼接前缀的 O(n²)。
 */
export class LdapFrameDecoder {
  #buffer: Buffer = Buffer.alloc(0)
  #start = 0
  #end = 0

  push(chunk: Buffer): Buffer[] {
    if (chunk.length > 0) this.#append(chunk)

    const frames: Buffer[] = []
    while (this.#end - this.#start >= 2) {
      if (this.#buffer[this.#start] !== TAG_SEQUENCE) {
        throw new BerError('LDAPMessage must start with SEQUENCE')
      }
      // readLength 只看得到尚未消费的头部，长度不完整时返回 null。
      const length = readLength(this.#buffer.subarray(this.#start, this.#end), 1)
      if (length === null) break
      const total = 1 + length.headerBytes + length.contentLength
      if (this.#end - this.#start < total) break
      // 复制出帧，避免长期持有整个增长缓冲；帧本身受 1 MiB 上限约束。
      frames.push(Buffer.from(this.#buffer.subarray(this.#start, this.#start + total)))
      this.#start += total
    }

    if (this.#start === this.#end) {
      this.#start = 0
      this.#end = 0
    } else if (this.#start >= this.#buffer.length / 2) {
      this.#compact()
    }
    return frames
  }

  #append(chunk: Buffer): void {
    const needed = this.#end + chunk.length
    if (needed > this.#buffer.length) {
      const capacity = Math.max(needed, Math.max(1024, this.#buffer.length * 2))
      const next = Buffer.allocUnsafe(capacity)
      this.#buffer.copy(next, 0, this.#start, this.#end)
      this.#end -= this.#start
      this.#start = 0
      this.#buffer = next
    }
    chunk.copy(this.#buffer, this.#end)
    this.#end += chunk.length
  }

  #compact(): void {
    this.#buffer.copy(this.#buffer, 0, this.#start, this.#end)
    this.#end -= this.#start
    this.#start = 0
  }

  /** 仅供测试/诊断：尚未被消费的字节数。 */
  get pendingBytes(): number {
    return this.#end - this.#start
  }
}
