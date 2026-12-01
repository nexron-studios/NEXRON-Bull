import { nextTick, ref, watch, type Ref } from 'vue'
import { usePreferredReducedMotion } from '@vueuse/core'
import { cssDurationMsOf } from '@/utils/motion'

/** A row on its way out (`row-grow`) */
const LEAVING_ROW = '.row-grow-leave-active'
/** Fallbacks only: the spring lives in motion.css as `--ease-spring-smooth`. */
const SHRINK_MS_FALLBACK = 410
const SHRINK_EASING_FALLBACK = 'cubic-bezier(0.2, 0, 0, 1)'

/** The rows leaving `list`, without those inside another leaving row. */
const leavingRowsOf = (list: HTMLElement) =>
  [...list.querySelectorAll<HTMLElement>(LEAVING_ROW)].filter(
    (row) => !row.parentElement?.closest(LEAVING_ROW)
  )

/**
 * A capped folded list (`PanelFoldedList`) shutting: the rows past the fold shrink away for a
 * moment. Until the last one is gone the list keeps its cap (`isShutting`): without it, every
 * leaving row stood at full height at once, so a list of 120 shot far down the panel before it
 * shrank. Meanwhile the box itself shrinks from its height to the rows that stay on the smooth
 * spring, instead of holding its height and snapping at the end (Jonas, 01.12.2026). The Web
 * Animations API is not reached by the reduced-motion CSS block, hence the explicit check.
 */
export const useFoldedListShrink = (
  list: Readonly<Ref<HTMLElement | null>>,
  isExpanded: () => boolean,
  isCapped: () => boolean
) => {
  const motion = usePreferredReducedMotion()
  const isShutting = ref(false)

  const updateShutting = () => {
    isShutting.value = !!list.value && leavingRowsOf(list.value).length > 0
  }

  const shrink = (el: HTMLElement, from: number) => {
    const leaving = leavingRowsOf(el).reduce((sum, row) => sum + row.offsetHeight, 0)
    const to = el.scrollHeight - leaving
    if (to >= from || motion.value === 'reduce') return
    const style = getComputedStyle(el)
    const animation = el.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration:
        cssDurationMsOf(style.getPropertyValue('--duration-spring-smooth')) ?? SHRINK_MS_FALLBACK,
      easing: style.getPropertyValue('--ease-spring-smooth').trim() || SHRINK_EASING_FALLBACK
    })
    // The rows shrink on the same spring, so they are gone with it. Ending here, not only on their
    // `transitionend`, keeps a panel hidden mid-way from staying clipped (no event fires there).
    animation.onfinish = () => {
      isShutting.value = false
    }
  }

  watch(isExpanded, async (expanded, wasExpanded) => {
    const el = list.value
    if (!el || !isCapped()) return
    // Opened again mid-way: the cap of the open list takes over from where it is.
    el.getAnimations().forEach((running) => running.cancel())
    if (expanded) isShutting.value = false
    if (expanded || !wasExpanded) return
    const from = el.offsetHeight
    isShutting.value = true
    el.scrollTop = 0
    await nextTick()
    shrink(el, from)
    // Rows without a leave transition go at once: nothing to wait for.
    updateShutting()
  })

  const handleTransitionEnd = () => {
    if (isShutting.value) updateShutting()
  }

  return { isShutting, handleTransitionEnd }
}
