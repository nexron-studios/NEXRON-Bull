import { defineComponent, reactive } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newTab, type ChatTabState, type TabStatus } from '@/utils/chatTab'
import { useAgentdRestart } from '../useAgentdRestart'

const { chat, remote, ask, holdLocalChanges, release, restartLocalAgentd, isStale } = vi.hoisted(
  () => ({
    chat: {
      tabs: [] as ChatTabState[],
      hasQueued: vi.fn(),
      suspend: vi.fn(),
      reattach: vi.fn(),
      wake: vi.fn()
    },
    remote: { stateOf: vi.fn(), restore: vi.fn() },
    ask: vi.fn(),
    holdLocalChanges: vi.fn(),
    release: vi.fn(),
    restartLocalAgentd: vi.fn(),
    isStale: { value: true }
  })
)

vi.mock('@/stores/chat', () => ({ useChatStore: () => chat }))
vi.mock('@/stores/remoteControl', () => ({ useRemoteControlStore: () => remote }))
vi.mock('@/composables/useStaleAgentd', () => ({ useStaleAgentd: () => ({ isStale }) }))
vi.mock('@/api/services/machine.service', () => ({ machineService: { restartLocalAgentd } }))
vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: { ask, holdLocalChanges, onEvent: () => () => {} }
}))

/** Just past the moment a chat must have been idle. */
const SETTLED_MS = 3 * 1000 + 100
/** Past the retry after a try that was held up. */
const PAST_RETRY_MS = 20 * 1000

const tab = (id: string, status: TabStatus): ChatTabState => ({
  ...newTab({
    id,
    title: id,
    profile: null,
    account: 'default',
    cwd: 'C:\work',
    machine: null,
    sessionId: `s-${id}`,
    model: null,
    permissionMode: null,
    isFresh: false
  }),
  status
})

const mountRestart = () =>
  mount(
    defineComponent({
      setup: () => {
        useAgentdRestart()
        return () => null
      }
    }),
    { global: { plugins: [[VueQueryPlugin, { queryClient: new QueryClient() }]] } }
  )

