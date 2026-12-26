import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { AgentdEvent, ChatMessage } from '@/types/agentd.type'
import { useConnectorSetupStore } from '@/stores/connectorSetup'
import { useSavedTabsStore } from '@/stores/savedTabs'
import { AgentdDisconnectedError, agentdService } from '@/api/services/agentd.service'
import { bridgeService } from '@/api/services/bridge.service'
import { useDraftStore } from '@/stores/drafts'
import { useHeldPromptsStore } from '@/stores/heldPrompts'
import { useShellRunsStore } from '@/stores/shellRuns'
import { newTab } from '@/utils/chatTab'
import { useChatStore } from '../chat'

const { ask, send, listeners, runtime, ready } = vi.hoisted(() => ({
  ask: vi.fn(),
  send: vi.fn(() => Promise.resolve()),
  listeners: [] as ((event: AgentdEvent) => void)[],
  /** The app window by default; the browser tests switch it off. */
  runtime: { isDesktopApp: true, isSignedIn: true },
  /** What the transport calls once the app may attach; the tests decide when. */
  ready: [] as ((machines: (string | null)[]) => void)[]
}))

vi.mock('@/lib/platform', () => ({ isDesktopApp: () => runtime.isDesktopApp }))

vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: {
    ask,
    send,
    waitFor: vi.fn(),
    onEvent: (listener: (event: AgentdEvent) => void) => {
      listeners.push(listener)
      return () => {}
    },
    onReady: (listener: (machines: (string | null)[]) => void) => {
      ready.push(listener)
      return () => {}
    }
  }
}))

vi.mock('@/api/services/bridge.service', async () => {
  const { reactive } = await import('vue')
  return {
    bridgeService: {
      state: reactive({ status: 'ready', host: '' }),
      isSignedIn: () => runtime.isSignedIn
    }
  }
})
const setBridge = (status: string) => Object.assign(bridgeService.state, { status })

const LOCAL_LOST =
  'Verbindung zu Claude auf diesem PC getrennt. Claude läuft im Hintergrund weiter, die App verbindet sich neu.'

const liveTab = (id: string, machine: string | null) => ({
  ...newTab({
    id,
    title: id,
    profile: null,
    account: 'office',
    cwd: 'C:\\work',
    machine,
    sessionId: null,
    model: null,
    permissionMode: null,
    isFresh: false
  }),
  status: 'idle' as const
})

const emit = (event: AgentdEvent) => listeners.forEach((listener) => listener(event))

describe('useChatStore: background work', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    listeners.length = 0
  })

  it('should forget the background tasks of a Claude that exited', () => {
    const chat = useChatStore()
    chat.tabs = [
      {
        ...liveTab('t1', null),
        backgroundTasks: {
          active: [{ id: 'a7f', description: '', kind: 'agent' }],
          at: 1,
          agentsSince: null
        }
      }
    ]

    emit({ type: 'exited', tab: 't1', code: 0 })

    expect(chat.tabs[0].backgroundTasks?.active).toEqual([])
  })

  it('should finish the turn and keep the name of the shell it left running', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(9000)
    const chat = useChatStore()
    chat.tabs = [
      { ...liveTab('t1', null), status: 'working', turn: { startedAt: 1, afterUuid: null } }
    ]

    emit({
      type: 'claude',
      tab: 't1',
      event: {
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [
          {
            task_id: 'b3vtm9fpi',
            task_type: 'local_bash',
            description: 'Follow act video generation until done'
          }
        ]
      }
    })
    emit({ type: 'claude', tab: 't1', event: { type: 'result', subtype: 'success' } })

    const [tab] = chat.tabs
    vi.useRealTimers()
    expect([tab.status, tab.finishedAt, tab.backgroundTasks?.active]).toEqual([
      'idle',
      9000,
      [{ id: 'b3vtm9fpi', description: 'Follow act video generation until done', kind: 'shell' }]
    ])
  })
})

describe('useChatStore: lost connection to this computer', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    i18n.global.locale.value = 'de'
    listeners.length = 0
    ask.mockReset()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('should end only the local tabs and tell why', () => {
    const chat = useChatStore()
    chat.tabs = [liveTab('local', null), liveTab('remote', 'nexron-server')]

    emit({ type: 'disconnected', machine: null, connection: 1 })

    expect(chat.tabs.map((tab) => [tab.id, tab.status, tab.notice])).toEqual([
      ['local', 'ended', LOCAL_LOST],
      ['remote', 'idle', null]
    ])
  })

  it('should still close a tab on its machine while the connection is lost', () => {
    const chat = useChatStore()
    chat.tabs = [{ ...liveTab('t1', null), status: 'working' as const }]
    emit({ type: 'disconnected', machine: null, connection: 1 })
    ask.mockClear()

    chat.close('t1')

    expect(ask.mock.calls).toEqual([[{ op: 'close', tab: 't1' }, null]])
  })

  it('should stop Claude where the agentd does not know close yet', async () => {
    ask.mockRejectedValue(new Error('bad request: unknown variant `close`, expected one of …'))
    const chat = useChatStore()
    chat.tabs = [liveTab('t1', 'old-box')]
    send.mockClear()

    chat.close('t1')
    await vi.advanceTimersByTimeAsync(0)

    expect(send.mock.calls).toEqual([[{ op: 'stop', tab: 't1' }, 'old-box']])
  })

  it('should drop a tab another app removed without asking its machine', () => {
    const chat = useChatStore()
    chat.tabs = [liveTab('t1', null), liveTab('t2', null)]
    ask.mockClear()
    send.mockClear()

    emit({ type: 'closed', id: null, tab: 't1' })

    expect([chat.tabs.map((tab) => tab.id), ask.mock.calls, send.mock.calls]).toEqual([
      ['t2'],
      [],
      []
    ])
  })

  it('should ask this computer again which tabs run and clear the notice', async () => {
    ask.mockResolvedValue({ type: 'tabs', id: 1, tabs: [] })
    const chat = useChatStore()
    chat.tabs = [liveTab('local', null)]

    emit({ type: 'disconnected', machine: null, connection: 1 })
    await vi.advanceTimersByTimeAsync(250)

    expect(ask).toHaveBeenCalledWith({ op: 'tabs' }, null)
    expect(chat.tabs[0].notice).toBe(null)
  })

  it('should drop the tabs another app removed while the connection was lost', async () => {
    ask.mockResolvedValue({ type: 'tabs', id: 1, tabs: [], closed: ['gone'] })
    const chat = useChatStore()
    chat.tabs = [liveTab('gone', null), liveTab('kept', null)]

    emit({ type: 'disconnected', machine: null, connection: 1 })
    await vi.advanceTimersByTimeAsync(250)

    expect(chat.tabs.map((tab) => tab.id)).toEqual(['kept'])
  })

  // The service rejects the request and then reports the lost connection: one try, not two.
  it('should try once per round while the machine stays unreachable', async () => {
    ask.mockImplementation(
      () =>
        new Promise((_, reject) =>
          queueMicrotask(() => {
            reject(new AgentdDisconnectedError(null))
            emit({ type: 'disconnected', machine: null, connection: 1 })
          })
        )
    )
    const chat = useChatStore()
    chat.tabs = [liveTab('local', null)]

    emit({ type: 'disconnected', machine: null, connection: 1 })
    // Backoff 250, 500, 1000 ms: three failed tries, then exactly one more waiting.
    await vi.advanceTimersByTimeAsync(250 + 500 + 1000)

    expect(ask).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(1)
  })

  it('should drop the waiting try once the tabs attached another way', async () => {
    ask.mockResolvedValue({ type: 'tabs', id: 1, tabs: [] })
    const chat = useChatStore()
    chat.tabs = [liveTab('local', null)]

    emit({ type: 'disconnected', machine: null, connection: 1 })
    // The app window says once that it may attach; the newest store is this test's.
    ready.at(-1)?.([])
    await vi.advanceTimersByTimeAsync(250)

    expect(ask).toHaveBeenCalledTimes(1)
  })
})

