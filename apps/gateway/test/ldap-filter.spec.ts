import { expect, test } from 'vitest'
import {
  LdapFilterError,
  buildUserFilter,
  encodeFilter,
  escapeFilterValue,
  parseLdapFilter,
  userFilterFor,
  validateUserFilter,
  type LdapFilter,
} from '../src/sso/ldap/filter'
import { decodeChildren, decodeElement, readUtf8 } from '../src/sso/ldap/ber'

test('escapeFilterValue follows RFC 4515 for the five special characters', () => {
  expect(escapeFilterValue('a*b(c)\\d\u0000')).toBe('a\\2ab\\28c\\29\\5cd\\00')
  expect(escapeFilterValue('plain-ü')).toBe('plain-ü')
})

test('template requires {username} and substitutes every occurrence', () => {
  expect(() => buildUserFilter('(uid=fixed)', 'alice')).toThrow(LdapFilterError)
  expect(buildUserFilter('(uid={username})', 'alice')).toBe('(uid=alice)')
  expect(buildUserFilter('(|(uid={username})(mail={username}))', 'a*b')).toBe(
    '(|(uid=a\\2ab)(mail=a\\2ab))',
  )
  expect(validateUserFilter('(&(uid={username})(objectClass=person))').type).toBe('and')
})

test('parse: equality, present, and/or/not', () => {
  expect(parseLdapFilter('(uid=alice)')).toEqual({
    type: 'equality',
    attribute: 'uid',
    value: 'alice',
  })
  expect(parseLdapFilter('(mail=*)')).toEqual({ type: 'present', attribute: 'mail' })
  expect(parseLdapFilter('(&(uid=alice)(objectClass=person))')).toEqual({
    type: 'and',
    filters: [
      { type: 'equality', attribute: 'uid', value: 'alice' },
      { type: 'equality', attribute: 'objectClass', value: 'person' },
    ],
  })
  expect(parseLdapFilter('(|(a=1)(b=2))').type).toBe('or')
  expect(parseLdapFilter('(!(disabled=TRUE))')).toEqual({
    type: 'not',
    filter: { type: 'equality', attribute: 'disabled', value: 'TRUE' },
  })
})

test('parse: escaped star is a literal, unescaped substring is rejected', () => {
  expect(parseLdapFilter('(cn=a\\2ab)')).toEqual({
    type: 'equality',
    attribute: 'cn',
    value: 'a*b',
  })
  expect(() => parseLdapFilter('(cn=ab*cd)')).toThrow(/substring/)
  expect(() => parseLdapFilter('(cn=**)')).toThrow(/substring/)
})

test('parse: malformed filters are rejected', () => {
  for (const input of [
    '',
    'uid=alice',
    '(uid=alice',
    '(uid=alice)extra',
    '()',
    '(&)',
    '(|)',
    '(!(a=1)(b=2))',
    '(1uid=alice)',
    '(uid=ali\\zz)',
    '(uid=ali(ce)',
  ]) {
    expect(() => parseLdapFilter(input), input).toThrow(LdapFilterError)
  }
})

test('encode: equality wire bytes and structure tags', () => {
  // RFC 4511 IMPLICIT TAGS：a3 直接包含 attr/value 两个 TLV。
  expect(encodeFilter({ type: 'equality', attribute: 'uid', value: 'alice' }).toString('hex')).toBe(
    'a30c04037569640405616c696365',
  )
  expect(encodeFilter({ type: 'present', attribute: 'mail' }).toString('hex')).toBe(
    '87046d61696c',
  )

  const encoded = encodeFilter(parseLdapFilter('(&(uid=alice)(mail=a@b))'))
  const { element } = decodeElement(encoded)
  expect(element.tag).toBe(0xa0)
  const children = decodeChildren(element.content)
  expect(children.map((child) => child.tag)).toEqual([0xa3, 0xa3])
  const assertion = decodeChildren(children[0]!.content)
  expect(assertion).toHaveLength(2)
  expect(readUtf8(assertion[0]!)).toBe('uid')
  expect(readUtf8(assertion[1]!)).toBe('alice')
})

test('injection through the username stays a literal value, never filter structure', () => {
  const hostile = '*)(objectClass=*'
  const filter = userFilterFor('(uid={username})', hostile)
  expect(filter).toEqual({ type: 'equality', attribute: 'uid', value: hostile })

  const encoded = encodeFilter(filter)
  const { element } = decodeElement(encoded)
  if (element.tag !== 0xa3) throw new Error('expected equality tag')
  const assertion = decodeChildren(element.content)
  expect(assertion).toHaveLength(2)

  // 同样的输入若直接拼进模板，必须不能被解析成额外的过滤器组件。
  const unsafe = `(uid=${hostile})`
  expect(() => parseLdapFilter(unsafe)).toThrow(LdapFilterError)
})

test('unicode values roundtrip through parse and encode', () => {
  const filter: LdapFilter = parseLdapFilter('(cn=张三)')
  expect(filter).toEqual({ type: 'equality', attribute: 'cn', value: '张三' })
  const { element } = decodeElement(encodeFilter(filter))
  const assertion = decodeChildren(element.content)
  expect(readUtf8(assertion[1]!)).toBe('张三')
})
