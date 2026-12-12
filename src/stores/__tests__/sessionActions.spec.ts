import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { newTab } from '@/utils/chatTab'
import { targetOfTab } from '@/utils/sessionActions'
import { useChatStore } from '../chat'
import { disconnectedNoticeOf } from '../chatAttach'
import { useHiddenSessionsStore } from '../hiddenSessions'
import { useSessionActionsStore } from '../sessionActions'
import { useWatchedTabsStore } from '../watchedTabs'

const { toast, toastSuccess, ask, send } = vi.hoisted(() => ({
  toast: vi.fn(),
  toastSuccess: vi.fn(),
  ask: vi.fn(),
  send: vi.fn(() => Promise.resolve())
}))

vi.mock('vue-sonner', () => ({
  toast: Object.assign(toast, { error: vi.fn(), success: toastSuccess })
}))
vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: { ask, send, onEvent: () => () => {}, onReady: () => () => {}, waitFor: vi.fn() }
}))

const tab = (id: string) =>
  newTab({
    id,
    title: id,
    profile: null,
    account: 'office',
    cwd: 'C:\\work',
    machine: null,
    sessionId: `s-${id}`,
    model: null,
    permissionMode: null,
    isFresh: false
  })

interface UndoToastOptions {
  action: { onClick: () => void }
  onAutoClose: () => void
  onDismiss: () => void
}

const lastToastOptions = () => (toast.mock.calls.at(-1) as [string, UndoToastOptions])[1]

/** Runs the "Rückgängig" of the last toast. */
const undoLastToast = () => lastToastOptions().action.onClick()

const tidyRequests = () =>
  ask.mock.calls
    .map(([request]) => request as { op: string })
    .filter(({ op }) => op === 'tidy_worktree')

const START_LOCALE = i18n.global.locale.value

