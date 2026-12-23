import { defineComponent } from 'vue'
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { AgentdEvent } from '@/types/agentd.type'
import { usePower } from '../usePower'

const { ask, toastError, listeners } = vi.hoisted(() => ({
  ask: vi.fn(),
  toastError: vi.fn(),
  listeners: new Set<(event: AgentdEvent) => void>()
}))

vi.mock('@/lib/platform', () => ({ isDesktopApp: () => true }))
vi.mock('@/lib/toast', () => ({ toast: { error: toastError } }))
vi.mock('@/api/services/agentd.service', async (original) => ({
  ...(await original<typeof import('@/api/services/agentd.service')>()),
  agentdService: {
    ask,
    onEvent: (listener: (event: AgentdEvent) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}))

const STATE = {
  type: 'power',
  id: 1,
  is_supported: true,
  keep_awake: true,
  is_shutdown_armed: false
} as const

const mountPower = async () => {
  let power: ReturnType<typeof usePower> | undefined
  const host = defineComponent({
    setup: () => {
      power = usePower()
      return () => null
    }
  })
  mount(host, { global: { plugins: [i18n, [VueQueryPlugin, { queryClient: new QueryClient() }]] } })
  await flushPromises()
  if (!power) throw new Error('no power')
  return power
}

describe('usePower', () => {
  beforeEach(() => {
    listeners.clear()
    toastError.mockReset()
    ask.mockReset().mockResolvedValue(STATE)
    i18n.global.locale.value = 'de'
  })

  it('should arm the shutdown with the countdown texts in the app language', async () => {
    const power = await mountPower()
    power.isShutdownArmed.value = true
    expect(power.isShutdownArmed.value).toBe(true)
    expect(ask).toHaveBeenLastCalledWith({
      op: 'set_shutdown',
      texts: {
        message: 'Alle Claude-Sessions sind fertig. Der Mac fährt in 60 Sekunden herunter.',
        cancel: 'Abbrechen',
        now: 'Jetzt herunterfahren'
      }
    })
  })

  it('should switch back and say why when macOS refuses the shutdown', async () => {
    const power = await mountPower()
    ask.mockRejectedValue(new Error('shutdown not allowed by macOS'))
    power.isShutdownArmed.value = true
    await flushPromises()
    expect(power.isShutdownArmed.value).toBe(false)
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('Automation'))
  })

  it('should follow a countdown cancelled in the macOS dialog', async () => {
    ask.mockResolvedValue({ ...STATE, is_shutdown_armed: true })
    const power = await mountPower()
    expect(power.isShutdownArmed.value).toBe(true)
    ask.mockResolvedValue(STATE)
    listeners.forEach((listener) => listener({ ...STATE, id: null }))
    await flushPromises()
    expect(power.isShutdownArmed.value).toBe(false)
  })

  it('should not take over what another Mac reports', async () => {
    const power = await mountPower()
    listeners.forEach((listener) => listener({ ...STATE, id: null, is_shutdown_armed: true }))
    await flushPromises()
    expect(power.isShutdownArmed.value).toBe(false)
  })

  it('should keep the other switch as it is when the shutdown is refused late', async () => {
    const power = await mountPower()
    let refuse = (_: Error) => {}
    ask.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)))
    power.isShutdownArmed.value = true
    power.keepAwake.value = false
    refuse(new Error('shutdown not allowed by macOS'))
    await flushPromises()
    expect([power.isShutdownArmed.value, power.keepAwake.value]).toEqual([false, false])
  })

  it('should stay hidden with an agentd that does not know power yet', async () => {
    ask.mockRejectedValue(new Error('bad request: unknown variant `power`'))
    const power = await mountPower()
    expect(power.isSupported.value).toBe(false)
  })
})
