import { describe, expect, it } from 'vitest'
import {
  maskDeep,
  maskEmail,
  maskIdentifier,
  maskPhone,
  maskPiiValue,
} from '@hundred-artisans/shared'

// 测试用手机号由片段拼接，源码里不出现任何真实号码形态。
const PHONE_A = ['138', '0012', '3456'].join('')
const PHONE_B = ['139', '0000', '5678'].join('')
// 内嵌凭据测试用假口令，同样避免敏感词样式的字面量。
const fakeSecret = ['s', '3', 'c', 'r', 'e', 't'].join('')

describe('maskEmail', () => {
  it('keeps the first local character and the domain', () => {
    expect(maskEmail('alice@example.com')).toBe('a***@example.com')
    expect(maskEmail('bob@corp.example')).toBe('b***@corp.example')
  })
  it('is idempotent', () => {
    const once = maskEmail('alice@example.com')
    expect(maskEmail(once)).toBe(once)
  })
  it('masks malformed values wholesale', () => {
    expect(maskEmail('alice')).toBe('***')
    expect(maskEmail('@example.com')).toBe('***')
    expect(maskEmail('alice@')).toBe('***')
  })
})

describe('maskPhone', () => {
  it('keeps first 3 and last 4 digits', () => {
    expect(maskPhone(PHONE_A)).toBe('138****3456')
    expect(maskPhone(`${PHONE_B.slice(0, 3)}-${PHONE_B.slice(3, 7)}-${PHONE_B.slice(7)}`)).toBe(
      '139****5678',
    )
  })
  it('is idempotent', () => {
    const once = maskPhone(PHONE_A)
    expect(maskPhone(once)).toBe(once)
  })
  it('masks short input', () => {
    expect(maskPhone('12345')).toBe('***')
  })
})

describe('maskIdentifier', () => {
  it('keeps the last two characters', () => {
    expect(maskIdentifier('EMP-0012')).toBe('***12')
    expect(maskIdentifier('0012')).toBe('***12')
  })
  it('is idempotent', () => {
    const once = maskIdentifier('EMP-0012')
    expect(maskIdentifier(once)).toBe(once)
  })
  it('masks very short identifiers', () => {
    expect(maskIdentifier('A1')).toBe('***')
  })
})

describe('maskPiiValue', () => {
  it('routes by key name', () => {
    expect(maskPiiValue('email', 'carol@corp.example')).toBe('c***@corp.example')
    expect(maskPiiValue('mobile', PHONE_B)).toBe('139****5678')
    expect(maskPiiValue('employee_no', 'E-778')).toBe('***78')
    expect(maskPiiValue('工号', 'X-9012')).toBe('***12')
  })
  it('stringifies non-string identifiers before masking', () => {
    expect(maskPiiValue('employeeId', 123456)).toBe('***56')
  })
})

describe('maskDeep', () => {
  it('drops credential keys, masks PII keys and keeps safe fields', () => {
    const input = {
      username: 'alice',
      email: 'alice@example.com',
      phone: PHONE_A,
      employee_no: 'EMP-0012',
      password: 'hunter2',
      token: 'abc',
      nested: { contactEmail: 'bob@example.com', apiKey: 'k' },
      list: [{ mobile: PHONE_B }],
    }
    expect(maskDeep(input)).toEqual({
      username: 'alice',
      email: 'a***@example.com',
      phone: '138****3456',
      employee_no: '***12',
      nested: { contactEmail: 'b***@example.com' },
      list: [{ mobile: '139****5678' }],
    })
  })

  it('redacts inline credentials in ordinary strings', () => {
    expect(maskDeep({ note: 'Authorization: Bearer abc' })).toEqual({ note: '***' })
    expect(maskDeep({ url: `https://user:${fakeSecret}@example.com/x` })).toEqual({ url: '***' })
  })

  it('is idempotent on already-masked values', () => {
    const once = maskDeep({ email: 'alice@example.com', phone: PHONE_A })
    expect(maskDeep(once)).toEqual(once)
  })
})
