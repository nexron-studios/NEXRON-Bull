import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { revealCaret } from '../textareaCaret'

// jsdom lays nothing out, so this stands in for the browser: every line is 20 px high, a line
// break in the text in front of the caret marker starts the next one, the padding is on top.
const LINE_PX = 20
const PADDING_TOP_PX = 12
const FIELD_HEIGHT_PX = 240
const FIELD_WIDTH_PX = 600

const textareaOf = (text: string, scrollTop: number) => {
  const textarea = document.createElement('textarea')
  textarea.style.padding = `${PADDING_TOP_PX}px 16px 4px`
  textarea.value = text
  textarea.scrollTop = scrollTop
  vi.spyOn(textarea, 'clientHeight', 'get').mockReturnValue(FIELD_HEIGHT_PX)
  vi.spyOn(textarea, 'clientWidth', 'get').mockReturnValue(FIELD_WIDTH_PX)
  document.body.append(textarea)
  return textarea
}

const linesOf = (count: number) => Array.from({ length: count }, (_, i) => `line ${i}`).join('\n')

describe('revealCaret', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      const before = this.parentElement?.firstChild?.textContent ?? ''
      return PADDING_TOP_PX + before.split('\n').length * LINE_PX - LINE_PX
    })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(LINE_PX)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    document.body.replaceChildren()
  })

  it('should scroll down until the line with the caret ends above the bottom padding', () => {
    const text = linesOf(30)
    const textarea = textareaOf(text, 0)

    revealCaret(textarea, text.length)

    // The 30th line spans 592 to 612 px; with 4 px padding below, a 240 px field shows it at 376.
    expect(textarea.scrollTop).toBe(376)
  })

  it('should keep the scroll position while the caret line is already in view', () => {
    const text = linesOf(30)
    const textarea = textareaOf(text, 100)

    revealCaret(textarea, text.indexOf('line 8'))

    expect(textarea.scrollTop).toBe(100)
  })

  it('should scroll up to a caret in the middle of the draft above the view', () => {
    const text = linesOf(30)
    const textarea = textareaOf(text, 376)

    revealCaret(textarea, text.indexOf('line 5'))

    // The 6th line starts at 112 px; the top padding of 12 px stays above it.
    expect(textarea.scrollTop).toBe(100)
  })

  it('should keep the scroll position of a hidden field', () => {
    const text = linesOf(30)
    const textarea = textareaOf(text, 100)
    vi.spyOn(textarea, 'clientWidth', 'get').mockReturnValue(0)

    revealCaret(textarea, text.length)

    expect(textarea.scrollTop).toBe(100)
  })

  it('should leave no copy of the text behind', () => {
    const textarea = textareaOf(linesOf(30), 0)

    revealCaret(textarea, 10)

    expect(document.body.children).toHaveLength(1)
  })
})
