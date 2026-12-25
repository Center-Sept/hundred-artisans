import { expect, test } from 'vitest'
import {
  BerError,
  LdapFrameDecoder,
  MAX_ELEMENTS,
  application,
  boolean,
  context,
  decodeChildren,
  decodeElement,
  enumerated,
  integer,
  nullValue,
  octetString,
  readInteger,
  sequence,
  tlv,
} from '../src/sso/ldap/ber'

test('length: short form and long form boundaries', () => {
  expect(integer(0).toString('hex')).toBe('020100')
  expect(integer(127).toString('hex')).toBe('02017f')
  expect(integer(128).toString('hex')).toBe('02020080')
  expect(integer(255).toString('hex')).toBe('020200ff')
  expect(integer(256).toString('hex')).toBe('02020100')
  expect(octetString('a'.repeat(128)).subarray(0, 4).toString('hex')).toBe('04818061')
})

test('primitive encodings match LDAP wire format', () => {
  expect(boolean(true).toString('hex')).toBe('0101ff')
  expect(boolean(false).toString('hex')).toBe('010100')
  expect(enumerated(2).toString('hex')).toBe('0a0102')
  expect(nullValue().toString('hex')).toBe('0500')
  expect(application(0, Buffer.from([0x02, 0x01, 0x03]), true).toString('hex')).toBe(
    '6003020103',
  )
  expect(application(2, Buffer.alloc(0), false).toString('hex')).toBe('4200')
  expect(context(7, Buffer.from('uid'), false).toString('hex')).toBe('8703756964')
})

test('decode: roundtrip a sequence and read its children', () => {
  const encoded = sequence([integer(42), octetString('hello'), boolean(false)])
  const { element, end } = decodeElement(encoded)
  expect(end).toBe(encoded.length)
  expect(element.tag).toBe(0x30)
  const children = decodeChildren(element.content)
  expect(children).toHaveLength(3)
  expect(readInteger(children[0]!)).toBe(42)
  expect(children[1]!.content.toString('utf8')).toBe('hello')
  expect(children[2]!.content[0]).toBe(0x00)
})

test('decode rejects indefinite length, high tag numbers and oversized values', () => {
  expect(() => decodeElement(Buffer.from([0x30, 0x80]))).toThrow(BerError)
  expect(() => decodeElement(Buffer.from([0x3f, 0x00]))).toThrow(BerError)
  expect(() => tlv(0x3f, Buffer.alloc(0))).toThrow(BerError)
  // 0x00100001 = 1 MiB + 1
  expect(() => decodeElement(Buffer.from([0x30, 0x84, 0x00, 0x10, 0x00, 0x01]))).toThrow(
    /too large/,
  )
  expect(() => decodeElement(Buffer.from([0x30, 0x02, 0x04]))).toThrow(/truncated/)
})

test('decode enforces nesting depth and element count', () => {
  let nested = sequence([])
  for (let index = 0; index < 40; index += 1) nested = sequence([nested])
  const walk = (buffer: Buffer, depth: number): void => {
    const { element } = decodeElement(buffer)
    const children = decodeChildren(element.content, depth)
    for (const child of children) walk(tlv(child.tag, child.content), depth + 1)
  }
  expect(() => walk(nested, 0)).toThrow(/nesting too deep/)

  const many = Buffer.concat(Array.from({ length: MAX_ELEMENTS + 1 }, () => nullValue()))
  expect(() => decodeChildren(many)).toThrow(/too many elements/)
})

test('frame decoder handles fragmentation, coalescing and rejects junk', () => {
  const first = sequence([integer(1), application(2, Buffer.alloc(0), false)])
  const second = sequence([integer(2), application(2, Buffer.alloc(0), false)])
  const decoder = new LdapFrameDecoder()
  expect(decoder.push(Buffer.from([0x30]))).toEqual([])
  const frames = decoder.push(first.subarray(1))
  expect(frames).toHaveLength(1)
  expect(frames[0]!.equals(first)).toBe(true)
  expect(decoder.pendingBytes).toBe(0)

  const coalesced = decoder.push(Buffer.concat([first, second]))
  expect(coalesced).toHaveLength(2)
  expect(coalesced[0]!.equals(first)).toBe(true)
  expect(coalesced[1]!.equals(second)).toBe(true)

  expect(() => new LdapFrameDecoder().push(Buffer.from([0x31, 0x00]))).toThrow(BerError)
  expect(() => new LdapFrameDecoder().push(Buffer.from([0x30, 0x80]))).toThrow(BerError)
})

test('frame decoder reassembles a large frame delivered one byte at a time', () => {
  const frame = sequence([
    integer(7),
    application(
      4,
      Buffer.concat([octetString('cn=x'), sequence([octetString('x'.repeat(4096))])]),
      true,
    ),
  ])
  const decoder = new LdapFrameDecoder()
  const frames: Buffer[] = []
  for (let index = 0; index < frame.length; index += 1) {
    frames.push(...decoder.push(frame.subarray(index, index + 1)))
  }
  expect(frames).toHaveLength(1)
  expect(frames[0]!.equals(frame)).toBe(true)
  expect(decoder.pendingBytes).toBe(0)
})
