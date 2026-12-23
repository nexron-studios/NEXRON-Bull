import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ChatNewDialog from '../ChatNewDialog.vue'
import { AgentdTimeoutError } from '@/api/agentdErrors'
import i18n from '@/i18n'

const { ask } = vi.hoisted(() => ({ ask: vi.fn() }))

vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: {
    ask,
    send: vi.fn(),
    waitFor: vi.fn(),
    onEvent: () => () => {},
    onReady: () => () => {}
  }
}))
vi.mock('@/api/services/machine.service', () => ({ machineService: { list: async () => [] } }))

enableAutoUnmount(afterEach)

const answerRecent = (recent: () => Promise<unknown>) =>
  ask.mockImplementation((request: { op: string }) =>
    request.op === 'recent' ? recent() : Promise.resolve({ profiles: [] })
  )

const mountResumeTab = async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = mount(ChatNewDialog, {
    props: { open: true },
    global: {
      plugins: [i18n, createPinia(), [VueQueryPlugin, { queryClient }]],
      stubs: { NchResponsiveDialog: { template: '<div><slot /></div>' } }
    }
  })
  await wrapper.findAll('[role="tab"]')[1]?.trigger('mousedown', { button: 0 })
  await flushPromises()
  return wrapper
}

describe('ChatNewDialog', () => {
  beforeEach(() => {
    ask.mockReset()
  })

  it('should say that a sleeping machine is out of reach and ask it again', async () => {
    answerRecent(() => Promise.reject(new AgentdTimeoutError(null)))
    const wrapper = await mountResumeTab()
    expect(wrapper.text()).toContain('unreachable')
    expect(wrapper.text()).not.toContain('No earlier sessions found.')

    answerRecent(() => Promise.resolve({ sessions: [] }))
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Reconnect')
      ?.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('No earlier sessions found.')
  })
})
