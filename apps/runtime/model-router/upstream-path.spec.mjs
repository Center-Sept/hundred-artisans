import { describe, expect, it } from 'vitest'
import { upstreamUrlFor } from './upstream-path.mjs'

const UP = 'http://198.51.100.30:13000/v1'

describe('model router upstream allowlist', () => {
  it('maps the two implemented endpoints', () => {
    expect(upstreamUrlFor(UP, '/v1/chat/completions')).toBe('http://198.51.100.30:13000/v1/chat/completions')
    expect(upstreamUrlFor(UP, '/v1/models')).toBe('http://198.51.100.30:13000/v1/models')
  })

  it('rejects other endpoints and traversal attempts', () => {
    for (const path of [
      '/api/channel/',
      '/v1/../../api/channel',
      '/v1/chat/completions/../../api/user',
      '//evil.example/v1/chat/completions',
      'http://evil.example/v1/chat/completions',
      '/v1/embeddings',
    ]) {
      expect(upstreamUrlFor(UP, path)).toBeNull()
    }
  })

  it('handles an upstream without a trailing /v1', () => {
    expect(upstreamUrlFor('http://gw:13000/v1/', '/v1/models')).toBe('http://gw:13000/v1/models')
  })
})
