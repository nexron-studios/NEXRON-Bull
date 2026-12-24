import { defineComponent } from 'vue'
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useFollowMachines } from '../useFollowMachines'
import { AgentdDisconnectedError } from '@/api/agentdErrors'
import { useChatStore } from '@/stores/chat'

const { ask, list } = vi.hoisted(() => ({ ask: vi.fn(), list: vi.fn() }))

vi.mock('@/lib/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/platform')>()),
  isDesktopApp: () => true
}))
vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: {
    ask,
    send: vi.fn(),
    waitFor: vi.fn(),
    onEvent: () => () => undefined,
    onReady: () => () => undefined
  }
}))
vi.mock('@/api/services/machine.service', () => ({ machineService: { list } }))

enableAutoUnmount(afterEach)

const infoOn = (machine: string) => ({
  tab: `on-${machine}`,
  title: 'Chat',
  profile: null,
  account: 'work',
  cwd: '/work/app',
  session_id: `s-${machine}`,
  model: null,
  permission_mode: null,
  effort: null,
  is_fresh: false
})

let isLaptopOn: boolean

beforeEach(() => {
  localStorage.clear()
  isLaptopOn = false
  list.mockResolvedValue(['pc', 'laptop'].map((name) => ({ name, host: name })))
  ask.mockImplementation(async ({ op }: { op: string }, machine: string | null) => {
    if (machine === 'laptop' && !isLaptopOn) throw new AgentdDisconnectedError(machine)
    if (op === 'recent') return { type: 'recent', id: 1, sessions: [] }
    if (op === 'history') return { type: 'history', id: 2, messages: [], has_more: false }
    return { type: 'tabs', id: 3, tabs: machine ? [infoOn(machine)] : [], closed: [] }
  })
})

it('should open the chats of a machine as soon as it answers', async () => {
  const queryClient = new QueryClient()
  mount(defineComponent({ setup: () => (useFollowMachines(), () => null) }), {
    global: { plugins: [createPinia(), [VueQueryPlugin, { queryClient }]] }
  })
  const openIds = () => useChatStore().tabs.map((tab) => tab.id)
  await flushPromises()
  await vi.waitFor(() => expect(openIds()).toEqual(['on-pc']))

  isLaptopOn = true
  await queryClient.refetchQueries()

  await vi.waitFor(() => expect(openIds()).toEqual(['on-pc', 'on-laptop']))
})