describe('useAgentdRestart', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    isStale.value = true
    chat.tabs = reactive([tab('t1', 'idle'), tab('t2', 'ended')])
    chat.hasQueued.mockReset().mockReturnValue(false)
    remote.stateOf.mockReset().mockReturnValue('off')
    remote.restore.mockReset()
    chat.suspend.mockReset().mockResolvedValue(undefined)
    chat.reattach.mockReset().mockResolvedValue(undefined)
    ask.mockReset().mockResolvedValue({ type: 'running', id: 1, tabs: ['t1'] })
    chat.wake.mockReset().mockResolvedValue(undefined)
    release.mockReset()
    holdLocalChanges.mockReset().mockReturnValue(release)
    restartLocalAgentd.mockReset().mockResolvedValue(undefined)
  })

  it('should leave the server alone while it is about to shut the Mac down', async () => {
    ask.mockImplementation(async ({ op }: { op: string }) =>
      op === 'power'
        ? { type: 'power', id: 2, is_shutdown_armed: true }
        : { type: 'running', tabs: [] }
    )
    mountRestart()
    await vi.advanceTimersByTimeAsync(SETTLED_MS)
    expect(chat.suspend).not.toHaveBeenCalled()
    expect(restartLocalAgentd).not.toHaveBeenCalled()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('should stop the idle chats and swap the server as soon as the last chat is done', async () => {
    chat.tabs = reactive([tab('t1', 'working'), tab('t2', 'ended')])
    mountRestart()
    await vi.advanceTimersByTimeAsync(PAST_RETRY_MS)
    chat.tabs[0]!.status = 'idle'

    await vi.advanceTimersByTimeAsync(SETTLED_MS)
    await flushPromises()

    expect(chat.suspend.mock.calls).toEqual([['t1']])
    expect(restartLocalAgentd).toHaveBeenCalledTimes(1)
    expect(chat.reattach).toHaveBeenCalledWith(null)
    expect(chat.wake.mock.calls.map(([id]) => id)).toEqual(['t1'])
  })

  it('should swap under a chat the phone steers and have it join again', async () => {
    chat.tabs = reactive([tab('t1', 'idle'), tab('t3', 'idle')])
    ask.mockResolvedValue({ type: 'running', id: 1, tabs: ['t1', 't3'] })
    remote.stateOf.mockImplementation((id: string) => (id === 't1' ? 'on' : 'off'))
    mountRestart()

    await vi.advanceTimersByTimeAsync(SETTLED_MS)
    await flushPromises()

    expect(chat.suspend.mock.calls).toEqual([['t1'], ['t3']])
    expect(restartLocalAgentd).toHaveBeenCalledTimes(1)
    expect(remote.restore.mock.calls).toEqual([['t1']])
  })

  it('should swap the server right after the app starts with quiet chats', async () => {
    mountRestart()

    await vi.advanceTimersByTimeAsync(SETTLED_MS)
    await flushPromises()

    expect(restartLocalAgentd).toHaveBeenCalledTimes(1)
  })

  it('should keep the server while a restored chat is not attached yet', async () => {
    chat.tabs = reactive([tab('t1', 'ended')])
    mountRestart()

    await vi.advanceTimersByTimeAsync(SETTLED_MS)
    await flushPromises()

    expect(restartLocalAgentd).not.toHaveBeenCalled()
  })

  it('should leave a chat alone that goes on by itself right after a turn', async () => {
    chat.tabs = reactive([tab('t1', 'working')])
    mountRestart()
    chat.tabs[0]!.status = 'idle'
    await vi.advanceTimersByTimeAsync(1000)
    chat.tabs[0]!.status = 'working'

    await vi.advanceTimersByTimeAsync(PAST_RETRY_MS)

    expect(chat.suspend).not.toHaveBeenCalled()
  })

  it('should wait for a running command and swap once it is done', async () => {
    holdLocalChanges.mockReturnValue(null)
    mountRestart()
    await vi.advanceTimersByTimeAsync(SETTLED_MS)
    expect(chat.suspend).not.toHaveBeenCalled()

    holdLocalChanges.mockReturnValue(release)
    await vi.advanceTimersByTimeAsync(PAST_RETRY_MS)

    expect(restartLocalAgentd).toHaveBeenCalledTimes(1)
  })

  it('should resume the stopped chats when the swap is refused, and wait longer each time', async () => {
    restartLocalAgentd.mockRejectedValue(new Error('chats still run'))
    // Like the real store: the chat is not idle while its Claude comes back.
    chat.wake.mockImplementation(async () => {
      chat.tabs[0]!.status = 'starting'
      setTimeout(() => (chat.tabs[0]!.status = 'idle'), 1000)
    })
    mountRestart()

    await vi.advanceTimersByTimeAsync(SETTLED_MS)

    expect(chat.wake.mock.calls.map(([id]) => id)).toEqual(['t1'])
    expect(release).toHaveBeenCalledTimes(1)
    expect(chat.reattach).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(14 * 1000)
    expect(restartLocalAgentd).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2 * 1000)
    expect(restartLocalAgentd).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(20 * 1000)
    expect(restartLocalAgentd).toHaveBeenCalledTimes(2)
  })

  it('should wait while the history that may hold a loop still loads', async () => {
    chat.tabs[0]!.history = 'loading'
    mountRestart()
    await vi.advanceTimersByTimeAsync(SETTLED_MS)
    expect(chat.suspend).not.toHaveBeenCalled()

    chat.tabs[0]!.history = 'loaded'
    await vi.advanceTimersByTimeAsync(PAST_RETRY_MS)
    expect(restartLocalAgentd).toHaveBeenCalledTimes(1)
  })

  it('should swap only once even if the server still reads as stale', async () => {
    mountRestart()

    await vi.advanceTimersByTimeAsync(PAST_RETRY_MS * 5)

    expect(restartLocalAgentd).toHaveBeenCalledTimes(1)
  })

  it('should leave everything alone while a chat works', async () => {
    chat.tabs = reactive([tab('t1', 'working')])
    mountRestart()

    await vi.advanceTimersByTimeAsync(PAST_RETRY_MS)

    expect(chat.suspend).not.toHaveBeenCalled()
    expect(restartLocalAgentd).not.toHaveBeenCalled()
  })

  it('should keep the chats running while another app has a chat on the server', async () => {
    ask.mockResolvedValue({ type: 'running', id: 1, tabs: ['t1', 'phone'] })
    mountRestart()

    await vi.advanceTimersByTimeAsync(PAST_RETRY_MS)
    await flushPromises()

    expect(chat.suspend).not.toHaveBeenCalled()
    expect(restartLocalAgentd).not.toHaveBeenCalled()
  })

  it('should do nothing while the server is up to date', async () => {
    isStale.value = false
    mountRestart()

    await vi.advanceTimersByTimeAsync(PAST_RETRY_MS)

    expect(ask).not.toHaveBeenCalled()
    expect(restartLocalAgentd).not.toHaveBeenCalled()
  })
})
