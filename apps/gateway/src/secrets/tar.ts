import type { ManagedFile } from './managed-files.js'

const BLOCK = 512
const UID_GID = 10001
const DIR_MODE = 0o700
const MAX_FILE_BYTES = 256 * 1024
const ZERO_BLOCK = Buffer.alloc(BLOCK)

/** tar 写入只支持普通文件与目录；路径越界或格式非法一律抛错（fail closed）。 */
function validatePath(path: string): void {
  if (path === '' || path.startsWith('/') || path.includes('\0') || path.includes('\\')) {
    throw new Error(`invalid managed file path: ${path}`)
  }
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`invalid managed file path: ${path}`)
    }
  }
}

/** USTAR 的 name 只有 100 字节，长路径按 prefix/name 拆分。 */
function splitName(name: string): { base: string; prefix: string } {
  if (Buffer.byteLength(name, 'utf8') <= 100) return { base: name, prefix: '' }
  const slash = name.lastIndexOf('/')
  if (slash > 0) {
    const prefix = name.slice(0, slash)
    const base = name.slice(slash + 1)
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(base, 'utf8') <= 100) {
      return { base, prefix }
    }
  }
  throw new Error(`managed file path too long for USTAR: ${name}`)
}

function writeString(header: Buffer, value: string, offset: number, length: number): void {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length > length) throw new Error(`tar header field overflow: ${value}`)
  bytes.copy(header, offset)
}

function writeOctal(header: Buffer, value: number, offset: number, length: number): void {
  const text = value.toString(8)
  if (text.length > length - 1) throw new Error(`tar header value overflow: ${value}`)
  header.write(text.padStart(length - 1, '0'), offset, length - 1, 'ascii')
  header[offset + length - 1] = 0
}

function headerFor(name: string, size: number, mode: number, type: '0' | '5'): Buffer {
  const header = Buffer.alloc(BLOCK, 0)
  const { base, prefix } = splitName(name)
  writeString(header, base, 0, 100)
  writeOctal(header, mode, 100, 8)
  writeOctal(header, UID_GID, 108, 8)
  writeOctal(header, UID_GID, 116, 8)
  writeOctal(header, size, 124, 12)
  writeOctal(header, 0, 136, 12)
  // 校验和字段先填空格，算完再写入。
  header.write('        ', 148, 8, 'ascii')
  writeString(header, type, 156, 1)
  writeString(header, 'ustar', 257, 6)
  writeString(header, '00', 263, 2)
  writeString(header, 'dsh', 265, 32)
  writeString(header, 'dsh', 297, 32)
  writeOctal(header, 0, 329, 8)
  writeOctal(header, 0, 337, 8)
  if (prefix !== '') writeString(header, prefix, 345, 155)

  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function padding(size: number): Buffer {
  const remainder = size % BLOCK
  return remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - remainder)
}

function parentDirs(files: ManagedFile[]): string[] {
  const dirs = new Set<string>()
  for (const file of files) {
    const segments = file.path.split('/')
    for (let i = 1; i < segments.length; i++) dirs.add(segments.slice(0, i).join('/'))
  }
  // 父目录先于子目录出现，便于解包器按顺序创建。
  return [...dirs].sort((a, b) => {
    const depth = a.split('/').length - b.split('/').length
    return depth !== 0 ? depth : a.localeCompare(b)
  })
}

/**
 * 手写 USTAR 打包，不引入依赖：uid/gid 10001、目录 0700、文件用给定 mode。
 * 输出以两个 512 字节空块收尾，可直接作为 Docker archive 请求体。
 */
export function buildTar(files: ManagedFile[]): Buffer {
  const chunks: Buffer[] = []
  for (const dir of parentDirs(files)) {
    chunks.push(headerFor(`${dir}/`, 0, DIR_MODE, '5'))
  }
  for (const file of files) {
    validatePath(file.path)
    const body = Buffer.from(file.content, 'utf8')
    chunks.push(headerFor(file.path, body.length, file.mode, '0'), body, padding(body.length))
  }
  chunks.push(ZERO_BLOCK, ZERO_BLOCK)
  return Buffer.concat(chunks)
}

function readString(block: Buffer, offset: number, length: number): string {
  const raw = block.subarray(offset, offset + length)
  const end = raw.indexOf(0)
  return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8')
}

function readOctal(block: Buffer, offset: number, length: number): number {
  const text = readString(block, offset, length).trim()
  if (!/^[0-7]+$/.test(text)) throw new Error('invalid tar archive: bad octal field')
  return parseInt(text, 8)
}

function verifyChecksum(header: Buffer): void {
  const stored = readOctal(header, 148, 8)
  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0)
  if (sum !== stored) throw new Error('invalid tar archive: checksum mismatch')
}

/**
 * 读回 archive 里的唯一普通文件（Docker GET archive 的响应）。
 * 目录项可以存在；多个普通文件、超大文件、非普通文件或损坏的 tar 一律拒绝。
 * 空归档（无任何条目）返回 null。
 */
export function extractSingleFile(tar: Buffer): { name: string; body: string } | null {
  if (!Buffer.isBuffer(tar) || tar.length % BLOCK !== 0) {
    throw new Error('invalid tar archive: length is not 512-byte aligned')
  }
  let offset = 0
  let found: { name: string; body: string } | null = null
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK)
    if (header.every((byte) => byte === 0)) break
    verifyChecksum(header)

    const type = header[156]
    const size = readOctal(header, 124, 12)
    const bodyStart = offset + BLOCK
    const bodyEnd = bodyStart + size
    if (bodyEnd > tar.length) throw new Error('invalid tar archive: truncated entry')
    const paddedEnd = bodyStart + Math.ceil(size / BLOCK) * BLOCK
    if (paddedEnd > tar.length) throw new Error('invalid tar archive: truncated padding')

    const prefix = readString(header, 345, 155)
    const baseName = readString(header, 0, 100)
    const name = prefix === '' ? baseName : `${prefix}/${baseName}`
    // 与写入端同一套路径规则：绝对路径、..、反斜杠、NUL、空段一律拒绝。
    validatePath(type === 0x35 && name.endsWith('/') ? name.slice(0, -1) : name)

    if (type === 0x35) {
      // 目录：只影响布局，不参与「唯一文件」判定。
      if (size !== 0) throw new Error('invalid tar archive: directory with body')
    } else if (type === 0x30 || type === 0x00) {
      if (size > MAX_FILE_BYTES) throw new Error('tar entry exceeds the 256 KiB limit')
      if (found !== null) throw new Error('tar archive contains more than one regular file')
      found = {
        name,
        body: tar.subarray(bodyStart, bodyEnd).toString('utf8'),
      }
    } else {
      throw new Error('tar entry is not a regular file')
    }

    offset = paddedEnd
  }
  return found
}