describe('useChatStore: approvals, retries and Ctrl+B', () => {
  const asking = () => ({
    ...liveTab('t1', null),
    status: 'asking' as const,
    permissions: [
      {
        requestId: 'r1',
        toolName: 'Bash',
        input: { command: 'git push' },
        suggestions: []
      }
    ]
  })

  beforeEach(() => {
    setActivePinia(createPinia())
    listeners.length = 0
    send.mockClear()
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('should tell Claude why the user turned a call down', () => {
    const chat = useChatStore()
    chat.tabs = [asking()]

    chat.answer('t1', false, '  Not before the review.  ')

    expect(send).toHaveBeenCalledWith(
      {
        op: 'permission',
        tab: 't1',
        request_id: 'r1',
        decision: {
          behavior: 'deny',
          message:
            'The user denied this tool use and said what to do instead: Not before the review.'
        }
      },
      null
    )
  })

  it('should deny with the plain message when no reason was typed', () => {
    const chat = useChatStore()
    chat.tabs = [asking()]

    chat.answer('t1', false)

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: { behavior: 'deny', message: 'The user denied this tool use.' }
      }),
      null
    )
  })

  it('should drop the approval when the turn ends and answer nothing afterwards', () => {
    const chat = useChatStore()
    chat.tabs = [asking()]
    emit({
      type: 'claude',
      tab: 't1',
      event: { type: 'result', subtype: 'error_during_execution', is_error: true }
    })
    send.mockClear()

    chat.answer('t1', true)

    expect([chat.tabs[0].status, chat.tabs[0].permissions, send.mock.calls]).toEqual([
      'idle',
      [],
      []
    ])
  })

  it('should show a second approval Claude asks for once the first is answered', () => {
    const chat = useChatStore()
    chat.tabs = [asking()]
    emit({
      type: 'claude',
      tab: 't1',
      event: {
        type: 'control_request',
        request_id: 'r2',
        request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'a.txt' } }
      }
    })

    chat.answer('t1', true)
    const afterFirst = [chat.tabs[0].status, chat.tabs[0].permissions.map((ask) => ask.requestId)]
    chat.answer('t1', true)

    expect([afterFirst, chat.tabs[0].status, send.mock.calls]).toEqual([
      ['asking', ['r2']],
      'working',
      [
        [expect.objectContaining({ op: 'permission', request_id: 'r1' }), null],
        [expect.objectContaining({ op: 'permission', request_id: 'r2' }), null]
      ]
    ])
  })

  it('should show a retry Claude Code announced with the time of the next attempt', () => {
    const chat = useChatStore()
    chat.tabs = [{ ...liveTab('t1', null), status: 'working' as const }]

    emit({
      type: 'claude',
      tab: 't1',
      event: {
        type: 'system',
        subtype: 'api_retry',
        attempt: 2,
        max_retries: 10,
        retry_delay_ms: 8000,
        error_status: 529,
        error: 'overloaded'
      }
    })

    expect(chat.tabs[0]?.retry).toEqual({
      attempt: 2,
      maxRetries: 10,
      status: 529,
      reason: 'overloaded',
      retriesAt: 18_000
    })
  })

  it('should send a running call to the background', () => {
    const chat = useChatStore()
    chat.tabs = [liveTab('t1', null)]

    void chat.sendToBackground('t1', 'toolu_7')

    expect(send).toHaveBeenCalledWith({ op: 'background', tab: 't1', tool_use_id: 'toolu_7' }, null)
  })
})

