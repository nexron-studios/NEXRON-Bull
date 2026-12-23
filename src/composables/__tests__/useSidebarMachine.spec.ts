import { defineComponent } from 'vue'
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSidebarMachine } from '../useSidebarMachine'
import { AgentdDisconnectedError } from '@/api/agentdErrors'
import i18n from '@/i18n'

const { ask, list, ready } = vi.hoisted(() => ({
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
    onEvent: () => () => {},
    onReady: (listener: (machines: (string | null)[]) => void) => {
      ready.add(listener)
      return () => ready.delete(listener)
    }
  }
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
})
