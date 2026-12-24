import { usePreferredReducedMotion } from '@vueuse/core'
import { toValue, type MaybeRefOrGetter } from 'vue'
import { cssDurationMsOf, type TabDirection } from '@/utils/motion'

/** Every part of the list carries it; a part with the same key in both lists is the same thing. */
const PART_ATTRIBUTE = 'data-switch-part'
/** The scroll area the parts sit in; it clips whatever glides out of it. */
const SCROLLER_SELECTOR = '[data-switch-scroller]'

const SHIFT_PX = 8
const LEAVE_MS = 100
const STAGGER_MS = 30
const STAGGER_CAP = 4
/** Two lists with nothing in common: the new one waits until the old one has mostly faded. */
const FADE_THROUGH_MS = 80
/** Fallbacks only: the values live in tokens.css and motion.css. */
const FADE_MS_FALLBACK = 150
const GLIDE_MS_FALLBACK = 280
const EASING_FALLBACK = 'cubic-bezier(0.2, 0, 0, 1)'

/** A part and how it is drawn right now, also half-way through an earlier switch. */
interface Part {
  element: HTMLElement
  top: number
  left: number
  height: number
  opacity: number
}

interface LeavingList {
  parts: Map<string, Part>
  scrollerTop: number
  done: () => void
}

const partsIn = (list: HTMLElement) => [
  ...list.querySelectorAll<HTMLElement>(`[${PART_ATTRIBUTE}]`)
]

/** The parts of a list that are on screen, by key, with where they are drawn right now. */
const visiblePartsOf = (list: HTMLElement): Map<string, Part> => {
  const area = list.getBoundingClientRect()
  return new Map(
    partsIn(list).flatMap((element) => {
      const { top, bottom, left, height } = element.getBoundingClientRect()
      if (bottom <= area.top || top >= area.bottom) return []
      const opacity = Number(getComputedStyle(element).opacity)
      const part: Part = { element, top, left, height, opacity }
      return [[element.getAttribute(PART_ATTRIBUTE) ?? '', part] as const]
    })
  )
}

const scrollerRectOf = (list: HTMLElement) =>
  (list.querySelector(SCROLLER_SELECTOR) ?? list).getBoundingClientRect()

// `animate()` throws on a curve the engine cannot read (`linear()` before Safari 17.2), and the
// old list would then never be removed.
const easingOf = (style: CSSStyleDeclaration, token: string) => {
  const easing = style.getPropertyValue(token).trim()
  return CSS.supports('transition-timing-function', easing) ? easing : EASING_FALLBACK
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max))

// Runs from the next frame on. WebKit counts from the last one drawn, and opening the machine's chat
// in the same go can take longer than the whole fade: it would be over before it was ever seen.
const animateFromNextFrame = (
  element: Element,
  keyframes: Keyframe[],
  timing: KeyframeAnimationOptions
) => {
  const animation = element.animate(keyframes, timing)
  animation.pause()
  requestAnimationFrame(() => animation.play())
  return animation
}

const whenFinished = (animations: Animation[], then: () => void) =>
  void Promise.allSettled(animations.map((animation) => animation.finished)).then(then)

/**
 * The hooks of the `<Transition>` that swaps the sidebar's list for another machine's
 * (motion.md "Continuity"). What both lists show, the group headings and the same empty states,
 * stands still or glides to its new height; fading the whole list blinked them out and in again.
 * Only the rest moves: it leaves away from the picked tab, and comes in from its side one after
 * the other. Measured from where things are drawn, so a quick second tap retargets.
 */
