import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentdEvent, AgentdRequest } from '@/types/agentd.type'
import { newTab } from '@/utils/chatTab'
import { useChatStore } from '../chat'
import { useRemoteControlStore } from '../remoteControl'

const { ask, listeners } = vi.hoisted(() => ({
  ask: vi.fn<(request: AgentdRequest) => Promise<unknown>>(),
  listeners: [] as ((event: AgentdEvent) => void)[]
}))

vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: {
    ask,
    send: vi.fn(() => Promise.resolve()),
    onEvent: (listener: (event: AgentdEvent) => void) => {
      listeners.push(listener)
      return () => {}
    },
    onReady: () => () => {},
    waitFor: vi.fn()
  }
}))

const emit = (event: AgentdEvent) => listeners.forEach((listener) => listener(event))

const bridgeState = (state: string): AgentdEvent => ({
  type: 'claude',
  tab: 't1',
  event: { type: 'system', subtype: 'bridge_state', state }
})

const openIdleTab = () => {
  const tab = newTab({
    id: 't1',
    title: 'chat',
    profile: null,
    account: 'office',
    cwd: '/work',
    machine: null,
    sessionId: 's1',
    model: null,
    permissionMode: null,
    isFresh: false
  })
  useChatStore().tabs = [{ ...tab, status: 'idle' }]
}

const controlRequests = () =>
  ask.mock.calls.flatMap(([request]) => (request.op === 'control' ? [request.request] : []))

describe('useRemoteControlStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    ask.mockReset()
    listeners.length = 0
    openIdleTab()
  })

  it('asks Claude to join claude.ai and is on once the bridge connects', async () => {
    ask.mockResolvedValue({ type: 'control_result', tab: 't1', response: {} })
    const remote = useRemoteControlStore()

    const toggled = remote.toggle('t1')
    expect(remote.stateOf('t1')).toBe('connecting')
    await toggled
    emit(bridgeState('ready'))
    expect(remote.stateOf('t1')).toBe('connecting')
    emit(bridgeState('connected'))

    expect(controlRequests()).toEqual([{ subtype: 'remote_control', enabled: true }])
    expect(remote.stateOf('t1')).toBe('on')
  })

  it('turns it off with a second toggle', async () => {
    ask.mockResolvedValue({ type: 'control_result', tab: 't1', response: {} })
    const remote = useRemoteControlStore()
    await remote.toggle('t1')
    emit(bridgeState('connected'))

    await remote.toggle('t1')

    expect(controlRequests()[1]).toEqual({ subtype: 'remote_control', enabled: false })
    expect(remote.stateOf('t1')).toBe('off')
  })

  it('goes back to off when Claude refuses', async () => {
    ask.mockRejectedValue(new Error('Remote Control is not enabled for this account'))
    const remote = useRemoteControlStore()

    await expect(remote.toggle('t1')).rejects.toThrow('not enabled')

    expect(remote.stateOf('t1')).toBe('off')
  })

  it('is off once the tab’s Claude exits or the bridge reports an unknown state', async () => {
    ask.mockResolvedValue({ type: 'control_result', tab: 't1', response: {} })
    const remote = useRemoteControlStore()
    await remote.toggle('t1')
    emit(bridgeState('connected'))

    emit({ type: 'exited', tab: 't1', code: 0 })
    expect(remote.stateOf('t1')).toBe('off')

    emit(bridgeState('connected'))
    emit(bridgeState('failed'))
    expect(remote.stateOf('t1')).toBe('off')
  })
})
