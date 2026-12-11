/**
 * Which agentd events are worth a push. agentd sends every event without a request id to every
 * connected app, so one plain `agentd connect` sees all tabs of its machine; this file only reads
 * single lines and keeps no state.
 */

/** Claude needs the user (the first three), a turn ended, or it went wrong. */
export const noticeReasonList = [
  'approval',
  'question',
  'plan',
  'finished',
  'failed',
  'limit'
] as const
export type NoticeReason = (typeof noticeReasonList)[number]

export interface Notice {
  tab: string
  reason: NoticeReason
  /** What went wrong, for `failed` when agentd said it */
  detail: string | null
  /**
   * The same key is the same thing again, never news: an ask by its request id, a limit card that
   * agentd sends again when its queue changes or an app attaches. `null`: every one is new.
   */
  key: string | null
}

/** What a line says besides a notice: a chat's title. */
export interface TitleUpdate {
  tab: string
  title: string
}

const QUESTION_TOOL = 'AskUserQuestion'
const PLAN_TOOL = 'ExitPlanMode'
/** agentd's `DaemonError::NoTab`: a request for a tab that runs no Claude, the asker's own doing. */
const NO_RUNNING_TAB = 'no running tab'

type Fields = Record<string, unknown>

const isRecord = (value: unknown): value is Fields => typeof value === 'object' && value !== null

const textOf = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null

/** One agentd line as an object; anything else (a partial line, not JSON) is no event. */
export const eventOf = (line: string): Fields | null => {
  try {
    const value: unknown = JSON.parse(line)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

const askReasonOf = (toolName: unknown): NoticeReason => {
  if (toolName === QUESTION_TOOL) return 'question'
  if (toolName === PLAN_TOOL) return 'plan'
  return 'approval'
}

/** A raw line of Claude's: a permission ask or the end of a turn. */
const claudeNoticeOf = (tab: string, event: Fields): Notice | null => {
  if (event.type === 'control_request') {
    const request = event.request
    if (!isRecord(request) || request.subtype !== 'can_use_tool') return null
    // agentd sends open asks again to every app when one attaches; the user heard of them.
    if (event.replay === true) return null
    const reason = askReasonOf(request.tool_name)
    return { tab, reason, detail: null, key: `${tab}:ask:${String(event.request_id)}` }
  }
  if (event.type !== 'result') return null
  // An interrupted turn is an error result without text: the user stopped it.
  const detail = textOf(event.result)
  if (event.is_error === true) return detail ? { tab, reason: 'failed', detail, key: null } : null
  return { tab, reason: 'finished', detail: null, key: null }
}

/** A limit card: only the one that parks the chat until a reset or a decision needs the user. */
const limitNoticeOf = (tab: string, state: unknown): Notice | null => {
  if (!isRecord(state) || state.kind !== 'waiting') return null
  const account = isRecord(state.account) ? state.account : {}
  // Sent again when its queue changes or an app attaches; the account and reset stay the same.
  const key = `${tab}:limit:${String(account.label)}:${String(account.resets_at_ms)}:${String(state.reason)}`
  return { tab, reason: 'limit', detail: null, key }
}

/** What happened in a tab that the user should hear about on their phone, if anything. */
export const noticeOf = (event: Fields): Notice | null => {
  const tab = textOf(event.tab)
  if (!tab) return null
  switch (event.type) {
    case 'claude':
      return isRecord(event.event) ? claudeNoticeOf(tab, event.event) : null
    case 'limit':
      return limitNoticeOf(tab, event.state)
    case 'exited':
      // 0 is a stop; `null` a kill (a move that took too long, a refused worktree).
      return typeof event.code === 'number' && event.code !== 0
        ? { tab, reason: 'failed', detail: null, key: null }
        : null
    case 'error': {
      // An answer to a request goes to the app that asked; it shows it there.
      if (event.id !== null && event.id !== undefined) return null
      const detail = textOf(event.message)
      if (!detail || detail.startsWith(NO_RUNNING_TAB)) return null
      return { tab, reason: 'failed', detail, key: null }
    }
    default:
      return null
  }
}

/** A chat's title: Haiku's, sent after a message and again to an app that attaches. */
export const titleUpdateOf = (event: Fields): TitleUpdate | null => {
  const tab = textOf(event.tab)
  const title = textOf(event.title)
  return event.type === 'title' && tab && title ? { tab, title } : null
}

/** The titles in agentd's answer to `tabs`; tabs without one yet are left out. */
export const titlesOfTabs = (event: Fields): TitleUpdate[] | null => {
  if (event.type !== 'tabs' || !Array.isArray(event.tabs)) return null
  return event.tabs.flatMap((info: unknown) => {
    if (!isRecord(info)) return []
    const tab = textOf(info.tab)
    const title = textOf(info.title)
    return tab && title ? [{ tab, title }] : []
  })
}