describe('useChatStore: connectors after claude mcp add', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    listeners.length = 0
    ask.mockReset()
  })

  it('should have Claude read its MCP config again, refused while a turn runs', async () => {
    ask.mockResolvedValueOnce({ type: 'control_result', id: 1, tab: 't1', response: {} })
    const chat = useChatStore()
    chat.tabs = [liveTab('t1', null)]

    await chat.reloadMcpConfig('t1')

    expect(ask).toHaveBeenCalledWith(
      { op: 'control', tab: 't1', request: { subtype: 'reload_plugins', refuse_if_busy: true } },
      null,
      70_000
    )
  })

  it('should show the servers mcp_status lists', async () => {
    ask.mockResolvedValueOnce({
      type: 'control_result',
      id: 2,
      tab: 't1',
      response: { mcpServers: [{ name: 'probe', status: 'connected', scope: 'user' }] }
    })
    const chat = useChatStore()
    chat.tabs = [{ ...liveTab('t1', null), connectors: [] }]

    const connectors = await chat.refreshConnectors('t1')

    expect(ask).toHaveBeenCalledWith(
      { op: 'control', tab: 't1', request: { subtype: 'mcp_status' } },
      null,
      70_000
    )
    expect(connectors).toEqual([{ name: 'probe', status: 'connected' }])
    expect(chat.tabs[0].connectors).toEqual([{ name: 'probe', status: 'connected' }])
  })

  it('should keep a list that a turn reported while mcp_status was asked', async () => {
    let answer: (value: unknown) => void = () => {}
    ask.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const chat = useChatStore()
    chat.tabs = [{ ...liveTab('t1', null), connectors: [] }]

    const refreshed = chat.refreshConnectors('t1')
    emit({
      type: 'claude',
      tab: 't1',
      event: {
        type: 'system',
        subtype: 'init',
        mcp_servers: [{ name: 'figma', status: 'connected' }]
      }
    })
    answer({ type: 'control_result', id: 3, tab: 't1', response: { mcpServers: [] } })
    await refreshed

    expect(chat.tabs[0].connectors).toEqual([{ name: 'figma', status: 'connected' }])
  })

  it('should forget the connector setup of a closed tab', () => {
    const chat = useChatStore()
    chat.tabs = [{ ...liveTab('t1', null), status: 'ended' }]
    const setups = useConnectorSetupStore()
    setups.set('t1', 'restart')

    chat.close('t1')

    expect(setups.setups).toEqual({})
  })
})

describe('useChatStore: closing and reopening a session', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    ask.mockReset()
    send.mockClear()
  })

  const session = {
    session_id: 's1',
    profile: 'office',
    account: 'office',
    cwd: 'C:\\work',
    title: 'say ok',
    modified_ms: 0
  }

  it('should reopen a closed session with the mode, model and effort it had', () => {
    const chat = useChatStore()
    chat.resume(session, null)
    const opened = chat.tabs[0]
    chat.tabs = [{ ...opened, model: 'opus', effort: 'xhigh', permissionMode: 'auto' }]

    chat.close(opened.id)
    chat.resume(session, null)

    const { model, effort, permissionMode } = chat.tabs[0]
    expect({ model, effort, permissionMode }).toEqual({
      model: 'opus',
      effort: 'xhigh',
      permissionMode: 'auto'
    })
  })

  it('should keep the settings of the session /clear left behind', () => {
    const chat = useChatStore()
    chat.resume(session, null)
    const opened = chat.tabs[0]
    chat.tabs = [{ ...opened, status: 'idle', effort: 'xhigh', permissionMode: 'auto' }]

    emit({
      type: 'claude',
      tab: opened.id,
      event: { type: 'system', subtype: 'init', session_id: 's1-cleared' }
    })
    chat.close(opened.id)
    chat.resume(session, null)

    const { model, effort, permissionMode } = chat.tabs[0]
    expect({ model, effort, permissionMode }).toEqual({
      model: null,
      effort: 'xhigh',
      permissionMode: 'auto'
    })
  })

  it('should open a session never set in Bull on the account defaults', () => {
    const chat = useChatStore()

    chat.resume({ ...session, session_id: 's2' }, null)

    const { model, effort, permissionMode } = chat.tabs[0]
    expect({ model, effort, permissionMode }).toEqual({
      model: null,
      effort: null,
      permissionMode: null
    })
  })
})

