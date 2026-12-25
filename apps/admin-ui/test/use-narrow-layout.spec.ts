// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { mount } from '@vue/test-utils'
import { useNarrowLayout } from '../src/use-narrow-layout'

function mountComposable(): ReturnType<typeof useNarrowLayout> {
  let result: ReturnType<typeof useNarrowLayout> | null = null
  const Probe = defineComponent({
    setup() {
      result = useNarrowLayout(640)
      return () => h('div')
    },
  })
  mount(Probe)
  if (result === null) throw new Error('composable did not run')
  return result
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useNarrowLayout', () => {
  it('reports a narrow viewport from matchMedia', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    )

    expect(mountComposable().narrow.value).toBe(true)
  })

  it('stays false on wide viewports and when matchMedia is unavailable', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    )
    expect(mountComposable().narrow.value).toBe(false)

    vi.unstubAllGlobals()
    expect(mountComposable().narrow.value).toBe(false)
  })
})
