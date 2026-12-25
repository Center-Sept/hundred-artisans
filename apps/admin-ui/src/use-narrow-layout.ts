import { onBeforeUnmount, ref, type Ref } from 'vue'

/**
 * True while the viewport is at most `maxWidth` CSS pixels wide.
 *
 * Tables use this to drop `fixed="right"` action columns on phones: a fixed
 * 300px column covers almost the whole row once the viewport is ~390px, so
 * letting the table scroll horizontally is more usable than pinning it.
 * `matchMedia` is optional so unit tests (jsdom) simply get `false`.
 */
export function useNarrowLayout(maxWidth = 640): { narrow: Ref<boolean> } {
  const query =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(`(max-width: ${maxWidth}px)`)
      : null
  const narrow = ref(query?.matches ?? false)
  if (query !== null) {
    const update = (): void => {
      narrow.value = query.matches
    }
    query.addEventListener('change', update)
    onBeforeUnmount(() => query.removeEventListener('change', update))
  }
  return { narrow }
}
