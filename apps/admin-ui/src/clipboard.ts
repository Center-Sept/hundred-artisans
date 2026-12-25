/**
 * Shared clipboard helper. The async Clipboard API is only available on secure
 * origins (https or localhost); the dev console is served over plain http, so
 * a hidden textarea + execCommand stays as the fallback. Callers get a boolean
 * instead of an exception so each page can word its own message.
 */
export async function copyText(value: string): Promise<boolean> {
  if (value === '') return false
  try {
    if (navigator.clipboard?.writeText !== undefined) {
      try {
        await navigator.clipboard.writeText(value)
        return true
      } catch {
        // Permission denied or a non-secure context: try the legacy path.
      }
    }
    copyViaTextarea(value)
    return true
  } catch {
    return false
  }
}

/** Legacy fallback: a readonly, invisible textarea and `document.execCommand`. */
function copyViaTextarea(value: string): void {
  const area = document.createElement('textarea')
  area.value = value
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  try {
    area.select()
    if (!document.execCommand('copy')) throw new Error('copy rejected')
  } finally {
    // Never leave the secret in a stray DOM node, even if the copy throws.
    area.value = ''
    area.remove()
  }
}