describe('useChatStore: switching the account', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    ask.mockReset()
    send.mockClear()
  })

  const gmail = { label: 'gmail', dir: 'C:/Users/me/.claude-gmail', email: null }

  const stoppedTab = (isFresh: boolean) => ({
    ...newTab({
      id: 't1',
      title: isFresh ? '' : 'say ok',
      profile: 'C:/Users/me/.claude-office',
      account: 'office',
      cwd: 'C:/work',
      machine: null,
      sessionId: 's1',
      model: null,
      permissionMode: null,
      isFresh
    }),
    status: 'ended' as const
  })

  it('should tell agentd that a chat without a first message may have nothing to copy', async () => {
    ask.mockResolvedValue({ type: 'moved', id: 1, session_id: 's1' })
    const chat = useChatStore()
    chat.tabs = [stoppedTab(true)]

    await chat.switchAccount('t1', gmail)

    expect(ask).toHaveBeenCalledWith(
      {
        op: 'move_session',
        from: 'C:/Users/me/.claude-office',
        to: gmail.dir,
        session_id: 's1',
        is_fresh: true
      },
      null
    )
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'start', profile: gmail.dir, resume: 's1', is_fresh: true }),
      null
    )
  })

  it('should list the chat as before the move until Claude runs in the other account', async () => {
    ask.mockResolvedValue({ type: 'moved', id: 1, session_id: 's1' })
    const chat = useChatStore()
    chat.tabs = [{ ...stoppedTab(false), status: 'idle' as const }]

    await chat.switchAccount('t1', gmail)

    expect([chat.tabs[0].status, chat.tabs[0].statusBeforeMove]).toEqual(['starting', 'idle'])
  })

  describe('the turn shown in the panel', () => {
    const prompt = {
      uuid: 'p1',
      role: 'user' as const,
      at: null,
      blocks: [{ type: 'text' as const, text: 'Build it' }]
    }

    it('should keep a turn the move interrupted for the other account', async () => {
      ask.mockResolvedValue({ type: 'moved', id: 1, session_id: 's1' })
      const chat = useChatStore()
      chat.tabs = [{ ...stoppedTab(false), status: 'working' as const, messages: [prompt] }]

      await chat.switchAccount('t1', gmail)

      expect(chat.tabs[0].cutTurn).toEqual({ promptUuid: 'p1', promptsAfter: 0 })
    })

    it('should not hold a finished turn: the next prompt is something new', async () => {
      ask.mockResolvedValue({ type: 'moved', id: 1, session_id: 's1' })
      const chat = useChatStore()
      chat.tabs = [{ ...stoppedTab(false), status: 'idle' as const, messages: [prompt] }]

      await chat.switchAccount('t1', gmail)

      expect(chat.tabs[0].cutTurn).toBe(null)
    })
  })

  it('should start a long chat agentd turned into a new one as that new session', async () => {
    ask.mockResolvedValue({ type: 'moved', id: 1, session_id: 's2' })
    const chat = useChatStore()
    chat.tabs = [stoppedTab(false)]

    await chat.switchAccount('t1', gmail)

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'start', profile: gmail.dir, resume: 's2', is_fresh: true }),
      null
    )
  })

  it('should ignore a second switch while the first one runs', async () => {
    const chat = useChatStore()
    chat.tabs = [{ ...stoppedTab(false), statusBeforeMove: 'idle' as const }]

    await chat.switchAccount('t1', gmail)

    expect(ask).not.toHaveBeenCalled()
  })

  it('should list the chat as it is again when the move fails', async () => {
    ask.mockRejectedValue(new Error('target profile locked'))
    const chat = useChatStore()
    chat.tabs = [stoppedTab(false)]

    await chat.switchAccount('t1', gmail)

    expect([chat.tabs[0].account, chat.tabs[0].statusBeforeMove]).toEqual(['office', null])
  })

  it('should move a chat with messages as one that has a transcript', async () => {
    ask.mockResolvedValue({ type: 'moved', id: 1, session_id: 's1' })
    const chat = useChatStore()
    chat.tabs = [stoppedTab(false)]

    await chat.switchAccount('t1', gmail)

    expect(ask).toHaveBeenCalledWith(
      {
        op: 'move_session',
        from: 'C:/Users/me/.claude-office',
        to: gmail.dir,
        session_id: 's1',
        is_fresh: false
      },
      null
    )
  })
})

