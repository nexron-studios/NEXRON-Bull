import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { describe, expect, it } from 'vitest'
import i18n from '@/i18n'
import ChatMarkdown from '../ChatMarkdown.vue'

describe('ChatMarkdown', () => {
  it('should keep each embedded image in its place while the answer streams on', async () => {
    const wrapper = mount(ChatMarkdown, {
      props: { text: '![[a.png]]' },
      global: {
        plugins: [i18n],
        stubs: {
          ChatEmbeddedImage: { props: ['path', 'label'], template: '<i>{{ path }}|{{ label }}</i>' }
        }
      }
    })
    const places = () =>
      [...wrapper.element.querySelectorAll('[data-image]')].map((place) => place.innerHTML)
    await nextTick()
    expect(places()).toEqual(['<i>a.png|a.png</i>'])
    const first = wrapper.element.querySelector('i')

    await wrapper.setProps({ text: '![[a.png]]\n\n> [!preview] Look\n> ![Side](out/b.png)' })
    await nextTick()
    expect(places()).toEqual(['<i>a.png|a.png</i>', '<i>out/b.png|Side</i>'])
    // The same element moved along, so the picture neither reloads nor fades in again.
    expect(wrapper.element.querySelector('i')).toBe(first)

    await wrapper.setProps({ text: 'Done.' })
    await nextTick()
    expect(wrapper.element.querySelectorAll('i')).toHaveLength(0)
  })
})
