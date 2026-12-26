import { defineComponent, reactive } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newTab, type ChatTabState, type TabStatus } from '@/utils/chatTab'
import { useAgentdRestart } from '../useAgentdRestart'

const { chat, ask, hasOpenChange, restartLocalAgentd, isStale } = vi.hoisted(() => ({
  chat: {
    tabs: [] as ChatTabState[],
    hasQueued: vi.fn(),
    stopAndWait: vi.fn(),
    reattach: vi.fn(),
    ensureStarted: vi.fn()
  },
  ask: vi.fn(),
  hasOpenChange: vi.fn(),
  restartLocalAgentd: vi.fn(),
  isStale: { value: true }
}))

vi.mock('@/stores/chat', () => ({ useChatStore: () => chat }))
vi.mock('@/composables/useStaleAgentd', () => ({ useStaleAgentd: () => ({ isStale }) }))
vi.mock('@/api/services/machine.service', () => ({ machineService: { restartLocalAgentd } }))
vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: { ask, hasOpenChange, onEvent: () => () => {} }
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
    chat.stopAndWait.mockReset().mockResolvedValue(undefined)
    chat.reattach.mockReset().mockResolvedValue(undefined)
    ask.mockReset().mockResolvedValue({ type: 'running', id: 1, tabs: ['t1'] })
    chat.ensureStarted.mockReset().mockResolvedValue(undefined)
    hasOpenChange.mockReset().mockReturnValue(false)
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
    expect(chat.stopAndWait).not.toHaveBeenCalled()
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

    expect(chat.stopAndWait.mock.calls).toEqual([['t1']])
    expect(restartLocalAgentd).toHaveBeenCalledTimes(1)
    expect(chat.reattach).toHaveBeenCalledWith(null)
    expect(chat.ensureStarted.mock.calls).toEqual([['t1']])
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

    expect(chat.stopAndWait).not.toHaveBeenCalled()
  })

  it('should wait for a running command and swap once it is done', async () => {
    hasOpenChange.mockReturnValue(true)
    mountRestart()
    await vi.advanceTimersByTimeAsync(SETTLED_MS)
    expect(chat.stopAndWait).not.toHaveBeenCalled()

    hasOpenChange.mockReturnValue(false)
    await vi.advanceTimersByTimeAsync(PAST_RETRY_MS)

    expect(restartLocalAgentd).toHaveBeenCalledTimes(1)
  })

  it('should resume the stopped chats when the swap is refused', async () => {
    restartLocalAgentd.mockRejectedValue(new Error('chats still run'))
    mountRestart()

    await vi.advanceTimersByTimeAsync(SETTLED_MS)

    expect(chat.ensureStarted.mock.calls).toEqual([['t1']])
    expect(chat.reattach).not.toHaveBeenCalled()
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

    expect(chat.stopAndWait).not.toHaveBeenCalled()
    expect(restartLocalAgentd).not.toHaveBeenCalled()
  })

  it('should keep the chats running while another app has a chat on the server', async () => {
    ask.mockResolvedValue({ type: 'running', id: 1, tabs: ['t1', 'phone'] })
    mountRestart()

    await vi.advanceTimersByTimeAsync(PAST_RETRY_MS)
    await flushPromises()

    expect(chat.stopAndWait).not.toHaveBeenCalled()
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
