import { defineComponent, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { flattenImage } from '@/lib/imageExport'
import type { LightboxImage } from '@/utils/attachments'
import type { MarkupHandoff, MarkupResult } from '../useMarkupTarget'
import { useLightboxActions } from '../useLightboxActions'
import { useProvideMarkup } from '../useMarkup'

vi.mock('vue-sonner', () => ({ toast: { warning: vi.fn(), error: vi.fn(), success: vi.fn() } }))
vi.mock('@/lib/imageExport', () => ({
  ImageTooLargeError: class extends Error {},
  copyImage: vi.fn(),
  downloadImage: vi.fn(),
  flattenImage: vi.fn()
}))

const SRC = 'data:image/png;base64,QUJD'
const attached: LightboxImage = { id: 'a', src: SRC, name: 'shot.png', bytes: 3 }
const fromHistory: LightboxImage = { src: SRC, name: 'Bild 1', bytes: 3 }

const setup = (image: LightboxImage) => {
  const target = vi.fn((_result: MarkupResult, _handoff: MarkupHandoff) => true)
  const onApplied = vi.fn()
  let api:
    | {
        markup: ReturnType<typeof useProvideMarkup>
        actions: ReturnType<typeof useLightboxActions>
      }
    | undefined
  mount(
    defineComponent({
      setup: () => {
        const markup = useProvideMarkup()
        const actions = useLightboxActions({ current: ref(image), target, markup, onApplied })
        api = { markup, actions }
        return () => null
      }
    }),
    { global: { plugins: [i18n] } }
  )
  if (!api) throw new Error('composable did not run')
  return { ...api, target, onApplied }
}

describe('useLightboxActions', () => {
  beforeEach(() => {
    vi.mocked(flattenImage).mockClear()
  })

  it('should hand a comment alone on an attachment over without touching the image', async () => {
    const { markup, actions, target, onApplied } = setup(attached)
    markup.comment.value = '  make the button blue '
    await actions.apply()
    expect(target).toHaveBeenCalledWith(
      { sourceId: 'a', images: [], comment: 'make the button blue', notes: [] },
      'compose'
    )
    expect(flattenImage).not.toHaveBeenCalled()
    expect(onApplied).toHaveBeenCalledOnce()
  })

  it('should send an attachment along with a comment alone when sent right away', async () => {
    const { markup, actions, target, onApplied } = setup(attached)
    markup.comment.value = 'make the button blue'
    await actions.apply('send')
    expect(target).toHaveBeenCalledWith(
      {
        sourceId: 'a',
        images: [
          {
            id: 'a',
            name: 'shot.png',
            src: SRC,
            bytes: 3,
            isMarked: undefined,
            mediaType: 'image/png',
            data: 'QUJD'
          }
        ],
        comment: 'make the button blue',
        notes: []
      },
      'send'
    )
    expect(onApplied).toHaveBeenCalledOnce()
  })

  it('should bring a history image along as it is when only a comment was written', async () => {
    const { markup, actions, target } = setup(fromHistory)
    markup.comment.value = 'what is this?'
    await actions.apply()
    expect(target.mock.calls[0]?.[0].images).toMatchObject([
      { name: 'Bild 1', mediaType: 'image/png', data: 'QUJD' }
    ])
    expect(flattenImage).not.toHaveBeenCalled()
  })

  it('should hand over the earlier notes as changed in the preview', async () => {
    const noted = {
      ...attached,
      notes: [
        { number: 1, text: 'bigger' },
        { number: 2, text: 'bluer' }
      ]
    }
    const { markup, actions, target } = setup(noted)
    markup.load(noted)

    markup.setEarlierNote(2, 'much bluer')
    markup.removeEarlierNote(1)
    await actions.apply()

    expect(target).toHaveBeenCalledWith(
      { sourceId: 'a', images: [], comment: '', notes: [{ number: 2, text: 'much bluer' }] },
      'compose'
    )
  })

  it('should not count earlier notes as a change until one is changed', () => {
    const noted = { ...attached, notes: [{ number: 1, text: 'bigger' }] }
    const { markup } = setup(noted)
    markup.load(noted)

    expect(markup.isDirty.value).toBe(false)
    markup.setEarlierNote(1, 'bigger ')
    expect(markup.isDirty.value).toBe(false)
  })

  it('should give each image its own unfinished drawing back', () => {
    const { markup } = setup(attached)
    markup.load(attached)
    markup.comment.value = 'note'

    markup.load(fromHistory)
    expect(markup.comment.value).toBe('')

    markup.load(attached)
    expect(markup.comment.value).toBe('note')
  })

  it('should keep the drawings of the same image at two places apart', () => {
    const { markup } = setup(fromHistory)
    markup.load(fromHistory, 0)
    markup.comment.value = 'first'

    markup.load(fromHistory, 1)

    expect(markup.comment.value).toBe('')
  })

  it('should keep an attachment drawing for the next preview, a sent image one to itself', () => {
    const { markup } = setup(attached)
    markup.load(attached)
    markup.comment.value = 'on the attachment'
    markup.load(fromHistory)
    markup.comment.value = 'on the sent image'
    markup.load(null)

    const { markup: next } = setup(attached)
    next.load(fromHistory)
    expect(next.comment.value).toBe('')
    next.load(attached)
    expect(next.comment.value).toBe('on the attachment')
  })

  it('should not bring a discarded drawing back', () => {
    const { markup } = setup(attached)
    markup.load(attached)
    markup.comment.value = 'note'
    markup.reset()

    markup.load(fromHistory)
    markup.load(attached)

    expect(markup.comment.value).toBe('')
  })
})
