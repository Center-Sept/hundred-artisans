// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyText } from '../src/clipboard'

/** jsdom has neither API, so each test stubs just the path it exercises. */
function stubClipboard(value: unknown): void {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value })
}

function stubExecCommand(value: unknown): void {
  Object.defineProperty(document, 'execCommand', { configurable: true, value })
}

function textareaValue(): string {
  const area = document.querySelector('textarea[readonly]') as HTMLTextAreaElement | null
  return area?.value ?? ''
}

let clipboardDescriptor: PropertyDescriptor | undefined
let execDescriptor: PropertyDescriptor | undefined

beforeEach(() => {
  clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  execDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand')
})

afterEach(() => {
  if (clipboardDescriptor === undefined) {
    delete (navigator as { clipboard?: unknown }).clipboard
  } else {
    Object.defineProperty(navigator, 'clipboard', clipboardDescriptor)
  }
  if (execDescriptor === undefined) {
    delete (document as { execCommand?: unknown }).execCommand
  } else {
    Object.defineProperty(document, 'execCommand', execDescriptor)
  }
})

describe('copyText', () => {
  it('returns false for an empty value without touching the clipboard', async () => {
    const writeText = vi.fn()
    stubClipboard({ writeText })

    expect(await copyText('')).toBe(false)
    expect(writeText).not.toHaveBeenCalled()
  })

  it('writes through the async Clipboard API when it is available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    stubClipboard({ writeText })

    expect(await copyText('secret')).toBe(true)
    expect(writeText).toHaveBeenCalledWith('secret')
  })

  it('falls back to a hidden textarea when the Clipboard API rejects', async () => {
    // Permission denied or a non-secure context rejects writeText.
    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    stubClipboard({ writeText })
    const execCommand = vi.fn(() => {
      // Capture the value while the textarea is still in the document.
      return textareaValue() === 'secret'
    })
    stubExecCommand(execCommand)

    expect(await copyText('secret')).toBe(true)
    expect(writeText).toHaveBeenCalledWith('secret')
    expect(execCommand).toHaveBeenCalledWith('copy')
    // The helper cleans up after itself even on the fallback path.
    expect(document.querySelector('textarea[readonly]')).toBeNull()
  })

  it('falls back to a textarea when navigator.clipboard is absent', async () => {
    // Plain-http deployments expose no clipboard API at all.
    stubClipboard(undefined)
    const execCommand = vi.fn(() => true)
    stubExecCommand(execCommand)

    expect(await copyText('secret')).toBe(true)
    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(document.querySelector('textarea[readonly]')).toBeNull()
  })

  it('reports failure when execCommand rejects the copy', async () => {
    stubClipboard(undefined)
    stubExecCommand(vi.fn(() => false))

    expect(await copyText('secret')).toBe(false)
    expect(document.querySelector('textarea[readonly]')).toBeNull()
  })

  it('cleans up the textarea when execCommand throws', async () => {
    stubClipboard(undefined)
    stubExecCommand(
      vi.fn(() => {
        throw new Error('execCommand unavailable')
      }),
    )

    expect(await copyText('secret')).toBe(false)
    expect(document.querySelector('textarea[readonly]')).toBeNull()
  })

  it('reports failure when no copy path is available at all', async () => {
    stubClipboard(undefined)
    stubExecCommand(undefined)

    expect(await copyText('secret')).toBe(false)
  })
})
