import { ref } from 'vue'
import { defineStore } from 'pinia'
import { useStorage } from '@vueuse/core'
import { toast } from '@/lib/toast'
import { agentdService, type Machine } from '@/api/services/agentd.service'
import { handleError, reportAgentdFailure } from '@/lib/error'
import { queryClient } from '@/lib/queryClient'
import { say } from '@/lib/worktreeText'
import { useChatStore } from '@/stores/chat'
import type { ChatTabState } from '@/utils/chatTab'
import { isUnknownOpError } from '@/utils/sessionActions'
import {
  mergeToastOf,
  refusalToastOf,
  removalToastOf,
  tidyToastOf,
  type WorktreeToast
} from '@/utils/worktree'

/** A closed tab whose worktree waits until the close can no longer be undone. */
export interface PendingTidy {
  tab: Pick<ChatTabState, 'id' | 'cwd' | 'machine' | 'hasOwnWorktree'>
  title: string
  /** When the undo is out of reach, in ms since the epoch: a restart tidies what is due. */
  dueAt: number
}

/** A toast stays up long enough to read the clashing files. */
const RESULT_TOAST_MS = 10_000
const PENDING_STORAGE_KEY = 'bull.worktrees.pendingTidies'
const TIDY_OP = 'tidy_worktree'

/**
 * "Merge into preview" and "Remove worktree" for a chat that runs in a linked worktree, and the
 * tidy-up once its tab is closed. The work happens in agentd on the chat's machine, where the
 * repository is.
 */
export const useWorktreeActionsStore = defineStore('worktreeActions', () => {
  /** Tabs whose merge is on its way, so the menu shows it and a second click waits. */
  const mergingTabs = ref(new Set<string>())

  const show = ({ tone, title, notes }: WorktreeToast) => {
    const message = say(title)
    const description = notes.map(say).join(' ') || undefined
    const options = { description, duration: RESULT_TOAST_MS }
    switch (tone) {
      case 'success':
        return void toast.success(message, options)
      case 'info':
        return void toast.info(message, options)
      case 'error':
        return void toast.error(message, options)
      default: {
        const unhandled: never = tone
        throw new Error(`Unhandled toast tone: ${unhandled}`)
      }
    }
  }

  // The main checkout may have moved to `preview`: every bar showing a branch asks again.
  const refreshBranches = (tab: ChatTabState) =>
    void queryClient.invalidateQueries({ queryKey: ['agentd', 'branch', tab.machine] })

  const mergeIntoPreview = async (tab: ChatTabState) => {
    if (mergingTabs.value.has(tab.id)) return
    mergingTabs.value = new Set(mergingTabs.value).add(tab.id)
    try {
      const answer = await agentdService.ask<'preview_merged' | 'worktree_refused'>(
        { op: 'merge_into_preview', worktree: tab.cwd },
        tab.machine
      )
      show(answer.type === 'preview_merged' ? mergeToastOf(answer) : refusalToastOf(answer))
      refreshBranches(tab)
    } catch (error) {
      reportAgentdFailure(error, 'merge_into_preview', tab.machine)
    } finally {
      const rest = new Set(mergingTabs.value)
      rest.delete(tab.id)
      mergingTabs.value = rest
    }
  }

  /** The answer to a removal, shown; true when it went (or, in a dry run, would go) through. */
  const askRemoval = async (tab: ChatTabState, root: string, isDryRun: boolean) => {
    const answer = await agentdService.ask<'worktree_removed' | 'worktree_refused'>(
      { op: 'remove_worktree', worktree: root, dry_run: isDryRun },
      tab.machine
    )
    if (answer.type === 'worktree_refused') {
      show(refusalToastOf(answer))
      return false
    }
    const { outcome } = answer
    if (outcome.kind === 'removable') return true
    show(removalToastOf(outcome))
    return outcome.kind === 'removed'
  }

  /**
   * Removes the worktree whose top folder is `root`. First asks whether that would go through, so
   * a refusal (uncommitted or unmerged work) leaves the chat's turn running; then stops the
   * chat's Claude (agentd refuses while it runs in the folder) and removes. True once it is gone.
   * Failures go to the confirmation.
   */
  const remove = async (tab: ChatTabState, root: string): Promise<boolean> => {
    if (!(await askRemoval(tab, root, true))) return false
    await useChatStore().stopAndWait(tab.id)
    return askRemoval(tab, root, false)
  }

  /** Closed tabs whose worktree is not tidied yet; kept across a restart. */
  const pending = useStorage<PendingTidy[]>(PENDING_STORAGE_KEY, [])

  /**
   * agentd removes the worktree it made for the closed tab, once nothing in it can be lost. A
   * toast speaks only when work keeps it or git fails.
   */
  const tidy = async ({ tab, title }: PendingTidy) => {
    try {
      const answer = await agentdService.ask<'worktree_tidied' | 'worktree_refused'>(
        { op: TIDY_OP, tab: tab.id, cwd: tab.cwd, is_own_folder: tab.hasOwnWorktree },
        tab.machine
      )
      const result =
        answer.type === 'worktree_tidied'
          ? tidyToastOf(answer.outcome, title)
          : refusalToastOf(answer)
      if (result) show(result)
    } catch (error) {
      // An agentd from before `tidy_worktree` leaves the worktree as it always did.
      if (isUnknownOpError(error, TIDY_OP)) console.warn('worktree.tidy_unknown', { tab: tab.id })
      else handleError(error)
    }
  }

  /** Waits for the end of the undo: an undone close needs its folder back. */
  const schedule = (closed: PendingTidy[]) => {
    pending.value = [...pending.value, ...closed]
  }

  /** The tabs came back: their worktrees stay. */
  const cancel = (ids: string[]) => {
    pending.value = pending.value.filter(({ tab }) => !ids.includes(tab.id))
  }

  const runWhere = (isDue: (entry: PendingTidy) => boolean) => {
    const due = pending.value.filter(isDue)
    if (!due.length) return
    pending.value = pending.value.filter((entry) => !isDue(entry))
    for (const entry of due) void tidy(entry)
  }

  /** The undo of these tabs is gone. */
  const run = (ids: string[]) => runWhere(({ tab }) => ids.includes(tab.id))

  /** After a restart or a reconnect: whatever a machine that is back still owes. */
  const runDueOn = (machines: Machine[], now = Date.now()) =>
    runWhere(({ tab, dueAt }) => dueAt <= now && machines.includes(tab.machine))

  return { mergingTabs, pending, mergeIntoPreview, remove, schedule, cancel, run, runDueOn }
})