export const useMachineSwitch = (direction: MaybeRefOrGetter<TabDirection>) => {
  const motion = usePreferredReducedMotion()
  let leaving: LeavingList | null = null

  // Vue removes the old list before it mounts the new one; both are animated in `onEnter`, once
  // it is known what they share. That is still before the next paint.
  const onLeave = (element: Element, done: () => void) => {
    if (!(element instanceof HTMLElement)) return done()
    leaving = {
      parts: visiblePartsOf(element),
      scrollerTop: scrollerRectOf(element).top,
      done
    }
    Object.assign(element.style, { position: 'absolute', inset: '0', pointerEvents: 'none' })
  }

  const onEnter = (element: Element, done: () => void) => {
    const old = leaving
    leaving = null
    if (!(element instanceof HTMLElement) || !old) return done()
    const isReduced = motion.value === 'reduce'
    const shift = isReduced ? 0 : toValue(direction) === 'next' ? SHIFT_PX : -SHIFT_PX
    const style = getComputedStyle(element)
    const easing = easingOf(style, '--ease-out-soft')
    const fadeMs = cssDurationMsOf(style.getPropertyValue('--duration-fade')) ?? FADE_MS_FALLBACK
    const glide = {
      duration:
        cssDurationMsOf(style.getPropertyValue('--duration-spring-smooth')) ?? GLIDE_MS_FALLBACK,
      easing: easingOf(style, '--ease-spring-smooth')
    }

    // The entrance a part plays on a first load would fade it a second time. For good: taken back
    // after the switch, it would only play then.
    for (const part of partsIn(element)) part.style.animation = 'none'
    const incoming = visiblePartsOf(element)
    const hasShared = [...incoming.keys()].some((key) => old.parts.has(key))
    const delayOf = (index: number) => {
      if (!hasShared) return FADE_THROUGH_MS
      return isReduced ? 0 : Math.min(index, STAGGER_CAP) * STAGGER_MS
    }
    const entrances: Animation[] = []
    // A notice above the list pushes the scroll area down. It glides there as a whole: headings
    // that start above it would be clipped away.
    const scroller = scrollerRectOf(element)
    const scrollerShift = isReduced ? 0 : Math.min(0, old.scrollerTop - scroller.top)
    const scrollArea = element.querySelector(SCROLLER_SELECTOR)
    if (scrollerShift && scrollArea)
      entrances.push(
        animateFromNextFrame(
          scrollArea,
          [{ transform: `translateY(${scrollerShift}px)` }, { transform: 'none' }],
          glide
        )
      )
    let index = 0
    for (const [key, part] of incoming) {
      const from = old.parts.get(key)
      if (!from) {
        entrances.push(
          animateFromNextFrame(
            part.element,
            [
              { opacity: 0, transform: `translateX(${shift}px)` },
              { opacity: 1, transform: 'none' }
            ],
            {
              duration: fadeMs,
              easing,
              delay: delayOf(index++),
              fill: 'backwards'
            }
          )
        )
        continue
      }
      // Inside the scroll area, or the glide itself would make it scroll and flash its bar. The
      // notice above it neither moves with it nor is clipped by it.
      const start = scrollArea?.contains(part.element)
        ? clamp(
            from.top - scrollerShift,
            Math.min(scroller.top, part.top),
            Math.max(scroller.bottom - part.height, part.top)
          )
        : from.top
      const x = isReduced ? 0 : from.left - part.left
      const y = isReduced ? 0 : start - part.top
      if (x || y)
        entrances.push(
          animateFromNextFrame(
            part.element,
            [{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }],
            glide
          )
        )
      if (from.opacity < 1)
        entrances.push(
          animateFromNextFrame(part.element, [{ opacity: from.opacity }, { opacity: 1 }], {
            duration: fadeMs,
            easing
          })
        )
    }

    const exits = [...old.parts].flatMap(([key, { element: part }]) => {
      if (incoming.has(key)) {
        part.style.visibility = 'hidden'
        return []
      }
      // From wherever it is: it may still have been on its way in.
      return animateFromNextFrame(part, [{ opacity: 0, transform: `translateX(${-shift}px)` }], {
        duration: LEAVE_MS,
        easing,
        fill: 'forwards'
      })
    })

    whenFinished(exits, old.done)
    whenFinished(entrances, done)
  }

  return { onEnter, onLeave }
}
