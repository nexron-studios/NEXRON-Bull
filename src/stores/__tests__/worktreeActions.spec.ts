import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { newTab } from '@/utils/chatTab'
import { useChatStore } from '../chat'
import { useSessionActionsStore } from '../sessionActions'
import { useWorktreeActionsStore } from '../worktreeActions'

const { toast, ask, send } = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }),
  ask: vi.fn(),
  send: vi.fn(() => Promise.resolve())
}))

vi.mock('vue-sonner', () => ({ toast }))
vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: { ask, send, onEvent: () => () => {}, onReady: () => () => {}, waitFor: vi.fn() }
}))

/** The chat works on a subfolder; removing takes the whole worktree. */
const ROOT_OF_SUBFOLDER = 'C:\\dev\\worktrees\\app-week-view'
const WORKTREE = `${ROOT_OF_SUBFOLDER}\\src`

const worktreeTab = () => ({
  ...newTab({
    id: 't1',
    title: 'Wochenansicht',
    profile: null,
    account: 'office',
    cwd: WORKTREE,
    machine: null,
    sessionId: 's1',
    model: null,
    permissionMode: null,
    isFresh: false
  }),
  status: 'ended' as const
})

describe('useWorktreeActionsStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    i18n.global.locale.value = 'de'
    ask.mockReset()
    send.mockClear()
    toast.success.mockClear()
    toast.error.mockClear()
    toast.info.mockClear()
  })

  it('should merge the chat folder into preview and say how many commits went in', async () => {
    ask.mockResolvedValue({
      type: 'preview_merged',
      id: 1,
      branch: 'feat/week-view',
      outcome: { kind: 'merged', commits: 2 },
      created_preview: false,
      has_uncommitted: true
    })

    await useWorktreeActionsStore().mergeIntoPreview(worktreeTab())

    expect(ask).toHaveBeenCalledWith({ op: 'merge_into_preview', worktree: WORKTREE }, null)
    expect(toast.success).toHaveBeenCalledWith('feat/week-view ist in preview: 2 Commits', {
      description:
        'Im Worktree liegen noch nicht committete Änderungen. Gemergt werden nur Commits.',
      duration: 10_000
    })
  })

  it('should say in German why agentd made no merge', async () => {
    ask.mockResolvedValue({
      type: 'worktree_refused',
      id: 1,
      tab: null,
      kind: 'not_a_worktree',
      message: 'C:\dev\app is the main checkout, not a worktree'
    })

    await useWorktreeActionsStore().mergeIntoPreview(worktreeTab())

    expect(toast.error).toHaveBeenCalledWith('Das ist der Hauptordner, kein Worktree.', {
      description: undefined,
      duration: 10_000
    })
  })

  it('should close the tab once its worktree is gone after the confirmation', async () => {
    ask
      .mockResolvedValueOnce({
        type: 'worktree_removed',
        id: 1,
        outcome: { kind: 'removable', branch: 'feat/week-view' }
      })
      .mockResolvedValueOnce({
        type: 'worktree_removed',
        id: 2,
        outcome: { kind: 'removed', branch: 'feat/week-view' }
      })
    const chat = useChatStore()
    chat.tabs = [worktreeTab()]
    const actions = useSessionActionsStore()

    actions.requestRemoveWorktree(chat.tabs[0], ROOT_OF_SUBFOLDER)
    await actions.confirm()

    expect(ask.mock.calls).toEqual([
      [{ op: 'remove_worktree', worktree: ROOT_OF_SUBFOLDER, dry_run: true }, null],
      [{ op: 'remove_worktree', worktree: ROOT_OF_SUBFOLDER, dry_run: false }, null],
      [{ op: 'close', tab: 't1' }, null]
    ])
    expect(chat.tabs).toEqual([])
    expect(toast.success).toHaveBeenCalledWith(
      'Worktree entfernt, Branch feat/week-view gelöscht.',
      { description: undefined, duration: 10_000 }
    )
  })

  it('should tidy after a restart only what is due on a machine that answers again', () => {
    ask.mockResolvedValue({ type: 'worktree_tidied', id: 1, outcome: { kind: 'not_own' } })
    const worktrees = useWorktreeActionsStore()
    const pendingOf = (id: string, machine: string | null, dueAt: number) => ({
      tab: { id, cwd: WORKTREE, machine, hasOwnWorktree: true },
      title: id,
      dueAt
    })
    worktrees.schedule([
      pendingOf('due', null, 1_000),
      pendingOf('undo-open', null, 9_000),
      pendingOf('server', 'server', 1_000)
    ])

    worktrees.runDueOn([null], 5_000)

    expect(ask.mock.calls).toEqual([
      [{ op: 'tidy_worktree', tab: 'due', cwd: WORKTREE, is_own_folder: true }, null]
    ])
    expect(worktrees.pending.map(({ tab }) => tab.id)).toEqual(['undo-open', 'server'])
  })

  it('should say in German that a closed chat keeps its worktree for unmerged commits', async () => {
    ask.mockResolvedValue({
      type: 'worktree_tidied',
      id: 1,
      outcome: {
        kind: 'kept',
        reason: { kind: 'unmerged', commits: 1, integration: 'origin/main' }
      }
    })
    const worktrees = useWorktreeActionsStore()
    worktrees.schedule([
      {
        tab: { id: 't1', cwd: WORKTREE, machine: null, hasOwnWorktree: true },
        title: 'Wochenansicht',
        dueAt: 0
      }
    ])

    worktrees.run(['t1'])

    await vi.waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        'Der Worktree von „Wochenansicht“ bleibt: 1 Commit ist noch nicht in origin/main.',
        { description: undefined, duration: 10_000 }
      )
    )
    expect(worktrees.pending).toEqual([])
  })

  it('should leave a working chat running when agentd would refuse for uncommitted work', async () => {
    ask.mockResolvedValue({
      type: 'worktree_removed',
      id: 1,
      outcome: { kind: 'uncommitted', files: ['draft.txt'] }
    })
    const chat = useChatStore()
    chat.tabs = [{ ...worktreeTab(), status: 'working' }]
    const actions = useSessionActionsStore()

    actions.requestRemoveWorktree(chat.tabs[0], WORKTREE)
    await actions.confirm()

    expect(chat.tabs.map((tab) => [tab.id, tab.status])).toEqual([['t1', 'working']])
    expect(send).not.toHaveBeenCalled()
    expect(ask).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith(
      'Nicht entfernt: Im Worktree gibt es nicht committete Änderungen.',
      { description: 'Betroffen: draft.txt.', duration: 10_000 }
    )
  })
})
