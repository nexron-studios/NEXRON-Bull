import { computed, onScopeDispose, ref, watch } from 'vue'

const openSheets = ref(0)

/** A phone sheet is open: the app steps back behind it (App.vue, `motion-depth`). */
export const isBehindSheet = computed(() => openSheets.value > 0)

/** Counts this sheet while it is open, so one sheet over another keeps the app back. */
export const useSheetDepth = (isOpen: () => boolean) => {
  let isCounted = false
  const count = (next: boolean) => {
    if (next === isCounted) return
    isCounted = next
    openSheets.value += next ? 1 : -1
  }
  watch(isOpen, count, { immediate: true })
  onScopeDispose(() => count(false))
}
