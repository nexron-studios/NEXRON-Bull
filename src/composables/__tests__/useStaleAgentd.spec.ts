import { defineComponent } from 'vue'
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useStaleAgentd } from '../useStaleAgentd'

const { ask, bundledAgentdBuild } = vi.hoisted(() => ({
  ask: vi.fn(),
  bundledAgentdBuild: vi.fn()
}))

vi.mock('@/api/services/agentd.service', () => ({ agentdService: { ask } }))
vi.mock('@/api/services/machine.service', () => ({ machineService: { bundledAgentdBuild } }))

const BUNDLED = '0123456789abcdef'

const setup = () => {
  let state: ReturnType<typeof useStaleAgentd> | undefined
  mount(
    defineComponent({
      setup: () => {
        state = useStaleAgentd()
        return () => null
      }
    }),
    { global: { plugins: [[VueQueryPlugin, { queryClient: new QueryClient() }]] } }
  )
  if (!state) throw new Error('composable did not run')
  return state
}

describe('useStaleAgentd', () => {
  beforeEach(() => {
    ask.mockReset()
    bundledAgentdBuild.mockReset().mockResolvedValue(BUNDLED)
  })

  it('should ask this computer for its hello', async () => {
    ask.mockResolvedValue({ type: 'hello', id: 1, version: '0.1.0', build: BUNDLED, os: 'windows' })
    setup()
    await vi.waitFor(() => expect(ask).toHaveBeenCalledWith({ op: 'hello' }, null, 15000))
  })

  it('should call the server stale when it was built from other sources', async () => {
    ask.mockResolvedValue({ type: 'hello', id: 1, version: '0.1.0', build: 'ffff', os: 'windows' })
    const { isStale } = setup()
    await vi.waitFor(() => expect(isStale.value).toBe(true))
  })

  it('should call a server stale that reports no build, as it predates them', async () => {
    ask.mockResolvedValue({ type: 'hello', id: 1, version: '0.1.0', os: 'windows' })
    const { isStale } = setup()
    await vi.waitFor(() => expect(isStale.value).toBe(true))
  })

  it('should not call the server stale when it runs the bundled build', async () => {
    ask.mockResolvedValue({ type: 'hello', id: 1, version: '0.1.0', build: BUNDLED, os: 'windows' })
    const { isStale } = setup()
    await vi.waitFor(() => expect(bundledAgentdBuild).toHaveBeenCalledWith())
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(isStale.value).toBe(false)
  })

  it('should claim nothing while the server has not answered', async () => {
    ask.mockReturnValue(new Promise(() => {}))
    const { isStale } = setup()
    await vi.waitFor(() => expect(bundledAgentdBuild).toHaveBeenCalledWith())
    expect(isStale.value).toBe(false)
  })
})
