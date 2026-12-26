import type { ChatTabState } from '@/utils/chatTab'

/** What holds a tab's Claude besides its own state: prompts kept back for it or waiting on it. */
export interface TabHolds {
  hasHeld: boolean
  hasQueued: boolean
}

/**
 * Whether the tab's Claude may be stopped so this computer's agentd server can restart, with
 * nothing lost: the next prompt resumes the session. Not while a turn runs, Claude asks, a
 * background task or a move is under way, or a prompt waits for it (Jonas, 29.11.2026). A chat the
 * phone steers (Remote Control) is stopped like any other (Jonas, 26.12.2026): it held every
 * update back for as long as it was on, and its Claude joins again once it runs.
 */
export const isRestartable = (tab: ChatTabState, holds: TabHolds): boolean => {
  if (tab.status === 'ended') return true
  if (tab.status !== 'idle') return false
  if (holds.hasHeld || holds.hasQueued) return false
  if (tab.permissions.length || tab.finishHold || tab.pending.length) return false
  if (tab.statusBeforeMove !== null || tab.moveAfterTurn !== null) return false
  if (tab.limit.kind === 'waiting') return false
  return !tab.backgroundTasks?.active.length
}

const WAKEUP_TOOL = 'ScheduleWakeup'
/** Claude Code clamps the delay to this range. */
const MIN_WAKEUP_S = 60
const MAX_WAKEUP_S = 3600
/** Claude may wake a little late; past this the loop was ended some other way. */
const WAKEUP_GRACE_MS = 60 * 1000

/**
 * Whether a self-paced loop waits for its next round in this chat. Resuming a session does not
 * bring it back, unlike scheduled tasks (code.claude.com/docs/en/scheduled-tasks).
 */
export const hasPendingWakeup = (tab: Pick<ChatTabState, 'messages'>, now: number): boolean => {
  const calls = tab.messages.flatMap(({ at, blocks }) =>
    blocks.flatMap((block) =>
      block.type === 'tool_use' && block.name === WAKEUP_TOOL ? [{ at, input: block.input }] : []
    )
  )
  const last = calls.at(-1)
  if (!last?.at || last.input.stop === true) return false
  const asked = Number(last.input.delaySeconds) || MAX_WAKEUP_S
  const delayS = Math.min(MAX_WAKEUP_S, Math.max(MIN_WAKEUP_S, asked))
  return now < Date.parse(last.at) + delayS * 1000 + WAKEUP_GRACE_MS
}
