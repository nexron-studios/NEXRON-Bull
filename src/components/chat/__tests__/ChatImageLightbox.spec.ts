import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VueWrapper } from '@vue/test-utils'
import ChatImageLightbox from '../ChatImageLightbox.vue'
import i18n from '@/i18n'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { provideMarkupTarget } from '@/composables/useMarkupTarget'

const image = {
  id: 'i1',
  name: 'shot.png',
  mediaType: 'image/png',
  data: 'QUJD',
  src: 'data:image/png;base64,QUJD',
  bytes: 3
}

const pressEscape = (target: EventTarget) =>
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

let mounted: VueWrapper | null = null

const mountLightbox = () => {
  const isOpen = ref(true)
  const isTooltipOpen = ref(false)
  const Host = defineComponent({
    setup: () => {
      provideMarkupTarget(() => true)
      return () =>
        h(TooltipProvider, () => [
          h(ChatImageLightbox, {
            images: [image],
            initialMode: 'mark',
            index: 0,
            open: isOpen.value,
            'onUpdate:open': (next: boolean) => (isOpen.value = next)
          }),
          // Opens after the preview, as a tool's hint does under the resting pointer.
          h(Tooltip, { open: isTooltipOpen.value }, () => [
            h(TooltipTrigger, () => 'row'),
            h(TooltipContent, () => 'hint')
          ])
        ])
    }
  })
  const wrapper = mount(Host, { global: { plugins: [i18n] }, attachTo: document.body })
  mounted = wrapper
  return { isOpen, isTooltipOpen }
}

describe('ChatImageLightbox', () => {
  // An open tooltip measures its content; jsdom has no ResizeObserver.
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = () => {}
        unobserve = () => {}
        disconnect = () => {}
      }
    )
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    mounted?.unmount()
    mounted = null
  })

  it('should close on Esc', async () => {
    const { isOpen } = mountLightbox()
    await flushPromises()

    pressEscape(document.activeElement ?? document.body)
    await flushPromises()

    expect(isOpen.value).toBe(false)
  })

  it('should close on Esc while a tooltip opened after it', async () => {
    const { isOpen, isTooltipOpen } = mountLightbox()
    await flushPromises()
    isTooltipOpen.value = true
    await flushPromises()

    pressEscape(document.activeElement ?? document.body)
    await flushPromises()

    expect(isOpen.value).toBe(false)
  })

  it('should close on Esc from the page while a tooltip opened after it', async () => {
    const { isOpen, isTooltipOpen } = mountLightbox()
    await flushPromises()
    isTooltipOpen.value = true
    await flushPromises()

    pressEscape(document.body)
    await flushPromises()

    expect(isOpen.value).toBe(false)
  })
})
