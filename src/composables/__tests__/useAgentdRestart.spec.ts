import { defineComponent, reactive } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newTab, type ChatTabState, type TabStatus } from '@/utils/chatTab'
import { useAgentdRestart } from '../useAgentdRestart'

const { chat, ask, restartLocalAgentd, isStale } = vi.hoisted(() => ({
  chat: {
    tabs: [] as ChatTabState[],
    hasQueued: vi.fn(),
    stopAndWait: vi.fn(),
    reattach: vi.fn()
  },
  ask: vi.fn(),
  restartLocalAgentd: vi.fn(),
  isStale: { value: true }
}))

vi.mock('@/stores/chat', () => ({ useChatStore: () => chat }))
vi.mock('@/composables/useStaleAgentd', () => ({ useStaleAgentd: () => ({ isStale }) }))
vi.mock('@/api/services/machine.service', () => ({ machineService: { restartLocalAgentd } }))
vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: { ask, onEvent: () => () => {} }
}))

/** Past the quiet minute and the next check after it. */
const PAST_QUIET_MS = 80 * 1000
/** The first check after the start. */
const FIRST_CHECK_MS = 15 * 1000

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
    restartLocalAgentd.mockReset().mockResolvedValue(undefined)
  })

  it('should leave the server alone while it is about to shut the Mac down', async () => {
    ask.mockImplementation(async ({ op }: { op: string }) =>
      op === 'power'
        ? { type: 'power', id: 2, is_shutdown_armed: true }
        : { type: 'running', tabs: [] }
    )
    mountRestart()
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS)
    expect(chat.stopAndWait).not.toHaveBeenCalled()
    expect(restartLocalAgentd).not.toHaveBeenCalled()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('should stop the idle chats and swap the server after a quiet minute', async () => {
    chat.tabs = reactive([tab('t1', 'working'), tab('t2', 'ended')])
    mountRestart()
    chat.tabs[0]!.status = 'idle'

    await vi.advanceTimersByTimeAsync(PAST_QUIET_MS)
    await flushPromises()

    expect(chat.stopAndWait.mock.calls).toEqual([['t1']])
    expect(restartLocalAgentd).toHaveBeenCalledTimes(1)
    expect(chat.reattach).toHaveBeenCalledWith(null)
  })

  it('should swap the server at the first check after the app starts with quiet chats', async () => {
    mountRestart()

    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS)
    await flushPromises()

    expect(restartLocalAgentd).toHaveBeenCalledTimes(1)
  })

  it('should keep the server while a restored chat is not attached yet', async () => {
    chat.tabs = reactive([tab('t1', 'ended')])
    mountRestart()

    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS)
    await flushPromises()

    expect(restartLocalAgentd).not.toHaveBeenCalled()
  })

  it('should wait a quiet minute after a chat that worked at the start goes quiet', async () => {
    chat.tabs = reactive([tab('t1', 'working')])
    mountRestart()
    chat.tabs[0]!.status = 'idle'

    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS)
    await flushPromises()

    expect(restartLocalAgentd).not.toHaveBeenCalled()
  })

  it('should leave everything alone while a chat works', async () => {
    chat.tabs = reactive([tab('t1', 'working')])
    mountRestart()

    await vi.advanceTimersByTimeAsync(PAST_QUIET_MS)

    expect(chat.stopAndWait).not.toHaveBeenCalled()
    expect(restartLocalAgentd).not.toHaveBeenCalled()
  })

  it('should keep the chats running while another app has a chat on the server', async () => {
    ask.mockResolvedValue({ type: 'running', id: 1, tabs: ['t1', 'phone'] })
    mountRestart()

    await vi.advanceTimersByTimeAsync(PAST_QUIET_MS)
    await flushPromises()

    expect(chat.stopAndWait).not.toHaveBeenCalled()
    expect(restartLocalAgentd).not.toHaveBeenCalled()
  })

  it('should do nothing while the server is up to date', async () => {
    isStale.value = false
    mountRestart()

    await vi.advanceTimersByTimeAsync(PAST_QUIET_MS)

    expect(ask).not.toHaveBeenCalled()
    expect(restartLocalAgentd).not.toHaveBeenCalled()
  })
})
