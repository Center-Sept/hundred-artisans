// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { recentProjectId, rememberProject } from '../src/project-context'

afterEach(() => {
  window.localStorage.clear()
  vi.restoreAllMocks()
})

describe('project context', () => {
  it('remembers the most recent project per user', () => {
    rememberProject(1, 12)
    rememberProject(2, 34)

    expect(recentProjectId(1)).toBe(12)
    expect(recentProjectId(2)).toBe(34)
    expect(recentProjectId(3)).toBeNull()
  })

  it('overwrites the previous project for the same user', () => {
    rememberProject(1, 12)
    rememberProject(1, 56)

    expect(recentProjectId(1)).toBe(56)
  })

  it('ignores malformed stored values', () => {
    window.localStorage.setItem('hundred-artisans.recent-project.1', 'not-a-number')

    expect(recentProjectId(1)).toBeNull()
  })

  it('degrades quietly when localStorage is unavailable', () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage')
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('blocked')
      },
    })
    try {
      expect(() => rememberProject(1, 12)).not.toThrow()
      expect(recentProjectId(1)).toBeNull()
    } finally {
      if (descriptor !== undefined) Object.defineProperty(window, 'localStorage', descriptor)
    }
  })
})
