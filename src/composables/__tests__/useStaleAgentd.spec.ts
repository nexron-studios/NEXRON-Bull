import { defineComponent } from 'vue'
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentdTimeoutError } from '@/api/agentdErrors'
import { useStaleAgentd } from '../useStaleAgentd'

const { ask, bundledAgentdBuild } = vi.hoisted(() => ({
  ask: vi.fn(),
  bundledAgentdBuild: vi.fn()
}))

vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: { ask }
}))
vi.mock('@/api/services/machine.service', () => ({ machineService: { bundledAgentdBuild } }))

const BUNDLED = '1795900000.0123456789abcdef'
const helloWith = (build?: string) => ({
  type: 'hello',
  id: 1,
  version: '0.1.0',
  build,
  os: 'windows'
})

const setup = () => {
  const queryClient = new QueryClient()
  let state: ReturnType<typeof useStaleAgentd> | undefined
  mount(
    defineComponent({
      setup: () => {
        state = useStaleAgentd()
        return () => null
      }
    }),
    { global: { plugins: [[VueQueryPlugin, { queryClient }]] } }
  )
  if (!state) throw new Error('composable did not run')
  return { ...state, queryClient }
}

/** Both queries have settled, whatever they answered. */
const settled = (queryClient: QueryClient) =>
  vi.waitFor(() => expect(queryClient.isFetching()).toBe(0))

describe('useStaleAgentd', () => {
  beforeEach(() => {
    ask.mockReset()
    bundledAgentdBuild.mockReset().mockResolvedValue(BUNDLED)
  })

  it('should ask this computer for its hello', async () => {
    ask.mockResolvedValue(helloWith(BUNDLED))
    const { queryClient } = setup()
    await settled(queryClient)
    expect(ask).toHaveBeenCalledWith({ op: 'hello' }, null, 15000)
  })

  it('should call a server built from earlier, other sources stale', async () => {
    ask.mockResolvedValue(helloWith('1795800000.fedcba9876543210'))
    const { isStale, queryClient } = setup()
    await settled(queryClient)
    expect(isStale.value).toBe(true)
  })

  it('should call a server stale that reports no build, as it predates them', async () => {
    ask.mockResolvedValue(helloWith())
    const { isStale, queryClient } = setup()
    await settled(queryClient)
    expect(isStale.value).toBe(true)
  })

  it('should call a server stale that never answers hello, as it predates request ids', async () => {
    ask.mockRejectedValue(new AgentdTimeoutError(null))
    const { isStale, queryClient } = setup()
    await settled(queryClient)
    expect(isStale.value).toBe(true)
  })

  it('should not call the server stale when it runs the bundled build', async () => {
    ask.mockResolvedValue(helloWith(BUNDLED))
    const { isStale, queryClient } = setup()
    await settled(queryClient)
    expect(isStale.value).toBe(false)
  })

  it('should claim nothing while the server has not answered', async () => {
    ask.mockReturnValue(new Promise(() => {}))
    const { isStale, queryClient } = setup()
    await vi.waitFor(() => expect(queryClient.isFetching()).toBe(1))
    expect(isStale.value).toBe(false)
  })
})