describe('useChatStore: in a browser through the bridge', () => {
  const running = {
    tab: 't9',
    session_id: 's9',
    title: 'Fix the cart',
    cwd: 'C:\work\shop',
    profile: null,
    account: 'office',
    model: 'haiku',
    permission_mode: 'default',
    effort: null,
    is_fresh: false
  }

  beforeEach(() => {
    setActivePinia(createPinia())
    listeners.length = 0
    ready.length = 0
    ask.mockReset()
    send.mockClear()
    localStorage.clear()
    runtime.isDesktopApp = false
    runtime.isSignedIn = true
    setBridge('ready')
    ask.mockImplementation(async (message: { op: string }, machine: string | null) => {
      if (message.op === 'tabs') return { type: 'tabs', id: 1, tabs: machine ? [] : [running] }
      return { type: 'history', id: 2, messages: [], has_more: false }
    })
  })

  afterEach(() => {
    runtime.isDesktopApp = true
  })

  it('should wait for the bridge before it attaches anything', async () => {
    useChatStore()
    await Promise.resolve()

    expect(ask).not.toHaveBeenCalled()
  })

  it('should open and attach the tabs another app runs, on every machine the bridge reaches', async () => {
    const chat = useChatStore()

    ready.forEach((attach) => attach([null, 'main-pc']))
    await vi.waitFor(() => expect(send).toHaveBeenCalled())

    expect(ask).toHaveBeenCalledWith({ op: 'tabs' }, null)
    expect(ask).toHaveBeenCalledWith({ op: 'tabs' }, 'main-pc')
    expect(chat.tabs.map((tab) => [tab.id, tab.machine, tab.sessionId, tab.title])).toEqual([
      ['t9', null, 's9', 'Fix the cart']
    ])
    expect(send).toHaveBeenCalledWith(
      {
        op: 'start',
        tab: 't9',
        profile: null,
        cwd: 'C:\work\shop',
        resume: 's9',
        model: 'haiku',
        permission_mode: 'default',
        is_fresh: false,
        effort: null,
        worktree: null
      },
      null
    )
  })

  const said = (uuid: string): ChatMessage => ({
    uuid,
    role: 'assistant',
    at: '2026-12-01T10:00:00Z',
    blocks: [{ type: 'text', text: uuid }]
  })
  const uuids = (chat: ReturnType<typeof useChatStore>) =>
    chat.tabs.map((tab) => tab.messages.map((message) => message.uuid).join(' '))

  /** Answers `tabs`, and every `history` from `pages`, newest first. */
  const answerHistory = (
    pages: Record<string, { uuids: string[]; has_more: boolean }>,
    info = running
  ) =>
    ask.mockImplementation(async (message: { op: string; before?: string | null }) => {
      if (message.op === 'tabs') return { type: 'tabs', id: 1, tabs: [info] }
      const page = pages[message.before ?? 'end']
      return { type: 'history', id: 2, messages: page.uuids.map(said), has_more: page.has_more }
    })

  const attached = async () => {
    const chat = useChatStore()
    ready.forEach((attach) => attach([null]))
    await vi.waitFor(() => expect(chat.tabs[0]?.history).toBe('loaded'))
    return chat
  }

  const reattach = () => {
    emit({ type: 'disconnected', machine: null, connection: 1 })
    ready.forEach((attach) => attach([null]))
  }

  it('should keep the messages on screen while it attaches again', async () => {
    answerHistory({ end: { uuids: ['m1', 'm2'], has_more: false } })
    const chat = await attached()
    let answer = (_page: object) => {}
    ask.mockImplementation((message: { op: string }) =>
      message.op === 'tabs'
        ? Promise.resolve({ type: 'tabs', id: 1, tabs: [running] })
        : new Promise((resolve) => (answer = resolve))
    )

    reattach()
    await vi.waitFor(() => expect(chat.tabs[0].history).toBe('loading'))
    const during = uuids(chat)
    answer({ type: 'history', id: 2, messages: ['m1', 'm2', 'm3'].map(said), has_more: false })
    await vi.waitFor(() => expect(chat.tabs[0].history).toBe('loaded'))

    expect([during, uuids(chat)]).toEqual([['m1 m2'], ['m1 m2 m3']])
  })

  it('should read back until it reaches the shown messages', async () => {
    answerHistory({ end: { uuids: ['m1', 'm2'], has_more: false } })
    const chat = await attached()
    answerHistory({
      end: { uuids: ['m5', 'm6'], has_more: true },
      m5: { uuids: ['m3', 'm4'], has_more: true },
      m3: { uuids: ['m1', 'm2'], has_more: false }
    })

    reattach()
    await vi.waitFor(() => expect(uuids(chat)).toEqual(['m1 m2 m3 m4 m5 m6']))
  })

  it('should keep the messages when the history cannot be read', async () => {
    answerHistory({ end: { uuids: ['m1', 'm2'], has_more: false } })
    const chat = await attached()
    const failed = vi.fn()
    ask.mockImplementation(async (message: { op: string }) => {
      if (message.op === 'tabs') return { type: 'tabs', id: 1, tabs: [running] }
      failed()
      throw new AgentdDisconnectedError(null)
    })

    reattach()
    await vi.waitFor(() => expect(failed).toHaveBeenCalled())
    await vi.waitFor(() => expect(chat.tabs[0].history).toBe('loaded'))

    expect(uuids(chat)).toEqual(['m1 m2'])
  })

  it('should leave no gap when the connection drops again before the history came', async () => {
    answerHistory({ end: { uuids: ['m1', 'm2'], has_more: false } })
    const chat = await attached()
    let fail = (_error: Error) => {}
    ask.mockImplementation((message: { op: string }) =>
      message.op === 'tabs'
        ? Promise.resolve({ type: 'tabs', id: 1, tabs: [running] })
        : new Promise((_resolve, reject) => (fail = reject))
    )
    reattach()
    await vi.waitFor(() => expect(chat.tabs[0].history).toBe('loading'))
    emit({ type: 'message', tab: 't9', message: said('m7') })
    fail(new AgentdDisconnectedError(null))
    await vi.waitFor(() => expect(chat.tabs[0].history).toBe('loaded'))
    answerHistory({
      end: { uuids: ['m6', 'm7'], has_more: true },
      m6: { uuids: ['m4', 'm5'], has_more: true },
      m4: { uuids: ['m2', 'm3'], has_more: true }
    })

    reattach()

    await vi.waitFor(() => expect(uuids(chat)).toEqual(['m1 m2 m3 m4 m5 m6 m7']))
  })

  const putAway = () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    visibility.mockRestore()
  }

  it('should send nothing while the bridge is away and keep the text in the composer', async () => {
    const chat = await attached()
    setBridge('offline')
    send.mockClear()
    useHeldPromptsStore().hold('t9', { text: 'held', images: [] })
    useDraftStore().draftOf('t9').text = 'typed'

    chat.send('t9', 'Yes, do that', [])
    chat.sendCommand('t9', '/compact')
    chat.sendAllHeldNow('t9')

    expect([
      send.mock.calls,
      useDraftStore().draftOf('t9').text,
      useHeldPromptsStore()
        .heldOf('t9')
        .map((prompt) => prompt.text)
    ]).toEqual([[], '/compact\n\nYes, do that\n\ntyped', ['held']])
  })

  it('should drop every chat when the bridge refuses the token, also from the device', async () => {
    answerHistory({ end: { uuids: ['m1', 'm2'], has_more: false } })
    const chat = await attached()

    runtime.isSignedIn = false
    setBridge('rejected')
    await nextTick()
    putAway()

    expect([chat.tabs, localStorage.getItem('bull.bridge.lastKnown')]).toEqual([[], null])
  })

  /** The app was put away with this chat open and starts again. */
  const restarted = async (info = running) => {
    answerHistory({ end: { uuids: ['m1', 'm2'], has_more: false } }, info)
    await attached()
    putAway()
    setActivePinia(createPinia())
    listeners.length = 0
    ready.length = 0
    return useChatStore()
  }

  it('should show the last known chats before the bridge answers', async () => {
    const chat = await restarted()

    expect([chat.tabs[0].title, chat.tabs[0].status, uuids(chat)]).toEqual([
      'Fix the cart',
      'ended',
      ['m1 m2']
    ])
  })

  it('should bring a last known chat up to date once its machine answers', async () => {
    const chat = await restarted()
    answerHistory(
      { end: { uuids: ['m1', 'm2', 'm3'], has_more: false } },
      { ...running, title: 'Fix the cart total' }
    )

    ready.forEach((attach) => attach([null]))
    await vi.waitFor(() => expect(uuids(chat)).toEqual(['m1 m2 m3']))

    expect([chat.tabs[0].title, chat.tabs[0].notice]).toEqual(['Fix the cart total', null])
  })

  it('should keep the title and account of a last known chat its machine does not name', async () => {
    const chat = await restarted()
    ask.mockImplementation(async (message: { op: string }) =>
      message.op === 'tabs'
        ? { type: 'tabs', id: 1, tabs: [{ ...running, title: null, account: null }] }
        : { type: 'history', id: 2, messages: [], has_more: false }
    )

    ready.forEach((attach) => attach([null]))
    await vi.waitFor(() => expect(chat.tabs[0].notice).toBeNull())

    expect([chat.tabs[0].title, chat.tabs[0].account]).toEqual(['Fix the cart', 'office'])
  })

  it.each([
    ['text', { text: 'and the total' }],
    ['a paste', { pastes: [{ id: 'p1', text: 'long' }] }],
    ['an image', { images: [{ id: 'i1' }] }]
  ])('should keep a last known chat that ended while its draft has %s', async (_what, draft) => {
    const chat = await restarted()
    Object.assign(useDraftStore().draftOf('t9'), draft)
    ask.mockImplementation(async (message: { op: string }) =>
      message.op === 'tabs'
        ? { type: 'tabs', id: 1, tabs: [] }
        : { type: 'history', id: 2, messages: [], has_more: false }
    )

    ready.forEach((attach) => attach([null]))
    await vi.waitFor(() => expect(chat.tabs[0]?.notice).toBeNull())

    expect(useDraftStore().draftOf('t9')).toMatchObject(draft)
  })

  /** A last known chat of `main-pc`, which the bridge no longer names. */
  const restartedWithoutPc = async () => {
    const chat = await restarted()
    chat.tabs = chat.tabs.map((tab) => ({ ...tab, machine: 'main-pc' }))
    ask.mockReset()
    ask.mockResolvedValue({ type: 'tabs', id: 1, tabs: [] })
    return chat
  }

  it('should drop a last known chat of a machine the bridge no longer has', async () => {
    const chat = await restartedWithoutPc()

    ready.forEach((attach) => attach([null]))

    expect([chat.tabs, ask.mock.calls]).toEqual([[], [[{ op: 'tabs' }, null]]])
  })

  it('should keep it without asking that machine while its draft has text', async () => {
    const chat = await restartedWithoutPc()
    useDraftStore().draftOf('t9').text = 'and the total'

    ready.forEach((attach) => attach([null]))

    expect([chat.tabs.map((tab) => tab.id), ask.mock.calls]).toEqual([
      ['t9'],
      [[{ op: 'tabs' }, null]]
    ])
  })

  it('should drop a last known chat of another device that no longer runs', async () => {
    const chat = await restarted()
    ask.mockImplementation(async () => ({ type: 'tabs', id: 1, tabs: [] }))

    ready.forEach((attach) => attach([null]))

    await vi.waitFor(() => expect(chat.tabs).toEqual([]))
  })

  /** The app window watching `main-pc`, which runs `tabsThere()`; `null` while it is off. */
  const watchingWindow = (tabsThere: () => (typeof running)[] | null) => {
    runtime.isDesktopApp = true
    ask.mockImplementation(async (message: { op: string }, machine: string | null) => {
      if (message.op !== 'tabs') return { type: 'history', id: 2, messages: [], has_more: false }
      const tabs = machine ? tabsThere() : []
      if (!tabs) throw new AgentdDisconnectedError(machine)
      return { type: 'tabs', id: 1, tabs }
    })
    const chat = useChatStore()
    ready.forEach((attach) => attach([null]))
    chat.watchMachines(['main-pc'])
    return chat
  }
  const placesOf = (chat: ReturnType<typeof useChatStore>) =>
    chat.tabs.map((tab) => [tab.id, tab.machine])
  const asksOnMainPc = () => ask.mock.calls.filter(([, machine]) => machine === 'main-pc').length

  it('should open in the app window the tabs that run on another machine', async () => {
    const chat = watchingWindow(() => [running])

    await vi.waitFor(() => expect(placesOf(chat)).toEqual([['t9', 'main-pc']]))

    expect(useSavedTabsStore().tabs).toEqual([])
  })

  it('should open them once a machine that was off at the start answers', async () => {
    vi.useFakeTimers()
    let tabs: (typeof running)[] | null = null
    const chat = watchingWindow(() => tabs)
    await vi.advanceTimersByTimeAsync(0)
    expect([chat.tabs, asksOnMainPc()]).toEqual([[], 1])

    tabs = [running]
    await vi.advanceTimersByTimeAsync(30_000)

    expect(placesOf(chat)).toEqual([['t9', 'main-pc']])
    vi.useRealTimers()
  })

  it('should give a dropped machine without tabs here time to replace its agentd', async () => {
    vi.useFakeTimers()
    let tabs: (typeof running)[] = []
    const chat = watchingWindow(() => tabs)
    await vi.advanceTimersByTimeAsync(0)
    tabs = [running]

    emit({ type: 'disconnected', machine: 'main-pc', connection: 1 })
    await vi.advanceTimersByTimeAsync(29_000)
    expect(asksOnMainPc()).toBe(1)
    await vi.advanceTimersByTimeAsync(1_000)

    expect(placesOf(chat)).toEqual([['t9', 'main-pc']])
    vi.useRealTimers()
  })

  it('should try a listed machine again whatever its first attach failed with', async () => {
    vi.useFakeTimers()
    let isRefused = true
    const chat = watchingWindow(() => {
      if (isRefused) throw new Error('connection to main-pc is closed')
      return [running]
    })
    await vi.advanceTimersByTimeAsync(0)

    isRefused = false
    await vi.advanceTimersByTimeAsync(30_000)

    expect(placesOf(chat)).toEqual([['t9', 'main-pc']])
    vi.useRealTimers()
  })

  it('should not open a removed tab again while its undo is shown', async () => {
    const chat = watchingWindow(() => [running])
    chat.tabs = [liveTab('t9', 'main-pc')]
    await vi.waitFor(() => expect(asksOnMainPc()).toBeGreaterThan(0))
    await new Promise((resolve) => setTimeout(resolve))
    const [saved] = chat.tabs

    chat.close('t9', false)
    const asksBefore = asksOnMainPc()
    emit({ type: 'started', tab: 'other' } as AgentdEvent)
    await vi.waitFor(() => expect(asksOnMainPc()).toBeGreaterThan(asksBefore))
    await new Promise((resolve) => setTimeout(resolve))
    expect(chat.tabs).toEqual([])

    chat.restoreTabs([{ tab: saved, index: 0 }])
    expect(placesOf(chat)).toEqual([['t9', 'main-pc']])
  })

  it('should not save a chat watched on another machine as the open one', async () => {
    const chat = watchingWindow(() => [running])
    await vi.waitFor(() => expect(placesOf(chat)).toEqual([['t9', 'main-pc']]))

    chat.activeId = 't9'
    await nextTick()

    expect(useSavedTabsStore().activeId).toBeNull()
  })

  it('should keep a watched tab with an unsent prompt when its machine leaves the list', async () => {
    const chat = watchingWindow(() => [running])
    await vi.waitFor(() => expect(placesOf(chat)).toEqual([['t9', 'main-pc']]))
    useHeldPromptsStore().hold('t9', { text: 'held', images: [] })

    chat.watchMachines([])

    expect([chat.isOnlyWatched('t9'), placesOf(chat)]).toEqual([false, [['t9', 'main-pc']]])
  })

  it('should drop watched tabs that ended while their machine was away, unless still needed', async () => {
    let tabs = ['t9', 't10', 't11'].map((tab) => ({ ...running, tab, session_id: `s-${tab}` }))
    const chat = watchingWindow(() => tabs)
    await vi.waitFor(() => expect(chat.tabs.map((tab) => tab.id)).toEqual(['t9', 't10', 't11']))
    chat.activeId = 't9'
    // A `!` command whose output has not gone to Claude yet.
    void useShellRunsStore().start(chat.tabs[2], 'npm test')
    tabs = []

    emit({ type: 'disconnected', machine: 'main-pc', connection: 1 })

    await vi.waitFor(() => expect(chat.tabs.map((tab) => tab.id)).toEqual(['t9', 't11']))
  })

  it('should drop the watched tabs of a machine taken off the list and leave Claude alone', async () => {
    const chat = watchingWindow(() => [running])
    await vi.waitFor(() => expect(placesOf(chat)).toEqual([['t9', 'main-pc']]))
    ask.mockClear()

    chat.watchMachines([])
    emit({ type: 'disconnected', machine: 'main-pc', connection: 1 })

    expect([chat.tabs, ask.mock.calls]).toEqual([[], []])
  })

  it('should not save in the app window a tab another window started', async () => {
    runtime.isDesktopApp = true
    const chat = useChatStore()
    ready.forEach((attach) => attach([null]))
    await vi.waitFor(() => expect(chat.tabs.map((tab) => tab.id)).toEqual(['t9']))
    await Promise.resolve()

    expect(useSavedTabsStore().tabs).toEqual([])
  })

  it('should close everywhere in the app window a tab another window started', async () => {
    runtime.isDesktopApp = true
    const chat = useChatStore()
    ready.forEach((attach) => attach([null]))
    await vi.waitFor(() => expect(chat.tabs.map((tab) => tab.id)).toEqual(['t9']))
    ask.mockClear()

    chat.close('t9')

    expect([chat.tabs, ask.mock.calls]).toEqual([[], [[{ op: 'close', tab: 't9' }, null]]])
  })

  it('should ask once while an attach to the machine is still under way', async () => {
    useChatStore()

    ready.forEach((attach) => attach([null]))
    ready.forEach((attach) => attach([null]))
    await vi.waitFor(() => expect(send).toHaveBeenCalled())

    expect(ask.mock.calls.filter(([message]) => message.op === 'tabs')).toHaveLength(1)
  })

  /** Signed in with nothing running yet; `running` then starts on the local agentd. */
  const attachedEmpty = async () => {
    const chat = useChatStore()
    const later = running
    let isFirst = true
    ask.mockImplementation(async (message: { op: string }, machine: string | null) => {
      if (message.op !== 'tabs') return { type: 'history', id: 2, messages: [], has_more: false }
      const tabs = isFirst || machine ? [] : [later]
      if (!machine) isFirst = false
      return { type: 'tabs', id: 1, tabs }
    })
    ready.forEach((attach) => attach([null, 'main-pc']))
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2))
    // The attach marks the machines once their answers are in.
    await new Promise((resolve) => setTimeout(resolve))
    ask.mockClear()
    return chat
  }

  it('should open a tab another app starts while this one is open', async () => {
    const chat = await attachedEmpty()

    emit({ type: 'started', id: null, tab: 't9', session_id: 's9', working: false })
    await vi.waitFor(() => expect(chat.tabs.map((tab) => tab.id)).toEqual(['t9']))

    expect(ask).toHaveBeenCalledWith({ op: 'tabs' }, null)
  })

  it('should still open the new tab when another machine went away meanwhile', async () => {
    const chat = await attachedEmpty()
    ask.mockImplementation(async (message: { op: string }, machine: string | null) => {
      if (machine) throw new AgentdDisconnectedError(machine)
      if (message.op === 'tabs') return { type: 'tabs', id: 1, tabs: [running] }
      return { type: 'history', id: 2, messages: [], has_more: false }
    })

    emit({ type: 'started', id: null, tab: 't9', session_id: 's9', working: false })

    await vi.waitFor(() => expect(chat.tabs.map((tab) => tab.id)).toEqual(['t9']))
  })

  it('should leave a tab closed here closed, and its Claude to the app that started it', async () => {
    const chat = useChatStore()
    ready.forEach((attach) => attach([null]))
    await vi.waitFor(() => expect(chat.tabs.map((tab) => tab.id)).toEqual(['t9']))
    send.mockClear()

    chat.close('t9')
    ready.forEach((attach) => attach([null]))
    await vi.waitFor(() => expect(ask.mock.calls.filter(([m]) => m.op === 'tabs')).toHaveLength(2))

    expect([chat.tabs, send.mock.calls]).toEqual([[], []])
  })

  it('should open a tab once when two starts of it arrive before the first answer', async () => {
    const chat = await attachedEmpty()

    emit({ type: 'started', id: null, tab: 't9', session_id: 's9', working: false })
    emit({ type: 'started', id: null, tab: 't9', session_id: 's9', working: false })
    await vi.waitFor(() => expect(send).toHaveBeenCalled())

    expect(chat.tabs.map((tab) => tab.id)).toEqual(['t9'])
  })
})

