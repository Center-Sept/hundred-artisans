import { describe, expect, it } from 'vitest'
import { AUTO_MODEL, CODE_MODEL, LIGHT_MODEL, WRITE_MODEL, chooseModel, estimateInputTokens } from './policy.mjs'

const user = (text) => ({ role: 'user', content: text })

describe('model router policy', () => {
  it('defaults to the light model without tools or intent keywords', () => {
    const decision = chooseModel({ model: AUTO_MODEL, messages: [user('你好，今天怎么样')] })
    expect(decision.model).toBe(LIGHT_MODEL)
    expect(decision.reason).toBe('default')
  })

  it('routes agent loops with repeated tool messages to the code model', () => {
    const messages = [
      user('修一下这个报错'),
      { role: 'tool', content: 'tool result 1' },
      { role: 'tool', content: 'tool result 2' },
      { role: 'tool', content: 'tool result 3' },
      { role: 'tool', content: 'tool result 4' },
    ]
    const decision = chooseModel({ model: AUTO_MODEL, messages, tools: [{ type: 'function' }] })
    expect(decision.model).toBe(CODE_MODEL)
    expect(decision.reason).toBe('agent-loop')
  })

  it('routes writing intent without code intent to the writing model', () => {
    const decision = chooseModel({ model: AUTO_MODEL, messages: [user('帮我写一份项目汇报文档')] })
    expect(decision.model).toBe(WRITE_MODEL)
    expect(decision.reason).toBe('writing')
  })

  it('writing keywords lose to explicit code intent', () => {
    const decision = chooseModel({ model: AUTO_MODEL, messages: [user('写一个部署脚本并总结方案')] })
    expect(decision.model).toBe(CODE_MODEL)
    expect(decision.reason).toBe('code-question')
  })

  it('routes very long contexts to the code model', () => {
    const longText = 'a'.repeat(4 * 60_000)
    const decision = chooseModel({ model: AUTO_MODEL, messages: [user(longText)] })
    expect(decision.model).toBe(CODE_MODEL)
    expect(decision.reason).toBe('long-context')
  })

  it('image requests stay on the light model and say why', () => {
    const decision = chooseModel({
      model: AUTO_MODEL,
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://x/y.png' } }] }],
    })
    expect(decision.model).toBe(LIGHT_MODEL)
    expect(decision.reason).toBe('image-unverified')
  })

  it('estimates CJK and ASCII roughly', () => {
    expect(estimateInputTokens([user('你好')])).toBe(2)
    expect(estimateInputTokens([user('abcdefgh')])).toBe(2)
  })
})
