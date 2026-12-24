import { defineComponent } from 'vue'
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSidebarMachine } from '../useSidebarMachine'
import { AgentdDisconnectedError } from '@/api/agentdErrors'
import i18n from '@/i18n'
import { useChatStore } from '@/stores/chat'
import { newTab } from '@/utils/chatTab'

const { ask, list, ready, events, isDesktop } = vi.hoisted(() => ({
  isDesktop: { value: false },
  events: new Set<(event: unknown) => void>(),
  ask: vi.fn(),
  list: vi.fn(),
  ready: new Set<(machines: (string | null)[]) => void>()
}))

vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: {
    ask,
    send: vi.fn(),
    waitFor: vi.fn(),
    onEvent: (listener: (event: unknown) => void) => {
      events.add(listener)
      return () => events.delete(listener)
    },
    onReady: (listener: (machines: (string | null)[]) => void) => {
      ready.add(listener)
      return () => ready.delete(listener)
    }
  }
}))
vi.mock('@/lib/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/platform')>()),
  isDesktopApp: () => isDesktop.value
}))
vi.mock('@/api/services/machine.service', () => ({ machineService: { list } }))

enableAutoUnmount(afterEach)

const setup = async () => {
  let state: ReturnType<typeof useSidebarMachine> | undefined
  mount(
    defineComponent({
      setup: () => {
        state = useSidebarMachine()
        return () => null
      }
    }),
    {
      global: {
        plugins: [i18n, createPinia(), [VueQueryPlugin, { queryClient: new QueryClient() }]]
      }
    }
  )
  await flushPromises()
  if (!state) throw new Error('composable did not run')
  return state
}

describe('useSidebarMachine', () => {
  let isLaptopOn: boolean

  beforeEach(() => {
    localStorage.clear()
    isLaptopOn = false
    isDesktop.value = false
    list.mockResolvedValue(['pc', 'mac', 'laptop'].map((name) => ({ name, host: name })))
    ask.mockImplementation(async (_request: unknown, machine: string | null) => {
      if (machine === 'laptop' && !isLaptopOn) throw new AgentdDisconnectedError(machine)
      return { type: 'recent', id: 1, sessions: [] }
    })
  })

  it('should show tabs at any number of machines', async () => {
    const { switcherKind, segments } = await setup()

    expect(switcherKind.value).toBe('tabs')
    expect(segments.value.map((segment) => segment.key)).toEqual(['this', 'pc', 'mac', 'laptop'])
  })

  it('should tell a machine that is off from an empty one', async () => {
    const { unreachable } = await setup()

    expect([...unreachable.value]).toEqual(['laptop'])
  })

  it('should keep a machine out of reach while it is asked again', async () => {
    const { unreachable } = await setup()
    ask.mockImplementation(() => new Promise(() => {}))

    ready.forEach((listener) => listener([null, 'pc', 'mac', 'laptop']))
    await flushPromises()

    expect([...unreachable.value]).toEqual(['laptop'])
  })

  it('should ask again once the connection is back', async () => {
    const { unreachable } = await setup()
    isLaptopOn = true

    ready.forEach((listener) => listener([null, 'pc', 'mac', 'laptop']))
    await flushPromises()

    expect([...unreachable.value]).toEqual([])
  })

  it('should ask a machine again as soon as one of its tabs reports', async () => {
    const { unreachable } = await setup()
    useChatStore().tabs = [
      newTab({
        id: 't1',
        title: 'Chat',
        profile: null,
        account: 'work',
        cwd: '/work/app',
        machine: 'laptop',
        sessionId: 's1',
        model: null,
        permissionMode: null,
        isFresh: false
      })
    ]
    isLaptopOn = true

    events.forEach((listener) =>
      listener({ type: 'permission_resolved', tab: 't1', request_id: 'p' })
    )
    await flushPromises()

    expect([...unreachable.value]).toEqual([])
  })

  it('should open the chats running on other machines in the app window, once each is on', async () => {
    isDesktop.value = true
    ask.mockImplementation(async ({ op }: { op: string }, machine: string | null) => {
      if (machine === 'laptop' && !isLaptopOn) throw new AgentdDisconnectedError(machine)
      if (op === 'recent') return { type: 'recent', id: 1, sessions: [] }
      if (op === 'history') return { type: 'history', id: 2, messages: [], has_more: false }
      const tab = {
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
      }
      return { type: 'tabs', id: 3, tabs: machine === null ? [] : [tab], closed: [] }
    })
    await setup()
    const idsOf = () => useChatStore().tabs.map((tab) => tab.id)
    await vi.waitFor(() => expect(idsOf().sort()).toEqual(['on-mac', 'on-pc']))

    isLaptopOn = true
    ready.forEach((listener) => listener([null]))

    await vi.waitFor(() => expect(idsOf().sort()).toEqual(['on-laptop', 'on-mac', 'on-pc']))
  })

  it('should not call a machine out of reach whose agentd answers with an error', async () => {
    ask.mockImplementation(async (_request: unknown, machine: string | null) => {
      if (machine === 'laptop') throw new Error('unknown op')
      return { type: 'recent', id: 1, sessions: [] }
    })
    const { unreachable, listErrors } = await setup()

    expect([...unreachable.value]).toEqual([])
    expect([...listErrors.value.keys()]).toEqual(['laptop'])
  })
})
