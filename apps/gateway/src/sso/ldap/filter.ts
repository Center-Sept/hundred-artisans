/**
 * LDAP 搜索过滤器的安全子集：equality、present、and/or/not。
 *
 * 只支持这三种语法是刻意的：用户过滤器来自管理员配置，值来自登录框。
 * 我们在拼接前按 RFC 4515 转义用户输入，并在保存/使用前做一次解析，
 * 任何 substring 等未支持形式直接拒绝，避免把输入变成过滤器结构。
 */

import { context, octetString, sequence } from './ber.js'

export const FILTER_USERNAME_TOKEN = '{username}'

const ATTRIBUTE_PATTERN = /^[A-Za-z][A-Za-z0-9.-]{0,63}$/

export class LdapFilterError extends Error {
  override name = 'LdapFilterError'
}

export type LdapFilter =
  | { type: 'and'; filters: LdapFilter[] }
  | { type: 'or'; filters: LdapFilter[] }
  | { type: 'not'; filter: LdapFilter }
  | { type: 'equality'; attribute: string; value: string }
  | { type: 'present'; attribute: string }

/** RFC 4515：反斜杠、NUL、左右括号、星号必须转义。 */
export function escapeFilterValue(value: string): string {
  let out = ''
  for (const char of value) {
    switch (char) {
      case '\\':
        out += '\\5c'
        break
      case '\u0000':
        out += '\\00'
        break
      case '(':
        out += '\\28'
        break
      case ')':
        out += '\\29'
        break
      case '*':
        out += '\\2a'
        break
      default:
        out += char
    }
  }
  return out
}

/** 把模板里的 `{username}` 全部替换为转义后的用户名（不做结构解释）。 */
export function buildUserFilter(template: string, username: string): string {
  if (!template.includes(FILTER_USERNAME_TOKEN)) {
    throw new LdapFilterError(`filter must contain ${FILTER_USERNAME_TOKEN}`)
  }
  return template.split(FILTER_USERNAME_TOKEN).join(escapeFilterValue(username))
}

export function parseLdapFilter(input: string): LdapFilter {
  return new Parser(input).parse()
}

/** 保存管理员过滤器前的预校验：用安全占位值跑一遍解析。 */
export function validateUserFilter(template: string): LdapFilter {
  return parseLdapFilter(buildUserFilter(template, 'placeholder'))
}

export function userFilterFor(template: string, username: string): LdapFilter {
  return parseLdapFilter(buildUserFilter(template, username))
}

export function encodeFilter(filter: LdapFilter): Buffer {
  switch (filter.type) {
    case 'and':
      return context(0, Buffer.concat(filter.filters.map(encodeFilter)), true)
    case 'or':
      return context(1, Buffer.concat(filter.filters.map(encodeFilter)), true)
    case 'not':
      return context(2, encodeFilter(filter.filter), true)
    case 'equality':
      // RFC 4511 的 ASN.1 模块声明 IMPLICIT TAGS：`[3] AttributeValueAssertion`
      // 直接替代其 SEQUENCE 标签，内容就是 attr/value 两个 TLV，不能再套一层。
      return context(
        3,
        Buffer.concat([octetString(filter.attribute), octetString(filter.value)]),
        true,
      )
    case 'present':
      return context(7, Buffer.from(filter.attribute, 'utf8'), false)
  }
}

class Parser {
  readonly #input: string
  #index = 0

  constructor(input: string) {
    this.#input = input
  }

  parse(): LdapFilter {
    const filter = this.#parseFilter()
    if (this.#index !== this.#input.length) throw new LdapFilterError('trailing characters')
    return filter
  }

  #peek(): string | undefined {
    return this.#input[this.#index]
  }

  #expect(char: string): void {
    if (this.#input[this.#index] !== char) throw new LdapFilterError(`expected "${char}"`)
    this.#index += 1
  }

  #parseFilter(): LdapFilter {
    this.#expect('(')
    const filter = this.#parseComponent()
    this.#expect(')')
    return filter
  }

  #parseComponent(): LdapFilter {
    const char = this.#peek()
    if (char === '&' || char === '|') {
      this.#index += 1
      const filters: LdapFilter[] = []
      while (this.#peek() === '(') filters.push(this.#parseFilter())
      if (filters.length === 0) throw new LdapFilterError('empty and/or list')
      return char === '&' ? { type: 'and', filters } : { type: 'or', filters }
    }
    if (char === '!') {
      this.#index += 1
      if (this.#peek() !== '(') throw new LdapFilterError('NOT takes exactly one filter')
      const filter = this.#parseFilter()
      if (this.#peek() === '(') throw new LdapFilterError('NOT takes exactly one filter')
      return { type: 'not', filter }
    }
    return this.#parseItem()
  }

  #parseItem(): LdapFilter {
    const start = this.#index
    while (this.#index < this.#input.length) {
      const char = this.#input[this.#index]!
      if (char === '=' || char === '(' || char === ')') break
      this.#index += 1
    }
    const attribute = this.#input.slice(start, this.#index)
    if (!ATTRIBUTE_PATTERN.test(attribute)) throw new LdapFilterError('invalid attribute')
    this.#expect('=')

    const bytes: number[] = []
    let stars = 0
    let literals = 0
    while (this.#index < this.#input.length) {
      const char = this.#input[this.#index]!
      if (char === ')') break
      if (char === '(') throw new LdapFilterError('unescaped "(" in value')
      if (char === '\\') {
        const hex = this.#input.slice(this.#index + 1, this.#index + 3)
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
          throw new LdapFilterError('invalid escape sequence')
        }
        bytes.push(Number.parseInt(hex, 16))
        literals += 1
        this.#index += 3
        continue
      }
      if (char === '*') {
        stars += 1
        this.#index += 1
        continue
      }
      const encoded = Buffer.from(char, 'utf8')
      for (const byte of encoded) bytes.push(byte)
      literals += 1
      this.#index += 1
    }

    if (stars > 0) {
      if (stars === 1 && literals === 0) return { type: 'present', attribute }
      throw new LdapFilterError('substring filters are not supported')
    }
    return { type: 'equality', attribute, value: Buffer.from(bytes).toString('utf8') }
  }
}