describe('useChatStore: tabs in finish order', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    listeners.length = 0
  })

  const finishedTab = (id: string, finishedAt: number) => ({
    ...liveTab(id, null),
    finishedAt
  })

  it('should line finished chats up newest first, seen or not, and keep a later drag', () => {
    const chat = useChatStore()
    chat.tabs = [finishedTab('a', 1), finishedTab('b', 2), finishedTab('c', 3)]

    chat.markUnseen('b', 2)
    chat.lineUpByFinish('b', 2)
    chat.lineUpByFinish('c', 3)
    const afterFinishing = chat.tabs.map((tab) => tab.id)
    chat.reorder(['a', 'c', 'b'])

    expect([afterFinishing, chat.tabs.map((tab) => tab.id)]).toEqual([
      ['c', 'b', 'a'],
      ['a', 'c', 'b']
    ])
  })

  it('should reorder and move the tabs of one machine around those of the others', () => {
    const chat = useChatStore()
    chat.tabs = [liveTab('a', null), liveTab('x', 'pc'), liveTab('b', null), liveTab('y', 'pc')]

    chat.reorder(['b', 'a'])
    const dragged = chat.tabs.map((tab) => tab.id)
    chat.moveTab('x', 1)

    expect([dragged, chat.tabs.map((tab) => tab.id)]).toEqual([
      ['b', 'x', 'a', 'y'],
      ['b', 'y', 'a', 'x']
    ])
  })

  it('should show another chat of the same machine after closing one, else none', () => {
    ask.mockResolvedValue({ type: 'closed', id: 1, tab: 'x' })
    const chat = useChatStore()
    chat.tabs = [liveTab('x', 'pc'), liveTab('y', 'pc'), liveTab('a', null)]
    chat.activeId = 'x'

    chat.close('x')
    const next = chat.activeId
    chat.close('y')

    expect([next, chat.activeId]).toEqual(['y', null])
  })

  it('should put a chat watched while it finished before an older unseen one', () => {
    const chat = useChatStore()
    chat.tabs = [finishedTab('unseen', 1), finishedTab('watched', 2)]
    chat.markUnseen('unseen', 1)

    chat.lineUpByFinish('watched', 2)

    expect(chat.tabs.map((tab) => tab.id)).toEqual(['watched', 'unseen'])
  })

  it('should leave the order alone when the chat went on before it was lined up', () => {
    const chat = useChatStore()
    chat.tabs = [finishedTab('a', 1), finishedTab('b', 5)]

    chat.lineUpByFinish('b', 2)

    expect(chat.tabs.map((tab) => tab.id)).toEqual(['a', 'b'])
  })

  it('should keep the tab bar number of a chat once it was seen', () => {
    const chat = useChatStore()
    chat.tabs = [finishedTab('a', 1), finishedTab('b', 2)]
    chat.markUnseen('b', 2)

    chat.markSeen('b')

    expect([[...chat.tabFinishRanks], [...chat.finishRanks]]).toEqual([
      [
        ['b', 1],
        ['a', 2]
      ],
      []
    ])
  })
})

