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

const started = {
  type: 'started',
  id: null,
  tab: 't1',
  session_id: 's1',
  working: false,
  profile: null,
  account: 'office',
  cwd: '/work'
} as AgentdEvent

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
    emit(bridgeState('ready'))
    expect(remote.stateOf('t1')).toBe('connecting')
    await toggled
    emit(bridgeState('connected'))

    expect(controlRequests()).toEqual([{ subtype: 'remote_control', enabled: true }])
    expect(remote.stateOf('t1')).toBe('on')
  })

  it('is on once Claude answers, even when no bridge state follows', async () => {
    ask.mockResolvedValue({ type: 'control_result', tab: 't1', response: {} })
    const remote = useRemoteControlStore()

    await remote.toggle('t1')

    expect(remote.stateOf('t1')).toBe('on')
  })

  it('turns it off with a second toggle and ignores a click while a request runs', async () => {
    let answer = (_: unknown) => {}
    ask.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    const remote = useRemoteControlStore()

    const first = remote.toggle('t1')
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1))
    await remote.toggle('t1')
    answer({ type: 'control_result', tab: 't1', response: {} })
    await first
    ask.mockResolvedValue({ type: 'control_result', tab: 't1', response: null })
    await remote.toggle('t1')
    emit(bridgeState('off'))

    expect(controlRequests()).toEqual([
      { subtype: 'remote_control', enabled: true },
      { subtype: 'remote_control', enabled: false }
    ])
    expect(remote.stateOf('t1')).toBe('off')
  })

  it('keeps the state it had when Claude refuses', async () => {
    ask.mockRejectedValue(new Error('Remote Control is not enabled for this account'))
    const remote = useRemoteControlStore()

    await expect(remote.toggle('t1')).rejects.toThrow('not enabled')

    expect(remote.stateOf('t1')).toBe('off')
  })

  it('shows the state agentd replays to an app that attaches', () => {
    const remote = useRemoteControlStore()

    emit(bridgeState('connected'))

    expect(remote.stateOf('t1')).toBe('on')
  })

  it('joins again when Bull restarts the tab’s Claude', async () => {
    ask.mockResolvedValue({ type: 'control_result', tab: 't1', response: {} })
    const remote = useRemoteControlStore()
    await remote.toggle('t1')

    emit({ type: 'exited', tab: 't1', code: 0 })
    expect(remote.stateOf('t1')).toBe('off')
    emit(started)

    await vi.waitFor(() => expect(remote.stateOf('t1')).toBe('on'))
    expect(controlRequests()).toHaveLength(2)
  })

  it('restores it for a tab whose stopped Claude reported its bridge as gone', async () => {
    ask.mockResolvedValue({ type: 'control_result', tab: 't1', response: {} })
    const remote = useRemoteControlStore()
    await remote.toggle('t1')
    // On its way out Claude says the bridge is gone, which reads like the user turning it off.
    emit(bridgeState('disconnected'))
    emit({ type: 'exited', tab: 't1', code: 0 })
    emit(started)
    expect(controlRequests()).toHaveLength(1)

    remote.restore('t1')

    await vi.waitFor(() => expect(remote.stateOf('t1')).toBe('on'))
    expect(controlRequests()).toEqual([
      { subtype: 'remote_control', enabled: true },
      { subtype: 'remote_control', enabled: true }
    ])
  })

  it('restores it once Claude is back when the tab was slow to start again', async () => {
    ask.mockResolvedValue({ type: 'control_result', tab: 't1', response: {} })
    const remote = useRemoteControlStore()
    await remote.toggle('t1')
    remote.restore('t1')
    emit(bridgeState('disconnected'))
    emit({ type: 'exited', tab: 't1', code: 0 })

    remote.restore('t1')
    // Nothing for a tab that is on, nothing for a Claude that does not run.
    expect(controlRequests()).toHaveLength(1)
    emit(started)

    await vi.waitFor(() => expect(remote.stateOf('t1')).toBe('on'))
    expect(controlRequests()).toHaveLength(2)
  })
})
