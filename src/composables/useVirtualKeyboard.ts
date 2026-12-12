import { computed, ref, watch } from 'vue'
import {
  createSharedComposable,
  useActiveElement,
  useEventListener,
  useMediaQuery
} from '@vueuse/core'
import {
  CLOSED_KEYBOARD,
  isTextEntry,
  nextKeyboardState,
  type KeyboardState
} from '@/utils/virtualKeyboard'

const TOUCH_MEDIA_QUERY = '(pointer: coarse)'
// Sheets and dialogs (reka-ui sets the role) bring their own layout, the page stays as it is
const DIALOG_SELECTOR = '[role="dialog"]'

/**
 * On-screen keyboard state for bottom-anchored UI. `useWindowSize` cannot see it: on iOS the
 * window keeps its height and only `visualViewport` shrinks. `navigator.virtualKeyboard` only
 * reports a geometry with `overlaysContent`, which would undo `resizes-content` in Chrome, so the
 * viewport size is the signal everywhere. Shared, so shell, view and sheet read one set of
 * listeners.
 */
export const useVirtualKeyboard = createSharedComposable(() => {
  const activeElement = useActiveElement()
  const isTouch = useMediaQuery(TOUCH_MEDIA_QUERY)
  const state = ref<KeyboardState>(CLOSED_KEYBOARD)

  const isEditing = computed(() => isTextEntry(activeElement.value))
  const isInDialog = computed(() => Boolean(activeElement.value?.closest(DIALOG_SELECTOR)))
  const isKeyboardOpen = computed(() => state.value.isOpen)
  const isPageKeyboardOpen = computed(() => isKeyboardOpen.value && !isInDialog.value)
  const keyboardOffset = computed(() => state.value.offset)

  const measure = (): void => {
    const viewport = window.visualViewport
    if (!viewport || !isTouch.value) {
      state.value = CLOSED_KEYBOARD
      return
    }
    const { width, height, offsetTop, scale } = viewport
    const layoutHeight = document.documentElement.clientHeight
    state.value = nextKeyboardState(
      state.value,
      { width, height, offsetTop, scale, layoutHeight },
      isEditing.value
    )
  }

  useEventListener(window.visualViewport, ['resize', 'scroll'], measure, { passive: true })
  watch([isEditing, isTouch], measure, { immediate: true })

  return { isKeyboardOpen, isPageKeyboardOpen, keyboardOffset }
})
