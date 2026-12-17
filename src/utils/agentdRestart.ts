import type { ChatTabState } from '@/utils/chatTab'

/** What holds a tab's Claude besides its own state: prompts kept back for it or waiting on it. */
export interface TabHolds {
  hasHeld: boolean
  hasQueued: boolean
  /** The phone steers it (Remote Control): stopping Claude would end that session there. */
  isRemote: boolean
}

/**
 * Whether the tab's Claude may be stopped so this computer's agentd server can restart, with
 * nothing lost: the next prompt resumes the session. Not while a turn runs, Claude asks, a
 * background task or a move is under way, or a prompt waits for it (Jonas, 29.11.2026), nor while the phone steers it.
 */
export const isRestartable = (tab: ChatTabState, holds: TabHolds): boolean => {
  if (tab.status === 'ended') return true
  if (tab.status !== 'idle') return false
  if (holds.hasHeld || holds.hasQueued || holds.isRemote) return false
  if (tab.permissions.length || tab.finishHold || tab.pending.length) return false
  if (tab.statusBeforeMove !== null || tab.moveAfterTurn !== null) return false
  if (tab.limit.kind === 'waiting') return false
  return !tab.backgroundTasks?.active.length
}
