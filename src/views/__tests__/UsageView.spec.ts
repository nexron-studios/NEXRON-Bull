import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import UsageView from '../UsageView.vue'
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
afterEach(() => {
  vi.useRealTimers()
})

it('should show that a failed usage report is asked for again', async () => {
  // A failed local query is tried once more after a second.
  vi.useFakeTimers()
  ask.mockImplementation((request: { op: string }) =>
    request.op === 'usage'
      ? Promise.reject(new AgentdTimeoutError(null))
      : Promise.resolve({ accounts: [] })
  )
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }]
  })
  const wrapper = mount(UsageView, {
    global: {
      plugins: [i18n, createPinia(), router, [VueQueryPlugin, { queryClient: new QueryClient() }]],
      stubs: { NchIconButton: true, NchRangeSwitch: true }
    }
  })
  await vi.advanceTimersByTimeAsync(2000)
  const retry = wrapper.findAll('button').find((button) => button.text() === 'Try again')
  expect(retry?.attributes('disabled')).toBeUndefined()

  ask.mockImplementation(() => new Promise(() => {}))
  await retry?.trigger('click')
  await flushPromises()

  expect(retry?.attributes('disabled')).toBe('')
})
