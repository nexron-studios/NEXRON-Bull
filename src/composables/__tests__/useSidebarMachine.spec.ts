import { defineComponent } from 'vue'
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSidebarMachine } from '../useSidebarMachine'
import { AgentdDisconnectedError } from '@/api/agentdErrors'
import i18n from '@/i18n'
import { useChatStore } from '@/stores/chat'
import { useTerminalStore } from '@/stores/terminals'
import { newTab } from '@/utils/chatTab'

const { ask, list, ready, events } = vi.hoisted(() => ({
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
vi.mock('@/api/services/machine.service', () => ({ machineService: { list } }))

const { isPhone } = vi.hoisted(() => ({ isPhone: { value: false } }))
vi.mock('@/composables/useViewport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/composables/useViewport')>()),
  useIsPhone: () => isPhone
}))

const chatOn = (machine: string | null, id: string) =>
  newTab({
    id,
    title: id,
    profile: null,
    account: 'work',
    cwd: '/work/app',
    machine,
    sessionId: id,
    model: null,
    permissionMode: null,
    isFresh: false
  })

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

  it('should not call a machine out of reach whose agentd answers with an error', async () => {
    ask.mockImplementation(async (_request: unknown, machine: string | null) => {
      if (machine === 'laptop') throw new Error('unknown op')
      return { type: 'recent', id: 1, sessions: [] }
    })
    const { unreachable, listErrors } = await setup()

    expect([...unreachable.value]).toEqual([])
    expect([...listErrors.value.keys()]).toEqual(['laptop'])
  })

  describe('picking a machine', () => {
    const withChats = async () => {
      const state = await setup()
      const chat = useChatStore()
      chat.tabs = [chatOn(null, 'here'), chatOn('pc', 'pc1'), chatOn('pc', 'pc2')]
      chat.activeId = 'here'
      await flushPromises()
      return { ...state, chat }
    }

    beforeEach(() => {
      isPhone.value = false
    })

    it('should show the chat last on screen there, else its last tab', async () => {
      const { machineKey, chat } = await withChats()

      machineKey.value = 'pc'
      const first = chat.activeId
      chat.activeId = 'pc1'
      await flushPromises()
      machineKey.value = 'this'
      const back = chat.activeId
      machineKey.value = 'pc'

      expect([first, back, chat.activeId]).toEqual(['pc2', 'here', 'pc1'])
    })

    it('should show no chat on a machine without one, and stay there', async () => {
      const { machineKey, chat } = await withChats()

      machineKey.value = 'mac'
      await flushPromises()

      expect([machineKey.value, chat.activeId]).toEqual(['mac', null])
    })

    it('should leave the chat alone on a phone, where the list is the screen', async () => {
      const { machineKey, chat } = await withChats()
      chat.activeId = null
      isPhone.value = true

      machineKey.value = 'pc'

      expect([machineKey.value, chat.activeId]).toEqual(['pc', null])
    })

    it('should follow a terminal opened on another machine and leave it on a pick', async () => {
      const { machineKey, chat } = await withChats()
      const terminals = useTerminalStore()

      terminals.openTab({ machine: 'pc', cwd: '' })
      await flushPromises()
      const followed = machineKey.value
      machineKey.value = 'this'
      await flushPromises()

      expect([followed, machineKey.value, terminals.activeTabId, chat.activeId]).toEqual([
        'pc',
        'this',
        null,
        'here'
      ])
    })

    it('should stay on the machine of a terminal that was closed', async () => {
      const { machineKey, chat } = await withChats()
      const terminals = useTerminalStore()

      const id = terminals.openTab({ machine: 'pc', cwd: '' })
      await flushPromises()
      terminals.close(id)
      await flushPromises()

      expect([machineKey.value, chat.activeId]).toEqual(['pc', 'pc2'])
    })

    it('should follow the chat that was behind a terminal still open', async () => {
      const { machineKey, chat } = await withChats()
      const terminals = useTerminalStore()

      terminals.openTab({ machine: 'pc', cwd: '' })
      await flushPromises()
      terminals.activeTabId = null
      await flushPromises()

      expect([machineKey.value, chat.activeId]).toEqual(['this', 'here'])
    })

    it('should keep a machine off the list while a terminal is open there', async () => {
      const { machineKey, segments } = await withChats()

      useTerminalStore().openTab({ machine: 'gone', cwd: '' })
      await flushPromises()

      expect(machineKey.value).toBe('gone')
      expect(segments.value.map((segment) => segment.key)).toContain('gone')
    })

    it('should ignore a pick made in another browser tab', async () => {
      const { machineKey } = await withChats()

      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'bull.sidebar.machine',
          newValue: 'pc',
          storageArea: localStorage
        })
      )
      await flushPromises()

      expect(machineKey.value).toBe('this')
    })
  })
})
