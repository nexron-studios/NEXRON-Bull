import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { useStagedStream } from '../useStagedStream'

const ITEMS = Array.from({ length: 12 }, (_, index) => index)

describe('useStagedStream', () => {
  let frames: FrameRequestCallback[]

  const nextFrame = async () => {
    frames.splice(0).forEach((frame) => frame(0))
    await nextTick()
    await nextTick()
  }
  const setup = (isStaged: boolean) => {
    let staged!: ReturnType<typeof useStagedStream<number>>
    mount({
      setup: () => {
        staged = useStagedStream(ref(ITEMS), ref(null), isStaged)
        return () => null
      }
    })
    return staged
  }

  beforeEach(() => {
    frames = []
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('should start with the end of the chat and add the rest above it', async () => {
    const { shown, isComplete } = setup(true)
    expect(shown.value).toEqual([8, 9, 10, 11])

    await nextFrame()
    await nextFrame()
    expect(shown.value).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(isComplete.value).toBe(false)

    await nextFrame()
    expect(shown.value).toEqual(ITEMS)
    expect(isComplete.value).toBe(true)
  })

  it('should render everything at once where nothing is staged', () => {
    expect(setup(false).shown.value).toEqual(ITEMS)
  })
})
