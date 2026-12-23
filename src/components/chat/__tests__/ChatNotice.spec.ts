import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ChatNotice from '../ChatNotice.vue'
import i18n from '@/i18n'
import { newTab, type ChatTabState } from '@/utils/chatTab'

const LOST = 'Keine Verbindung zu main-pc. Du siehst den letzten Stand, Bull verbindet sich neu.'

const mountNotice = (fields: Partial<ChatTabState>) =>
  mount(ChatNotice, {
    props: {
      tab: {
        ...newTab({
          id: 't1',
          title: 'Chat',
          profile: null,
          account: 'work',
          cwd: '/work',
          machine: 'main-pc',
          sessionId: 's1',
          model: null,
          permissionMode: null,
          isFresh: false
        }),
        ...fields
      }
    },
    global: { plugins: [i18n] }
  })

describe('ChatNotice', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    i18n.global.locale.value = 'de'
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('should say nothing about a drop shorter than 4 s', async () => {
    const wrapper = mountNotice({ status: 'ended', notice: LOST })

    await vi.advanceTimersByTimeAsync(3900)

    expect(wrapper.text()).toBe('')
  })

  it('should say calmly that the connection is gone after 4 s', async () => {
    const wrapper = mountNotice({ status: 'ended', notice: LOST })

    await vi.advanceTimersByTimeAsync(4000)

    expect([wrapper.text(), wrapper.find('[role="alert"]').exists()]).toEqual([LOST, false])
  })

  it('should alert an error at once', () => {
    const wrapper = mountNotice({ status: 'ended', notice: 'Claude ist abgestürzt.' })

    expect(wrapper.find('[role="alert"]').text()).toBe('Claude ist abgestürzt.')
  })
})
