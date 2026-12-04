import { nearestScrollOf } from '@/utils/nearestScroll'

// What decides where a textarea breaks its lines; a copy with these wraps the text the same.
const WRAP_PROPERTY_LIST = [
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontWeight',
  'fontStretch',
  'fontFeatureSettings',
  'fontVariationSettings',
  'fontKerning',
  'fontVariant',
  'textRendering',
  'direction',
  'hyphens',
  'letterSpacing',
  'wordSpacing',
  'lineHeight',
  'textTransform',
  'textIndent',
  'tabSize',
  'whiteSpace',
  'overflowWrap',
  'wordBreak',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft'
] as const
// Zero width, so the marker stands where the caret blinks without pushing anything to a new line.
const CARET_MARKER = '​'

interface CaretLine {
  top: number
  bottom: number
}

/** The line `at` sits on, in the textarea's scroll coordinates: its padding starts at 0. */
const caretLineOf = (textarea: HTMLTextAreaElement, style: CSSStyleDeclaration, at: number) => {
  const copy = document.createElement('div')
  for (const property of WRAP_PROPERTY_LIST) copy.style[property] = style[property]
  // `clientWidth` leaves out the scrollbar the textarea always keeps room for.
  Object.assign(copy.style, {
    position: 'absolute',
    top: '0',
    left: '0',
    visibility: 'hidden',
    boxSizing: 'border-box',
    width: `${textarea.clientWidth}px`
  })
  const marker = document.createElement('span')
  marker.textContent = CARET_MARKER
  // A block of its own line height, so the marker spans the whole line and not just its glyphs.
  marker.style.display = 'inline-block'
  // The rest of the text too: a word the caret sits in wraps as a whole, and the caret with it.
  copy.append(textarea.value.slice(0, at), marker, textarea.value.slice(at))
  document.body.append(copy)
  const line: CaretLine = { top: marker.offsetTop, bottom: marker.offsetTop + marker.offsetHeight }
  copy.remove()
  return line
}

/**
 * Scrolls the textarea, and nothing around it, the least that shows the line `at` sits on, with
 * the field's padding around it. Chromium (WebView2) moves the caret of a focused textarea
 * without scrolling to it, so text written in by code grew out of sight below a full field.
 */
export const revealCaret = (textarea: HTMLTextAreaElement, at: number) => {
  // A hidden field has no width to wrap in; it keeps its scroll until it shows again.
  if (textarea.clientWidth === 0) return
  const style = getComputedStyle(textarea)
  const { top, bottom } = caretLineOf(textarea, style, at)
  const { scrollTop, clientHeight } = textarea
  textarea.scrollTop = nearestScrollOf(
    {
      itemStart: top - parseFloat(style.paddingTop),
      itemEnd: bottom + parseFloat(style.paddingBottom),
      viewStart: scrollTop,
      viewEnd: scrollTop + clientHeight
    },
    scrollTop
  )
}
