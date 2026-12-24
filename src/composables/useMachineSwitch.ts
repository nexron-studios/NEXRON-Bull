import { usePreferredReducedMotion } from '@vueuse/core'
import { toValue, type MaybeRefOrGetter } from 'vue'
import { cssDurationMsOf, type TabDirection } from '@/utils/motion'

/** Every part of the list carries it; a part with the same key in both lists is the same thing. */
const PART_ATTRIBUTE = 'data-switch-part'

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

interface Part {
  element: HTMLElement
  top: number
}

interface LeavingList {
  parts: Map<string, Part>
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
      const { top, bottom } = element.getBoundingClientRect()
      if (bottom <= area.top || top >= area.bottom) return []
      return [[element.getAttribute(PART_ATTRIBUTE) ?? '', { element, top }] as const]
    })
  )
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
    leaving = { parts: visiblePartsOf(element), done }
    Object.assign(element.style, { position: 'absolute', inset: '0', pointerEvents: 'none' })
  }

  const onEnter = (element: Element, done: () => void) => {
    const old = leaving
    leaving = null
    if (!(element instanceof HTMLElement) || !old) return done()
    const isReduced = motion.value === 'reduce'
    const shift = isReduced ? 0 : toValue(direction) === 'next' ? SHIFT_PX : -SHIFT_PX
    const style = getComputedStyle(element)
    const easing = style.getPropertyValue('--ease-out-soft').trim() || EASING_FALLBACK
    const fadeMs = cssDurationMsOf(style.getPropertyValue('--duration-fade')) ?? FADE_MS_FALLBACK
    const glide = {
      duration:
        cssDurationMsOf(style.getPropertyValue('--duration-spring-smooth')) ?? GLIDE_MS_FALLBACK,
      easing: style.getPropertyValue('--ease-spring-smooth').trim() || EASING_FALLBACK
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
    let index = 0
    for (const [key, part] of incoming) {
      const from = old.parts.get(key)
      if (!from) {
        entrances.push(
          part.element.animate(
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
      const distance = from.top - part.top
      if (distance && !isReduced)
        entrances.push(
          part.element.animate(
            [{ transform: `translateY(${distance}px)` }, { transform: 'none' }],
            glide
          )
        )
    }

    const exits = [...old.parts].flatMap(([key, { element: part }]) => {
      if (incoming.has(key)) {
        part.style.visibility = 'hidden'
        return []
      }
      // From wherever it is: it may still have been on its way in.
      return part.animate([{ opacity: 0, transform: `translateX(${-shift}px)` }], {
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
