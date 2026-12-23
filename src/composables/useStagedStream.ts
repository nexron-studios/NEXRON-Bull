import { computed, nextTick, onMounted, onScopeDispose, ref, type Ref } from 'vue'

/** Fills a phone screen; the rest is above it. */
const FIRST_ITEMS = 4
const NEXT_ITEMS = 5

/**
 * Renders the end of a long chat first and the rest above it in small steps, one per frame.
 * Rendering all of it at once held the tap on a chat for a quarter of a second before anything
 * moved. What the reader looks at stays in place: the distance to the end is kept, by hand, since
 * the scroller has no scroll anchoring.
 */
export const useStagedStream = <T>(
  stream: Ref<T[]>,
  scroller: Ref<HTMLElement | null>,
  isStaged: boolean
) => {
  const held = ref(isStaged ? Math.max(0, stream.value.length - FIRST_ITEMS) : 0)
  let frame = 0

  const shown = computed(() => (held.value ? stream.value.slice(held.value) : stream.value))
  /** How many items at the start are not rendered yet */
  const isComplete = computed(() => held.value === 0)

  const step = async () => {
    const el = scroller.value
    const fromEnd = el ? el.scrollHeight - el.scrollTop : 0
    held.value = Math.max(0, held.value - NEXT_ITEMS)
    await nextTick()
    if (el) el.scrollTop = el.scrollHeight - fromEnd
    if (held.value) frame = requestAnimationFrame(() => void step())
  }

  onMounted(() => {
    if (!held.value) return
    // Two frames: the first paints the screen and starts its slide, which then runs on its own.
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => void step())
    })
  })
  onScopeDispose(() => {
    cancelAnimationFrame(frame)
    held.value = 0
  })

  return { shown, isComplete, held }
}