describe('useChatStore: suspended for a new agentd', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    listeners.length = 0
    send.mockReset().mockResolvedValue(undefined)
    vi.mocked(agentdService.waitFor).mockReturnValue(new Promise(() => {}))
  })

  const sentOps = () =>
    (send.mock.calls as unknown[][]).map(([line]) => (line as { op: string }).op)

  const emitStarted = () =>
    emit({
      type: 'started',
      id: null,
      tab: 't1',
      session_id: 's1',
      working: false,
      profile: null,
      account: 'office',
      cwd: 'C:\\work'
    })

  it('should send a prompt written while Claude stops once it is back', () => {
    const chat = useChatStore()
    chat.tabs = [liveTab('t1', null)]

    void chat.suspend('t1')
    chat.send('t1', 'Weiter so', [])
    expect(sentOps()).not.toContain('send')

    emit({ type: 'exited', tab: 't1', code: 0 })
    expect(chat.tabs[0]!.pending).toHaveLength(1)
    expect(useDraftStore().draftOf('t1').text).toBe('')

    void chat.wake('t1')
    emitStarted()
    expect(sentOps().slice(-2)).toEqual(['start', 'send'])
  })

  it('should bring back a Claude that exits only after the swap was given up', () => {
    const chat = useChatStore()
    chat.tabs = [liveTab('t1', null)]

    void chat.suspend('t1')
    void chat.wake('t1')
    expect(sentOps()).not.toContain('start')

    emit({ type: 'exited', tab: 't1', code: 0 })
    expect(sentOps()).toContain('start')
  })

  it('should send directly again once a chat is back, however it came back', () => {
    const chat = useChatStore()
    chat.tabs = [liveTab('t1', null)]

    // Given up before Claude exited, and then the connection dropped.
    void chat.suspend('t1')
    void chat.wake('t1')
    emit({ type: 'disconnected', machine: null, connection: 1 })
    emitStarted()
    send.mockClear()

    chat.send('t1', 'Noch da?', [])
    expect(sentOps()).toEqual(['send'])
  })

  it('should stay usable when the stop never went out', async () => {
    const chat = useChatStore()
    chat.tabs = [liveTab('t1', null)]
    send.mockRejectedValueOnce(new Error('pipe closed'))

    await expect(chat.suspend('t1')).rejects.toThrow('pipe closed')
    chat.send('t1', 'Noch da?', [])

    expect(sentOps().at(-1)).toBe('send')
  })

  it('should not bring back a chat the user stopped meanwhile, and give its prompt back', () => {
    const chat = useChatStore()
    chat.tabs = [liveTab('t1', null)]

    void chat.suspend('t1')
    chat.send('t1', 'Weiter so', [])
    emit({ type: 'exited', tab: 't1', code: 0 })
    void chat.stopAndWait('t1')
    void chat.wake('t1')

    expect(sentOps()).not.toContain('start')
    expect(useDraftStore().draftOf('t1').text).toBe('Weiter so')
  })

  it('should not start a suspended chat on the old server for a control request', () => {
    const chat = useChatStore()
    chat.tabs = [liveTab('t1', null)]

    void chat.suspend('t1')
    emit({ type: 'exited', tab: 't1', code: 0 })
    void chat.ensureStarted('t1')

    expect(sentOps()).not.toContain('start')
  })
})