describe('useSessionActionsStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    toast.mockClear()
    ask.mockReset()
  })

  afterEach(() => {
    i18n.global.locale.value = START_LOCALE
    Reflect.deleteProperty(navigator, 'clipboard')
  })

  it('should ask before a finished chat is removed from its tab', async () => {
    const chat = useChatStore()
    chat.tabs = ['a', 'b'].map(tab)
    const actions = useSessionActionsStore()

    actions.requestRemove(targetOfTab(chat.tabs[0]))
    expect(actions.confirmation?.kind).toBe('remove')
    expect(chat.tabs.map((open) => open.id)).toEqual(['a', 'b'])

    await actions.confirm()
    expect(chat.tabs.map((open) => open.id)).toEqual(['b'])
  })

  it('should ask to stop a working chat removed from its tab', () => {
    const chat = useChatStore()
    chat.tabs = [{ ...tab('a'), status: 'working' }]
    const actions = useSessionActionsStore()

    actions.requestRemove(targetOfTab(chat.tabs[0]))
    expect(actions.confirmation?.kind).toBe('stop_and_remove')
  })

  it('should ask to stop a working chat another app started before removing it', () => {
    const chat = useChatStore()
    chat.tabs = [{ ...tab('a'), status: 'working' }]
    useWatchedTabsStore().markAdopted(['a'])
    const actions = useSessionActionsStore()

    actions.requestRemove(targetOfTab(chat.tabs[0]))

    expect(actions.confirmation?.kind).toBe('stop_and_remove')
  })

  it('should ask to stop a chat whose machine dropped, and leave it out of remove all', () => {
    i18n.global.locale.value = 'en'
    const chat = useChatStore()
    chat.tabs = [{ ...tab('a'), status: 'ended', notice: disconnectedNoticeOf(null) }]
    const actions = useSessionActionsStore()

    actions.removeAll([targetOfTab(chat.tabs[0])])
    actions.requestRemove(targetOfTab(chat.tabs[0]))

    expect([chat.tabs.length, actions.confirmation?.kind]).toEqual([1, 'stop_and_remove'])
  })

  it('should put removed tabs back where they were on undo', async () => {
    const chat = useChatStore()
    chat.tabs = ['a', 'b', 'c', 'd'].map(tab)
    const actions = useSessionActionsStore()

    actions.removeAll([chat.tabs[1], chat.tabs[3], chat.tabs[0]].map(targetOfTab))
    await vi.waitFor(() => expect(toast).toHaveBeenCalled())
    expect(chat.tabs.map((open) => open.id)).toEqual(['c'])

    undoLastToast()
    expect(chat.tabs.map((open) => open.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('should tell the other apps of a removal only once the undo is gone', async () => {
    const chat = useChatStore()
    chat.tabs = [tab('a'), tab('b')]
    const actions = useSessionActionsStore()
    ask.mockClear()

    actions.removeAll([targetOfTab(chat.tabs[0])])
    await vi.waitFor(() => expect(toast).toHaveBeenCalled())
    const closesBefore = ask.mock.calls.filter(([request]) => request.op === 'close')
    lastToastOptions().onAutoClose()
    lastToastOptions().onDismiss()

    expect([closesBefore, ask.mock.calls.filter(([request]) => request.op === 'close')]).toEqual([
      [],
      [[{ op: 'close', tab: 'a' }, null]]
    ])
  })

  it('should not tell the other apps of a removal that was undone', async () => {
    const chat = useChatStore()
    chat.tabs = [tab('a')]
    const actions = useSessionActionsStore()
    ask.mockClear()

    actions.removeAll([targetOfTab(chat.tabs[0])])
    await vi.waitFor(() => expect(toast).toHaveBeenCalled())
    undoLastToast()
    lastToastOptions().onDismiss()

    expect(ask.mock.calls.filter(([request]) => request.op === 'close')).toEqual([])
  })

  it('should list a removed session again on undo', async () => {
    const chat = useChatStore()
    chat.tabs = [tab('a')]
    const actions = useSessionActionsStore()

    actions.removeAll([targetOfTab(chat.tabs[0])])
    await vi.waitFor(() => expect(toast).toHaveBeenCalled())
    const hidden = useHiddenSessionsStore()
    expect(Object.keys(hidden.hidden)).toEqual(['|office:s-a'])

    undoLastToast()
    expect([Object.keys(hidden.hidden), chat.tabs.map((open) => open.id)]).toEqual([[], ['a']])
  })

  it('should hand the closed tabs to agentd to tidy once the undo is gone', async () => {
    ask.mockResolvedValue({
      type: 'worktree_tidied',
      id: 1,
      tab: 'a',
      outcome: { kind: 'not_own' }
    })
    const chat = useChatStore()
    chat.tabs = ['a', 'b'].map(tab)
    const actions = useSessionActionsStore()

    actions.removeAll(chat.tabs.map(targetOfTab))
    await vi.waitFor(() => expect(toast).toHaveBeenCalled())
    expect(tidyRequests()).toEqual([])

    lastToastOptions().onAutoClose()
    lastToastOptions().onDismiss()
    expect(tidyRequests()).toEqual([
      { op: 'tidy_worktree', tab: 'a', cwd: 'C:\\work', is_own_folder: false },
      { op: 'tidy_worktree', tab: 'b', cwd: 'C:\\work', is_own_folder: false }
    ])
  })

  it('should leave the worktrees of undone tabs alone', async () => {
    const chat = useChatStore()
    chat.tabs = [tab('a')]
    const actions = useSessionActionsStore()

    actions.removeAll([targetOfTab(chat.tabs[0])])
    await vi.waitFor(() => expect(toast).toHaveBeenCalled())
    undoLastToast()
    lastToastOptions().onDismiss()

    expect(tidyRequests()).toEqual([])
  })

  it('should copy the full session ID and say so', async () => {
    i18n.global.locale.value = 'de'
    // jsdom is a browser without Tauri: the copy goes through the web clipboard.
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const chat = useChatStore()
    chat.tabs = [tab('a')]

    useSessionActionsStore().act('copy_id', targetOfTab(chat.tabs[0]))

    await vi.waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Kopiert', { id: 'copied' }))
    expect(writeText).toHaveBeenCalledWith('s-a')
  })
})
