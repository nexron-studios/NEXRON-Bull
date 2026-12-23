import { computed, ref } from 'vue'
import { useEventListener, useTimeoutFn } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { useChatStore } from '@/stores/chat'

/** Long enough for the router to render the way back a system swipe already showed. */
const SYSTEM_SWIPE_MS = 300

/**
 * The phone's chat over its list: whether the list is covered, moves with the finger, or has to
 * change at once because a swipe already brought it there (transitions.css, "phone-push").
 */
export const usePhonePush = (isChatRoute: () => boolean) => {
  const { activeId, activeTab } = storeToRefs(useChatStore())
  const dragProgress = ref<number | null>(null)
  const isInstant = ref(false)

  const underClass = computed(() => ({
    'is-covered': !!activeTab.value && isChatRoute(),
    'is-dragged': dragProgress.value !== null,
    'is-instant': isInstant.value
  }))
  const underStyle = computed(() =>
    dragProgress.value === null ? undefined : { '--push-progress': dragProgress.value }
  )

  const settle = useTimeoutFn(
    () => {
      isInstant.value = false
      dragProgress.value = null
    },
    SYSTEM_SWIPE_MS,
    { immediate: false }
  )
  const skipMotion = () => {
    isInstant.value = true
    settle.start()
  }

  /** The finger pushed the chat all the way off: the list is on screen, only the state follows. */
  const leaveSwiped = () => {
    skipMotion()
    activeId.value = null
  }

  // The browser's own edge swipe (iOS, Android) slides a picture of the list in before the page
  // hears of it.
  useEventListener(window, 'popstate', (event: PopStateEvent) => {
    if (event.hasUAVisualTransition) skipMotion()
  })

  return { dragProgress, isInstant, underClass, underStyle, leaveSwiped }
}
