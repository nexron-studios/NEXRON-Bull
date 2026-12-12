import { describe, expect, it } from 'vitest'
import {
  CLOSED_KEYBOARD,
  isTextEntry,
  nextKeyboardState,
  type KeyboardState,
  type ViewportReading
} from '../virtualKeyboard'

const inputOfType = (type: string): HTMLInputElement => {
  const input = document.createElement('input')
  input.type = type
  return input
}

// iPhone-like portrait viewport with no keyboard
const RESTING: ViewportReading = {
  width: 390,
  height: 800,
  offsetTop: 0,
  scale: 1,
  layoutHeight: 800
}
const AT_REST: KeyboardState = {
  restingWidth: 390,
  restingHeight: 800,
  isOpen: false,
  offset: 0
}
const IOS_KEYBOARD: ViewportReading = { ...RESTING, height: 464 }
const ANDROID_KEYBOARD: ViewportReading = { ...RESTING, height: 464, layoutHeight: 464 }

describe('isTextEntry', () => {
  it('should count a textarea', () => {
    expect(isTextEntry(document.createElement('textarea'))).toBe(true)
  })

  it('should count text-like inputs', () => {
    expect(isTextEntry(inputOfType('text'))).toBe(true)
    expect(isTextEntry(inputOfType('search'))).toBe(true)
    expect(isTextEntry(inputOfType('email'))).toBe(true)
  })

  it('should not count inputs that open a picker instead of the keyboard', () => {
    expect(isTextEntry(inputOfType('date'))).toBe(false)
    expect(isTextEntry(inputOfType('time'))).toBe(false)
    expect(isTextEntry(inputOfType('datetime-local'))).toBe(false)
    expect(isTextEntry(inputOfType('checkbox'))).toBe(false)
    expect(isTextEntry(inputOfType('file'))).toBe(false)
  })

  it('should not count a field that asks for no keyboard', () => {
    const input = inputOfType('text')
    input.setAttribute('inputmode', 'none')

    expect(isTextEntry(input)).toBe(false)
  })

  it('should not count a read-only field', () => {
    const textarea = document.createElement('textarea')
    textarea.readOnly = true

    expect(isTextEntry(textarea)).toBe(false)
  })

  it('should not count a button or nothing focused', () => {
    expect(isTextEntry(document.createElement('button'))).toBe(false)
    expect(isTextEntry(null)).toBe(false)
  })
})

describe('nextKeyboardState', () => {
  it('should remember the first reading as the resting size', () => {
    expect(nextKeyboardState(CLOSED_KEYBOARD, RESTING, false)).toEqual(AT_REST)
  })

  it('should open and lift by the covered height when iOS shrinks the visual viewport', () => {
    expect(nextKeyboardState(AT_REST, IOS_KEYBOARD, true)).toEqual({
      ...AT_REST,
      isOpen: true,
      offset: 336
    })
  })

  it('should lift only to the visible bottom when iOS pans the visual viewport down', () => {
    const panned = { ...IOS_KEYBOARD, offsetTop: 120 }

    expect(nextKeyboardState(AT_REST, panned, true).offset).toBe(216)
  })

  it('should open without a lift when Chrome resizes the page itself', () => {
    expect(nextKeyboardState(AT_REST, ANDROID_KEYBOARD, true)).toEqual({
      ...AT_REST,
      isOpen: true,
      offset: 0
    })
  })

  it('should stay closed with a focused field when nothing shrinks (hardware keyboard)', () => {
    expect(nextKeyboardState(AT_REST, RESTING, true).isOpen).toBe(false)
  })

  it('should stay closed when browser toolbars take a little height', () => {
    expect(nextKeyboardState(AT_REST, { ...RESTING, height: 720 }, true).isOpen).toBe(false)
  })

  it('should stay open after the field loses focus until the viewport is back', () => {
    const open = nextKeyboardState(AT_REST, IOS_KEYBOARD, true)

    expect(nextKeyboardState(open, IOS_KEYBOARD, false).isOpen).toBe(true)
    expect(nextKeyboardState(open, RESTING, false)).toEqual(AT_REST)
  })

  it('should close when the viewport is back although the field keeps focus', () => {
    const open = nextKeyboardState(AT_REST, ANDROID_KEYBOARD, true)

    expect(nextKeyboardState(open, RESTING, true).isOpen).toBe(false)
  })

  it('should not open when the viewport shrinks without a focused field', () => {
    expect(nextKeyboardState(AT_REST, IOS_KEYBOARD, false).isOpen).toBe(false)
  })

  it('should ignore readings while pinch-zoomed', () => {
    const zoomed = { ...RESTING, height: 400, width: 195, scale: 2 }

    expect(nextKeyboardState(AT_REST, zoomed, true)).toBe(AT_REST)
  })

  it('should take a new resting size when the width changes (rotation)', () => {
    const landscape = { ...RESTING, width: 800, height: 390, layoutHeight: 390 }

    expect(nextKeyboardState(AT_REST, landscape, false)).toEqual({
      restingWidth: 800,
      restingHeight: 390,
      isOpen: false,
      offset: 0
    })
  })
})
