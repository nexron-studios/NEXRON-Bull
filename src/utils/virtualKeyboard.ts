export interface ViewportReading {
  /** visualViewport width and height, CSS px */
  width: number
  height: number
  /** How far iOS has panned the visual viewport down inside the layout viewport */
  offsetTop: number
  scale: number
  /** Layout viewport height (documentElement.clientHeight): what sticky and fixed anchor to */
  layoutHeight: number
}

export interface KeyboardState {
  /** Viewport size with no keyboard, for the current width (orientation) */
  restingWidth: number
  restingHeight: number
  isOpen: boolean
  /** How far bottom-anchored UI moves up to sit on the keyboard; 0 where the page resizes */
  offset: number
}

export const CLOSED_KEYBOARD: KeyboardState = {
  restingWidth: 0,
  restingHeight: 0,
  isOpen: false,
  offset: 0
}

// Phone keyboards take 250 px and more; the browser toolbars that come and go take less than this
const KEYBOARD_MIN_HEIGHT_PX = 150
const SCALE_TOLERANCE = 0.01

// Inputs that open a picker or nothing at all instead of the on-screen keyboard
const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'date',
  'datetime-local',
  'file',
  'hidden',
  'image',
  'month',
  'radio',
  'range',
  'reset',
  'submit',
  'time',
  'week'
])

export const isTextEntry = (element: Element | null | undefined): boolean => {
  if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) return false
  if (element.readOnly || element.getAttribute('inputmode') === 'none') return false
  return element instanceof HTMLTextAreaElement || !NON_TEXT_INPUT_TYPES.has(element.type)
}

/**
 * No browser reports the keyboard directly. It counts as open once the viewport is clearly
 * shorter than at rest while a text field has focus, and as closed only once the viewport is back:
 * a blur alone (tapping send, Android's back key keeps focus, a hardware keyboard never shrinks
 * anything) says nothing. iOS keeps the layout viewport and only shrinks and pans the visual one,
 * so bottom-anchored UI is lifted by what the layout viewport has below the visible part. Chrome
 * with `interactive-widget=resizes-content` shrinks both, so the offset is 0 there.
 */
export const nextKeyboardState = (
  state: KeyboardState,
  reading: ViewportReading,
  isEditing: boolean
): KeyboardState => {
  // Pinch zoom shrinks the visual viewport too and is no keyboard
  if (Math.abs(reading.scale - 1) > SCALE_TOLERANCE) return state

  const isNewWidth = reading.width !== state.restingWidth
  const restingHeight = isNewWidth ? reading.height : Math.max(state.restingHeight, reading.height)
  const isShrunk = restingHeight - reading.height > KEYBOARD_MIN_HEIGHT_PX
  const isOpen = isShrunk && (isEditing || state.isOpen)
  const offset = isOpen
    ? Math.max(0, Math.round(reading.layoutHeight - reading.height - reading.offsetTop))
    : 0
  return { restingWidth: reading.width, restingHeight, isOpen, offset }
}
