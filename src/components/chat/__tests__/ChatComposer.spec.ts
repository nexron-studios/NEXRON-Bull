import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ChatComposer from '../ChatComposer.vue'
import i18n from '@/i18n'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { AgentdRequest, PromptBlock } from '@/types/agentd.type'
import { useChatStore } from '@/stores/chat'
import { useHeldPromptsStore } from '@/stores/heldPrompts'
import { newTab, type ChatTabState } from '@/utils/chatTab'
import type { PendingImage } from '@/utils/content'
import type { Delivery } from '@/utils/pendingPrompts'

const { send, bridge } = vi.hoisted(() => ({
  send: vi.fn((_message: AgentdRequest) => Promise.resolve()),
  bridge: { status: 'ready', host: 'nexron-server' }
}))

vi.mock('@/api/services/bridge.service', () => ({
  bridgeService: { state: bridge, isSignedIn: () => true }
}))

vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: {
    send,
    ask: vi.fn(),
    waitFor: vi.fn(),
    onEvent: () => () => {},
    onReady: () => () => {}
  }
}))

const ENTER = { key: 'Enter' }

const openTab = (status: ChatTabState['status']) => {
  const chat = useChatStore()
  const tab = newTab({
    id: 't1',
    title: 'Chat',
    profile: null,
    account: 'work',
    cwd: 'C:\\work\\app',
    machine: null,
    sessionId: 's1',
    model: null,
    permissionMode: null,
    isFresh: false
  })
  chat.tabs = [{ ...tab, status, history: 'loaded' }]
  return chat
}

const mountComposer = () => {
  const chat = useChatStore()
  const Host = defineComponent({
    setup: () => () =>
      h(TooltipProvider, () =>
        h(ChatComposer, {
          tab: chat.tabs[0],
          isWorking: true,
          onSend: (text: string, images: PendingImage[], delivery: Delivery) =>
            chat.send('t1', text, images, delivery)
        })
      )
  })
  return mount(Host, {
    global: {
      plugins: [i18n, [VueQueryPlugin, { queryClient: new QueryClient() }]],
      stubs: { ChatComposerChips: true, ChatContextRing: true }
    }
  })
}

const sentTexts = () =>
  send.mock.calls.flatMap(([message]) =>
    message.op === 'send'
      ? message.content.flatMap((block: PromptBlock) => (block.type === 'text' ? [block.text] : []))
      : []
  )

const heldTexts = () =>
  useHeldPromptsStore()
    .heldOf('t1')
    .map((prompt) => prompt.text)

describe('ChatComposer', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    send.mockClear()
    bridge.status = 'ready'
  })

  it('should keep the draft and send nothing while the bridge is away', async () => {
    openTab('ended')
    bridge.status = 'offline'
    const wrapper = mountComposer()
    await wrapper.find('textarea').setValue('and check light mode')

    await wrapper.find('form').trigger('submit')

    expect([sentTexts(), wrapper.find('textarea').element.value]).toEqual([
      [],
      'and check light mode'
    ])
  })

  it('should send held messages into the running turn on Enter in the empty field', async () => {
    const chat = openTab('working')
    chat.send('t1', 'and check light mode', [])
    chat.send('t1', 'then the phone', [])
    const wrapper = mountComposer()

    await wrapper.find('textarea').trigger('keydown', ENTER)

    expect([sentTexts(), heldTexts()]).toEqual([['and check light mode', 'then the phone'], []])
  })

  it('should send a message typed while Claude works into the running turn on Enter', async () => {
    openTab('working')
    const wrapper = mountComposer()
    await wrapper.find('textarea').setValue('and check light mode')

    await wrapper.find('textarea').trigger('keydown', ENTER)

    expect([sentTexts(), heldTexts()]).toEqual([['and check light mode'], []])
  })

  it('should send into the running turn from the send button as well', async () => {
    openTab('working')
    const wrapper = mountComposer()
    await wrapper.find('textarea').setValue('and check light mode')

    await wrapper.find('form').trigger('submit')

    expect([sentTexts(), heldTexts()]).toEqual([['and check light mode'], []])
  })

  it('should send held messages before the draft on Enter', async () => {
    const chat = openTab('working')
    chat.send('t1', 'and check light mode', [])
    const wrapper = mountComposer()
    await wrapper.find('textarea').setValue('then the phone')

    await wrapper.find('textarea').trigger('keydown', ENTER)

    expect([sentTexts(), heldTexts()]).toEqual([['and check light mode', 'then the phone'], []])
  })

  it('should send held messages up to the first slash command on Enter', async () => {
    const chat = openTab('working')
    chat.send('t1', 'and check light mode', [])
    chat.send('t1', '/review', [])
    chat.send('t1', 'then fix what it finds', [])
    const wrapper = mountComposer()

    await wrapper.find('textarea').trigger('keydown', ENTER)

    expect([sentTexts(), heldTexts()]).toEqual([
      ['and check light mode'],
      ['/review', 'then fix what it finds']
    ])
  })

  it('should queue the draft behind a held slash command on Enter', async () => {
    const chat = openTab('working')
    chat.send('t1', '/review', [])
    const wrapper = mountComposer()
    await wrapper.find('textarea').setValue('then fix what it finds')

    await wrapper.find('textarea').trigger('keydown', ENTER)

    expect([sentTexts(), heldTexts()]).toEqual([[], ['/review', 'then fix what it finds']])
  })

  it('should keep held messages waiting on Enter during an approval', async () => {
    const chat = openTab('asking')
    chat.send('t1', 'and check light mode', [])
    const wrapper = mountComposer()

    await wrapper.find('textarea').trigger('keydown', ENTER)

    expect([sentTexts(), heldTexts()]).toEqual([[], ['and check light mode']])
  })

  it('should send a held message into the turn from its button', async () => {
    const chat = openTab('working')
    chat.send('t1', 'and check light mode', [])
    const wrapper = mountComposer()

    await wrapper.find('button[aria-label="Send message 1 into the turn now"]').trigger('click')

    expect([sentTexts(), heldTexts()]).toEqual([['and check light mode'], []])
  })
})
