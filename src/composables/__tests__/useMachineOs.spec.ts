import { defineComponent } from 'vue'
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useMachineOs } from '../useMachineOs'

const { ask, list, handleError } = vi.hoisted(() => ({
  ask: vi.fn(),
  list: vi.fn(),
  handleError: vi.fn()
}))

vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: { ask }
}))
vi.mock('@/api/services/machine.service', () => ({ machineService: { list } }))
vi.mock('@/lib/error', () => ({ handleError }))

const setup = () => {
  // The machine list query of the page retries a failed read; here one failure is the case.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  let state: ReturnType<typeof useMachineOs> | undefined
  mount(
    defineComponent({
      setup: () => {
        state = useMachineOs()
        return () => null
      }
    }),
    { global: { plugins: [[VueQueryPlugin, { queryClient }]] } }
  )
  if (!state) throw new Error('composable did not run')
  return state
}

describe('useMachineOs', () => {
  describe('fetchOsOf', () => {
    beforeEach(() => {
      ask.mockReset().mockResolvedValue({ type: 'hello', id: 1, version: '0.1.0', os: 'macos' })
      list.mockReset()
    })

    it('should wait for the machine list instead of guessing Windows before it arrived', async () => {
      let answer: (entries: unknown[]) => void = () => {}
      list.mockReturnValue(new Promise((resolve) => (answer = resolve)))
      const { osOf, fetchOsOf } = setup()

      const fetched = fetchOsOf('studio-mac')
      expect(osOf('studio-mac')).toBe('windows')
      answer([{ name: 'studio-mac', host: 'studio-mac', os: 'macos' }])

      expect(await fetched).toBe('macos')
    })

    it('should still answer when the machine list cannot be read', async () => {
      const unreadable = new Error('machines.json unreadable')
      list.mockRejectedValue(unreadable)

      expect(await setup().fetchOsOf('studio-mac')).toBe('windows')
      expect(handleError).toHaveBeenCalledWith(unreadable)
    })

    it('should count a machine without a known system as Windows', async () => {
      list.mockResolvedValue([{ name: 'nexron-server', host: 'nexron-server' }])

      expect(await setup().fetchOsOf('nexron-server')).toBe('windows')
    })
  })
})
