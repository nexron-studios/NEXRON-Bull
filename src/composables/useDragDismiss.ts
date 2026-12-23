import { onScopeDispose, type Ref } from 'vue'
import { useEventListener, usePreferredReducedMotion } from '@vueuse/core'
import {
  dragVelocityOf,
  isDismissedBy,
  springStepOf,
  type DragSample,
  type SpringState
} from '@/utils/motion'

/** Below this the finger has not chosen a direction yet. */
const AXIS_SLOP_PX = 4
/** The drag's axis has to lead clearly, or a slightly slanted scroll would grab the screen. */
const AXIS_LEAD = 1.2
const ARRIVAL_PX = 1
const FIELD_SELECTOR = 'input, textarea, select, [contenteditable="true"], [data-no-swipe]'

export interface DragDismissOptions {
  /** `x`: to the right, back one screen. `y`: down, close the sheet. */
  axis: 'x' | 'y'
  /** The element left the screen; it is drawn there until `release` or until it unmounts. */
  onDismiss: () => void
  /** Each drawn step, `progress` from 0 (at rest) to 1 (gone); `null` once it rests again */
  onProgress?: (progress: number | null) => void
}

/** Something under the finger that scrolls along the drag itself: a wide code block, a long sheet. */
const isScrollerInWay = (from: Element, root: HTMLElement, axis: 'x' | 'y'): boolean => {
  for (let el: Element | null = from; el && el !== root; el = el.parentElement) {
    if (axis === 'y') {
      if (el.scrollTop > 0) return true
      continue
    }
    if (el.scrollWidth <= el.clientWidth + 1) continue
    if (/auto|scroll/.test(getComputedStyle(el).overflowX)) return true
  }
  return false
}

/**
 * Pushes an element off the screen with the finger (motion.md, "Gestures"): it follows from the
 * first pixel, and only letting go decides, by distance or speed. The release carries on at the
 * finger's speed on the smooth spring, and a new touch catches it mid-way.
 * Touch events, not pointer events: once the browser takes a pan for scrolling it cancels the
 * pointer, and only `preventDefault` on the first `touchmove` keeps it from doing so on iOS.
 */
export const useDragDismiss = (
  target: Readonly<Ref<HTMLElement | null>>,
  { axis, onDismiss, onProgress }: DragDismissOptions
) => {
  const reducedMotion = usePreferredReducedMotion()
  let start: { x: number; y: number; offset: number } | null = null
  let isDragging = false
  let samples: DragSample[] = []
  let offset = 0
  let frame = 0

  const sizeOf = (el: HTMLElement) => (axis === 'x' ? el.offsetWidth : el.offsetHeight) || 1

  const draw = (el: HTMLElement, next: number) => {
    offset = next
    el.style.transition = 'none'
    el.style.transform = axis === 'x' ? `translateX(${next}px)` : `translateY(${next}px)`
    onProgress?.(Math.min(next / sizeOf(el), 1))
  }
  const release = () => {
    cancelAnimationFrame(frame)
    frame = 0
    offset = 0
    target.value?.style.removeProperty('transform')
    target.value?.style.removeProperty('transition')
    onProgress?.(null)
  }

  const settle = (el: HTMLElement, velocity: number, isDismissed: boolean) => {
    const goal = isDismissed ? sizeOf(el) : 0
    const arrive = () => {
      if (!isDismissed) return release()
      // The element stays drawn off screen; the next one this target holds starts at rest.
      offset = 0
      onDismiss()
    }
    if (reducedMotion.value === 'reduce') return arrive()
    let spring: SpringState = { offset: offset - goal, velocity }
    let last = performance.now()
    const step = (now: number) => {
      spring = springStepOf(spring, now - last)
      last = now
      const hasArrived = isDismissed
        ? spring.offset > -ARRIVAL_PX
        : Math.abs(spring.offset) < ARRIVAL_PX
      draw(el, hasArrived ? goal : Math.max(0, goal + spring.offset))
      if (hasArrived) {
        frame = 0
        return arrive()
      }
      frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
  }

  const end = (canDismiss: boolean) => {
    const el = target.value
    const hadStart = start !== null
    start = null
    if (!el || !hadStart) return
    // A touch that only caught a running release lets it go on to where it rests.
    if (!isDragging && offset === 0) return
    isDragging = false
    const velocity = dragVelocityOf(samples, performance.now())
    settle(el, velocity * 1000, canDismiss && isDismissedBy(offset, sizeOf(el), velocity))
  }

  useEventListener(
    target,
    'touchstart',
    (event: TouchEvent) => {
      const el = target.value
      // A second finger never starts a second drag; it ends the first.
      if (event.touches.length > 1) return end(false)
      if (!el || !(event.target instanceof Element)) return
      if (event.target.closest(FIELD_SELECTOR) || isScrollerInWay(event.target, el, axis)) return
      cancelAnimationFrame(frame)
      frame = 0
      const [touch] = event.touches
      start = { x: touch.clientX, y: touch.clientY, offset }
      isDragging = false
      samples = []
    },
    { passive: true }
  )
  useEventListener(
    target,
    'touchmove',
    (event: TouchEvent) => {
      const el = target.value
      if (!el || !start) return
      const [touch] = event.touches
      const dx = touch.clientX - start.x
      const dy = touch.clientY - start.y
      const [along, across] = axis === 'x' ? [dx, dy] : [dy, dx]
      if (!isDragging) {
        if (Math.max(Math.abs(along), Math.abs(across)) < AXIS_SLOP_PX) return
        const isOurs = along > Math.abs(across) * AXIS_LEAD || start.offset > 0
        // The browser already scrolls, or text is being selected: the touch is theirs.
        if (!isOurs || !event.cancelable || !getSelection()?.isCollapsed) return end(false)
        isDragging = true
      }
      event.preventDefault()
      const next = Math.max(0, start.offset + along)
      samples = [...samples.slice(-9), { at: performance.now(), offset: next }]
      draw(el, next)
    },
    { passive: false }
  )
  useEventListener(target, 'touchend', () => end(true), { passive: true })
  useEventListener(target, 'touchcancel', () => end(false), { passive: true })
  useEventListener(window, 'blur', () => end(false))
  onScopeDispose(() => {
    const wasMoving = isDragging || frame !== 0
    cancelAnimationFrame(frame)
    // Closed mid-way by something else: whatever follows the drag would keep its last step.
    if (wasMoving) onProgress?.(null)
  })

  return { release }
}
