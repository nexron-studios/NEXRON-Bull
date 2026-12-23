import type {
  AgentdEvent,
  ChatMessage,
  ClaudeEvent,
  LimitState,
  LiveBlock
} from '@/types/agentd.type'
import type { ApiRetry } from '@/utils/apiRetry'
import { suggestionsOf, type PermissionUpdate } from '@/utils/approval'
import { isAgentMessage, withAgentTitles } from '@/utils/agentMessages'
import { NO_LIVE_BLOCK, withReplay, withStream } from '@/utils/liveStream'
import { isPromptEcho, withoutEchoed } from '@/utils/pendingPrompts'
import { withReportedSettings } from '@/utils/sessionSettings'
import type { LiveSubagents } from '@/utils/subagentActions'
import {
  connectorsOf,
  contextWindowOf,
  withKnownConnectors,
  type AgentNotice,
  type BackgroundTask,
  type BackgroundTasks,
  type Connector
} from '@/utils/tabInsights'

export const tabStatusList = ['starting', 'idle', 'working', 'asking', 'ended'] as const
export type TabStatus = (typeof tabStatusList)[number]

/** A turn in progress, waiting for the user, or Claude still starting: not done yet. */
/**
 * An answer ended while a background agent ran, so the chat is not finished yet. `agents`: Claude
 * has not replied to the last report; `replied`: it has, while the task list still named an agent.
 * `since` is when the held turn started, the row's running time.
 */
export const finishHoldKindList = ['agents', 'replied'] as const
export type FinishHold = { kind: (typeof finishHoldKindList)[number]; since: number }

export const isBusyStatus = (status: TabStatus): boolean =>
  status === 'working' || status === 'asking' || status === 'starting'

const TITLE_CHARS = 48
/** Background agents rarely run more than a handful at once; older notices only cost memory. */
export const MAX_AGENT_NOTICES = 50

/**
 * Where the transcript of a tab stands. A new session starts `loaded`: there is nothing to read.
 * A resumed or restored one starts `none` until the pane asks for it.
 */
export const historyStateList = ['none', 'loading', 'loaded', 'failed'] as const
export type HistoryState = (typeof historyStateList)[number]

export interface RunningTurn {
  /** When it started here (ms), for the elapsed time */
  startedAt: number
  /** The last message before it, so the pane knows whether Claude has replied yet */
  afterUuid: string | null
  /**
   * Claude answers another agent's message (a subagent's report), not the user: the work goes on
   * from the user's last prompt, so its end is no new "finished". Kept in step with the messages
   * by `withTurnClock`; absent until a report started a turn.
   */
  isAgentReply?: boolean
}

/** A turn a limit or an account move cut off, which the next prompt continues. */
export interface CutTurn {
  /** The prompt that opened it */
  promptUuid: string
  /** Prompts that opened a turn after it when it was cut; the next one continues it */
  promptsAfter: number
}

export interface PermissionAsk {
  requestId: string
  toolName: string
  input: Record<string, unknown>
  /** Rules Claude offers to remember with an allow ("always for git push"), maybe none. */
  suggestions: PermissionUpdate[]
}

export interface ChatTabState {
  id: string
  title: string
  /** `CLAUDE_CONFIG_DIR` of the account, `null` for the default profile */
  profile: string | null
  account: string
  cwd: string
  /** SSH host alias the session runs on; `null` is this computer */
  machine: string | null
  sessionId: string | null
  /** Model alias (`opus`, `sonnet`, `haiku`); `null` keeps the profile's default */
  model: string | null
  /** Claude Code permission mode; `null` keeps the profile's default */
  permissionMode: PermissionMode | null
  /** Effort level (`low` … `max`); `null` keeps the profile's default */
  effort: string | null
  status: TabStatus
  /**
   * While the chat moves to another account, the status it had before; lists show that one, so
   * the row stays where it was while Claude stops and starts again. `null` otherwise.
   */
  statusBeforeMove: TabStatus | null
  messages: ChatMessage[]
  /** What Claude is streaming right now, before its message is complete */
  live: LiveBlock
  /** The turn Claude is working on; `null` while idle */
  turn: RunningTurn | null
  /** When the last turn ended here (ms); `null` until one did in this run of the app */
  finishedAt: number | null
  /** Why an answered chat is not finished yet; `null` when nothing holds it. Live only. */
  finishHold: FinishHold | null
  /**
   * The turn a limit or an account move cut off, in this run of the app. The prompt after the cut
   * (agentd's "go on", or the user's) continues it, so the panel keeps listing its subagents and
   * "Offen" instead of starting over. "Aktivität" shows what runs now and
   * follows the continuation. `null` without a cut.
   */
  cutTurn: CutTurn | null
  /**
   * When the last turn ended while nobody looked at this chat; `null` once it was seen or a new
   * turn started. Gives the tab its place in the finish order.
   */
  unseenAt: number | null
  /**
   * Prompts sent but not yet echoed by Claude, shown after `messages` meanwhile. Claude echoes a
   * prompt only once it takes it up, often seconds later or just before its answer.
   */
  pending: ChatMessage[]
  /**
   * No prompt of this session came back from Claude yet. Claude writes the transcript with the
   * first one, so until then a missing transcript is an empty chat, not a lost one.
   */
  isFresh: boolean
  /**
   * Claude's first start makes this chat its own worktree of the repository `cwd` is in, named
   * after the first prompt; `started` then names the worktree as `cwd`.
   */
  isWorktreePlanned: boolean
  /** `cwd` is the worktree agentd made for this tab: closing the tab may remove it, empty or not */
  hasOwnWorktree: boolean
  /** The user muted this chat: it never notifies */
  isMuted: boolean
  history: HistoryState
  /**
   * Claude's open approvals, oldest first. It can ask again while one is open (parallel tool
   * calls); the card shows the first (`askOf`), each answer takes only its own.
   */
  permissions: PermissionAsk[]
  /** Last error or limit message, shown above the composer */
  notice: string | null
  hasMore: boolean
  /** MCP servers of the session, from Claude's `system/init`; `null` until it reported them once */
  connectors: Connector[] | null
  /**
   * Context window Claude last reported, with a result or the context report; saved, because a
   * reopened tab has no result yet and a guessed window would make the ring wrong
   */
  contextWindow: number | null
  /** Background agents that finished while the app listened */
  agentNotices: AgentNotice[]
  /** The tool calls of each subagent as they arrived, by its Agent call id; live only */
  liveSubagents: LiveSubagents
  /** Background tasks the stream last listed as running; live only, `null` until the first list */
  backgroundTasks: BackgroundTasks | null
  /** agentd's limit card for this chat; agentd sends it again on attach, so it is not saved */
  limit: LimitState
  /** The account (profile folder) to move to once the running turn ends, as suggested at 90 % */
  moveAfterTurn: string | null
  /** Claude Code waits to ask Anthropic again after an API error; `null` once it goes on */
  retry: ApiRetry | null
  /** The API call Claude is streaming and how many characters of it came so far; live only */
  streamUsage: StreamUsage
  /**
   * Final output tokens per API message id, from the end of each streamed call. The messages
   * themselves carry the count from the call's start until the transcript is read again.
   */
  outputs: Readonly<Record<string, number>>
}

export interface StreamUsage {
  messageId: string | null
  chars: number
}

const NO_STREAM: StreamUsage = { messageId: null, chars: 0 }

export const modelList = ['opus', 'sonnet', 'haiku'] as const
/** The modes Bull offers, in the order Shift+Tab walks them in Claude Code's terminal. */
export const permissionModeList = ['default', 'acceptEdits', 'plan', 'auto'] as const
export type OfferedMode = (typeof permissionModeList)[number]
/** Modes an account can set that Claude then reports; Bull shows them but never offers them. */
export const otherPermissionModeList = ['bypassPermissions', 'dontAsk'] as const
export type PermissionMode = OfferedMode | (typeof otherPermissionModeList)[number]

/** What reopens a tab after a restart; everything else comes back from the transcript. */
export type SavedTab = SavedTabFields &
  // Optional: tabs saved before muting, effort, the window or worktrees existed have none of these.
  Partial<
    Pick<
      ChatTabState,
      'isMuted' | 'effort' | 'contextWindow' | 'isWorktreePlanned' | 'hasOwnWorktree'
    >
  >

type SavedTabFields = Pick<
  ChatTabState,
  | 'id'
  | 'title'
  | 'profile'
  | 'account'
  | 'cwd'
  | 'machine'
  | 'sessionId'
  | 'model'
  | 'permissionMode'
  | 'isFresh'
> &
  // Optional: a new tab has finished nothing, and tabs saved before the finish order lack it.
  Partial<Pick<ChatTabState, 'unseenAt'>>

export const savedTabOf = ({
  id,
  title,
  isMuted,
  profile,
  account,
  cwd,
  machine,
  sessionId,
  model,
  permissionMode,
  effort,
  isFresh,
  unseenAt,
  contextWindow,
  isWorktreePlanned,
  hasOwnWorktree
}: ChatTabState): SavedTab => ({
  id,
  title,
  isMuted,
  profile,
  account,
  cwd,
  machine,
  sessionId,
  model,
  permissionMode,
  effort,
  isFresh,
  unseenAt,
  contextWindow,
  isWorktreePlanned,
  hasOwnWorktree
})

/** A saved window is divided by; anything but a positive number counts as unknown. */
const isWindowSize = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

export const newTab = (fields: SavedTab): ChatTabState => ({
  ...fields,
  isMuted: fields.isMuted ?? false,
  // Tabs saved before machine, model and mode existed have none of these fields.
  machine: fields.machine ?? null,
  model: fields.model ?? null,
  permissionMode: fields.permissionMode ?? null,
  effort: fields.effort ?? null,
  // Saved before the flag existed: only a tab whose prompt came back has a title.
  isFresh: fields.isFresh ?? !fields.title,
  unseenAt: fields.unseenAt ?? null,
  isWorktreePlanned: fields.isWorktreePlanned ?? false,
  hasOwnWorktree: fields.hasOwnWorktree ?? false,
  // A chat waiting for its worktree starts Claude only with its first prompt.
  status: fields.sessionId || fields.isWorktreePlanned ? 'ended' : 'starting',
  statusBeforeMove: null,
  messages: [],
  live: NO_LIVE_BLOCK,
  turn: null,
  finishedAt: null,
  finishHold: null,
  cutTurn: null,
  pending: [],
  history: fields.sessionId ? 'none' : 'loaded',
  permissions: [],
  notice: null,
  hasMore: false,
  connectors: null,
  contextWindow: isWindowSize(fields.contextWindow) ? fields.contextWindow : null,
  agentNotices: [],
  liveSubagents: {},
  backgroundTasks: null,
  limit: { kind: 'none' },
  moveAfterTurn: null,
  retry: null,
  streamUsage: NO_STREAM,
  outputs: {}
})

const firstText = (message: ChatMessage): string | undefined =>
  message.blocks.find((block) => block.type === 'text')?.text

/** The messages of the running turn, after the one that was last when it started. */
export const turnMessagesOf = (tab: Pick<ChatTabState, 'messages' | 'turn'>): ChatMessage[] => {
  if (!tab.turn) return []
  const start = tab.messages.findIndex((message) => message.uuid === tab.turn?.afterUuid)
  return tab.messages.slice(start + 1)
}

/** A prompt that opened a turn; one typed while Claude worked joined the running one instead. */
export const isOpeningPrompt = (message: ChatMessage): boolean =>
  isPromptEcho(message) && !message.is_mid_turn

/** Prompts that opened a turn after the message at `index`, those not echoed yet included. */
export const openingPromptsAfter = (
  tab: Pick<ChatTabState, 'messages' | 'pending'>,
  index: number
): number =>
  tab.messages.filter((message, at) => at > index && isOpeningPrompt(message)).length +
  tab.pending.filter((prompt) => !prompt.is_mid_turn).length

/**
 * A limit or an account move cut the shown turn off. A second cut before the turn went on in
 * earnest (Claude hit the limit again while continuing) keeps the turn of the first.
 */
export const withTurnCut = (tab: ChatTabState): ChatTabState => {
  const known = tab.cutTurn
  const knownStart = known ? tab.messages.findIndex((m) => m.uuid === known.promptUuid) : -1
  if (known && knownStart >= 0) {
    const promptsAfter = openingPromptsAfter(tab, knownStart)
    if (promptsAfter <= known.promptsAfter + 1)
      return { ...tab, cutTurn: { ...known, promptsAfter } }
  }
  const start = tab.messages.findLastIndex(isOpeningPrompt)
  const prompt = tab.messages[start]
  if (!prompt) return tab
  return {
    ...tab,
    cutTurn: { promptUuid: prompt.uuid, promptsAfter: openingPromptsAfter(tab, start) }
  }
}

/** Claude has written, thought or called a tool in the running turn. */
export const hasRepliedThisTurn = (tab: ChatTabState): boolean =>
  turnMessagesOf(tab).some((known) => known.role === 'assistant')

/** The tab once the block Claude streamed is finished, reply or reasoning; unchanged when none was. */
const withoutLive = (tab: ChatTabState): ChatTabState =>
  tab.live.kind === 'none' ? tab : { ...tab, live: NO_LIVE_BLOCK }

const withMessage = (tab: ChatTabState, received: ChatMessage): ChatTabState => {
  const isAnswer = received.role === 'assistant'
  // On reattach the transcript can hold a block before its live message arrives; the block is
  // finished all the same, so its replayed live text must not stay as a second copy.
  if (tab.messages.some((known) => known.uuid === received.uuid)) {
    return isAnswer ? withoutLive(tab) : tab
  }
  const isPrompt = isPromptEcho(received)
  const isFromAgent = isAgentMessage(received)
  // A prompt that arrives after Claude already answered in this turn was typed while it worked;
  // an agent's message then joins the turn the same way.
  const joined =
    (isPrompt || isFromAgent) && hasRepliedThisTurn(tab)
      ? { ...received, is_mid_turn: true }
      : received
  // The Agent call that names the subagent came before its report.
  const message = isFromAgent
    ? (withAgentTitles([...tab.messages, joined]).at(-1) ?? joined)
    : joined
  const prompt = isPrompt ? firstText(message) : undefined
  const added = {
    ...tab,
    messages: [...tab.messages, message],
    pending: withoutEchoed(tab.pending, message),
    isFresh: tab.isFresh && !isPrompt,
    title: tab.title || (prompt ?? '').slice(0, TITLE_CHARS)
  }
  return isAnswer ? withoutLive(added) : added
}

const sessionIdOfInit = (event: ClaudeEvent): string | null =>
  event.subtype === 'init' && !event.parent_tool_use_id && typeof event.session_id === 'string'
    ? event.session_id
    : null

/** The chat of a tab as it is right after `/clear`: nothing said yet, same folder and account. */
const withEmptyChat = (tab: ChatTabState): ChatTabState => ({
  ...tab,
  title: '',
  messages: [],
  live: NO_LIVE_BLOCK,
  permissions: [],
  notice: null,
  hasMore: false,
  history: 'loaded',
  finishedAt: null,
  finishHold: null,
  cutTurn: null,
  unseenAt: null,
  contextWindow: null,
  agentNotices: [],
  liveSubagents: {},
  backgroundTasks: null,
  limit: { kind: 'none' },
  moveAfterTurn: null,
  retry: null,
  streamUsage: NO_STREAM,
  outputs: {}
})

/**
 * Clears a tab whose Claude is not running: a new session under a new id in the same tab, as
 * `/clear` would start. The old transcript stays on disk.
 */
export const withNewSession = (tab: ChatTabState, sessionId: string): ChatTabState => ({
  ...withEmptyChat(tab),
  sessionId,
  isFresh: true
})

const withClaude = (tab: ChatTabState, event: ClaudeEvent): ChatTabState => {
  switch (event.type) {
    case 'system': {
      const reported = connectorsOf(event)
      const connectors = reported && withKnownConnectors(tab.connectors, reported)
      const withConnectors = withReportedSettings(connectors ? { ...tab, connectors } : tab, event)
      // After `/clear` Claude goes on under a new session id; resuming must find that one.
      const sessionId = sessionIdOfInit(event)
      return sessionId && sessionId !== tab.sessionId
        ? { ...withConnectors, sessionId }
        : withConnectors
    }
    case 'conversation_reset':
      // Claude wrote `/clear` into the new transcript already; a reload finds it there.
      return { ...withEmptyChat(tab), isFresh: false }
    case 'stream_event':
      // A subagent streams too; its text belongs inside its Agent call, not in the reply.
      return event.parent_tool_use_id ? tab : withStream(tab, event.event as ClaudeEvent)
    case 'control_request': {
      const request = event.request as {
        subtype?: string
        tool_name?: string
        input?: Record<string, unknown>
        permission_suggestions?: unknown
      }
      if (request.subtype !== 'can_use_tool') return tab
      const requestId = String(event.request_id)
      // agentd replays the open asks to an app that attaches again.
      if (tab.permissions.some((ask) => ask.requestId === requestId)) return tab
      const permission = {
        requestId,
        toolName: request.tool_name ?? '',
        input: request.input ?? {},
        suggestions: suggestionsOf(request.permission_suggestions)
      }
      return { ...tab, permissions: [...tab.permissions, permission], status: 'asking' }
    }
    case 'result': {
      // An interrupted turn is an error result without text; only real messages become notices.
      const text = typeof event.result === 'string' ? event.result : ''
      return {
        ...tab,
        status: 'idle',
        live: NO_LIVE_BLOCK,
        // A turn that ended (a stop during an approval) leaves no ask open; agentd drops them too.
        permissions: [],
        notice: event.is_error && text ? text : null,
        retry: null,
        contextWindow: contextWindowOf(event) ?? tab.contextWindow
      }
    }
    default:
      return tab
  }
}

/**
 * A message without a timestamp gets the time it arrived here, so live thinking shows a
 * duration like the transcript does after a reload.
 */
export const stampArrival = (event: AgentdEvent, now: number): AgentdEvent =>
  event.type === 'message' && !event.message.at
    ? { ...event, message: { ...event.message, at: new Date(now).toISOString() } }
    : event

/**
 * The account a start reports, when a limit moved the chat while the app was away. Only on a real
 * change: the default profile is `null` here but a folder in agentd's report.
 */
const movedAccountOf = (
  tab: ChatTabState,
  event: Extract<AgentdEvent, { type: 'started' }>
): Pick<ChatTabState, 'profile' | 'account'> =>
  event.profile && event.account && event.account !== tab.account
    ? { profile: event.profile, account: event.account }
    : { profile: tab.profile, account: tab.account }

/**
 * The background agents or shells Claude still runs. The stream's task list
 * (`background_tasks_changed`) names them; an exited Claude runs none.
 */
export const backgroundWorkOf = (
  tab: Pick<ChatTabState, 'status' | 'backgroundTasks'>
): BackgroundTask[] => (tab.status === 'ended' ? [] : (tab.backgroundTasks?.active ?? []))

/** The background agents Claude still runs; each ends with a report that Claude answers. */
export const backgroundAgentsOf = (
  tab: Pick<ChatTabState, 'status' | 'backgroundTasks'>
): BackgroundTask[] => backgroundWorkOf(tab).filter((task) => task.kind === 'agent')

/** The approval the chat shows now: Claude's oldest open ask, `null` when it asks nothing. */
export const askOf = (tab: Pick<ChatTabState, 'permissions'>): PermissionAsk | null =>
  tab.permissions[0] ?? null

/**
 * The ask `requestId` was answered, here or in another app: the next one shows, or Claude goes
 * on. A tab that no longer asks (its turn ended meanwhile) keeps its status.
 */
export const withoutAsk = (tab: ChatTabState, requestId: string): ChatTabState => {
  const permissions = tab.permissions.filter((ask) => ask.requestId !== requestId)
  if (permissions.length === tab.permissions.length) return tab
  const isDone = tab.status === 'asking' && !permissions.length
  return { ...tab, permissions, status: isDone ? 'working' : tab.status }
}

// agentd's `DaemonError::NoTab`: it runs no Claude for the tab.
const NO_RUNNING_TAB = 'no running tab'

/**
 * agentd refused a request for the tab because Claude does not run there: its start failed (an
 * error while starting is the start's), or agentd has no Claude for it (a send after the server
 * was swapped). Only requests sent without an id count (start, send, stop, …): one with an id,
 * like `clear`, answers its own caller and says nothing about what was sent.
 */
export const isRefusal = (
  tab: Pick<ChatTabState, 'status'>,
  event: Extract<AgentdEvent, { type: 'error' }>
): boolean => {
  if (event.id !== null) return false
  return tab.status === 'starting' || event.message === `${NO_RUNNING_TAB} ${event.tab}`
}

/** The tab after one agentd event that belongs to it. */
export const applyEvent = (tab: ChatTabState, event: AgentdEvent): ChatTabState => {
  switch (event.type) {
    case 'started':
      return {
        ...tab,
        ...movedAccountOf(tab, event),
        sessionId: event.session_id,
        cwd: event.cwd ?? tab.cwd,
        // The first start of a planned worktree runs in the folder agentd just made for this tab.
        hasOwnWorktree: tab.hasOwnWorktree || tab.isWorktreePlanned,
        isWorktreePlanned: false,
        status: event.working ? 'working' : 'idle',
        statusBeforeMove: null,
        notice: null,
        // A new Claude starts without a limit in agentd, which replays a card it still has right
        // after `started`. A card kept from before would outlive a switch to another account.
        limit: { kind: 'none' }
      }
    case 'message':
      return withMessage(tab, event.message)
    // A title asked for before `/clear` names the old session; the new one starts untitled.
    case 'title':
      return event.session_id === tab.sessionId ? { ...tab, title: event.title } : tab
    case 'claude':
      return withClaude(tab, event.event)
    case 'stream_replay':
      return withReplay(tab, event)
    case 'exited':
      return {
        ...tab,
        status: 'ended',
        // The stop before a move ends the old Claude; the new one exiting before it started ends it.
        statusBeforeMove: tab.status === 'starting' ? null : tab.statusBeforeMove,
        live: NO_LIVE_BLOCK,
        permissions: [],
        retry: null
      }
    // Not in a worktree then: the next start goes to the folder itself, the notice says so.
    case 'worktree_refused':
      return { ...tab, status: 'ended', isWorktreePlanned: false, notice: event.message }
    case 'permission_resolved':
      // Decided in another app (the phone, the desktop): the card here goes, Claude goes on.
      return withoutAsk(tab, event.request_id)
    case 'error': {
      // Claude never ran (a failed start) or is gone: the next prompt starts it again.
      const isEnded = isRefusal(tab, event)
      return {
        ...(isEnded ? { ...tab, live: NO_LIVE_BLOCK, permissions: [], retry: null } : tab),
        notice: event.message,
        status: isEnded ? 'ended' : tab.status,
        statusBeforeMove: isEnded ? null : tab.statusBeforeMove
      }
    }
    default:
      return tab
  }
}

/**
 * Notes background agents that finished. Kept for this run only (`savedTabOf` leaves them out)
 * and capped: the panel needs the newest few, a long session would otherwise collect hundreds.
 */
export const withAgentNotices = (tab: ChatTabState, notices: AgentNotice[]): ChatTabState =>
  notices.length
    ? { ...tab, agentNotices: [...tab.agentNotices, ...notices].slice(-MAX_AGENT_NOTICES) }
    : tab

/** The background tasks the stream just listed as running. */
export const withBackgroundTasks = (
  tab: ChatTabState,
  tasks: Omit<BackgroundTasks, 'at' | 'agentsSince'>,
  now: number
): ChatTabState => {
  const hasAgents = tasks.active.some((task) => task.kind === 'agent')
  const agentsSince = hasAgents ? (tab.backgroundTasks?.agentsSince ?? now) : null
  const listed = { ...tab, backgroundTasks: { ...tasks, at: now, agentsSince } }
  // Claude already replied while the list still named the agent: the list's catch-up finishes.
  const isReplyDone =
    tab.finishHold?.kind === 'replied' && !hasAgents && tab.status === 'idle' && !tab.turn
  return isReplyDone ? { ...listed, finishedAt: now, finishHold: null } : listed
}

/** A sent prompt shows at once; `withMessage` swaps in Claude's echo. */
export const withPendingPrompt = (tab: ChatTabState, prompt: ChatMessage): ChatTabState => ({
  ...tab,
  pending: [...tab.pending, prompt]
})

/** Takes back prompts that will not reach Claude, all of them without `uuids`. */
export const withoutPending = (tab: ChatTabState, uuids?: ReadonlySet<string>): ChatTabState => ({
  ...tab,
  pending: uuids ? tab.pending.filter((prompt) => !uuids.has(prompt.uuid)) : []
})

/** Older messages from the transcript go in front of what is already shown. */
export const withHistory = (
  tab: ChatTabState,
  older: ChatMessage[],
  hasMore: boolean
): ChatTabState => {
  const known = new Set(tab.messages.map((message) => message.uuid))
  return {
    ...tab,
    messages: withAgentTitles([...older.filter((m) => !known.has(m.uuid)), ...tab.messages]),
    hasMore
  }
}

/**
 * The newest page of the transcript after a lost connection, swapped in under what is on screen.
 * `shown` are the messages from before: the transcript is right about those it covers (a prompt the
 * app settled itself has another uuid there), older ones stay, and what arrived since goes behind.
 * A page that does not reach back to them replaces them, so the chat never has a gap.
 */
export const withFreshHistory = (
  tab: ChatTabState,
  page: ChatMessage[],
  hasMore: boolean,
  shown: ReadonlySet<string>
): ChatTabState => {
  if (!page.length) return tab
  const indexInPage = new Map(page.map((message, index) => [message.uuid, index]))
  // One that arrived since says nothing about the gap before it.
  const overlap = tab.messages.findIndex(({ uuid }) => shown.has(uuid) && indexInPage.has(uuid))
  // The page may start a few messages before the first known one: those stand here under other ids.
  const start = overlap < 0 ? 0 : overlap - (indexInPage.get(tab.messages[overlap].uuid) ?? 0)
  const older = tab.messages.slice(0, Math.max(0, start))
  const lastShown = tab.messages.findLastIndex(({ uuid }) => shown.has(uuid))
  const arrived = tab.messages.slice(lastShown + 1).filter(({ uuid }) => !indexInPage.has(uuid))
  return {
    ...tab,
    messages: withAgentTitles([...older, ...page, ...arrived]),
    hasMore: older.length ? tab.hasMore : hasMore
  }
}

/**
 * Starts the elapsed-time clock when a turn begins; once Claude is done it clears the clock and,
 * if Claude answered, notes when the turn ended.
 */
export const withTurnClock = (tab: ChatTabState, now: number): ChatTabState => {
  const isBusy = tab.status === 'working' || tab.status === 'asking'
  if (!isBusy && !tab.turn) return tab
  if (isBusy && tab.turn) return withAgentReplyNoted(tab, tab.turn)
  if (isBusy) {
    const turn = { startedAt: now, afterUuid: tab.messages.at(-1)?.uuid ?? null }
    // Claude took up a subagent's report on its own: the last answer is still news.
    if (isAgentReplyOf(tab, turn)) return { ...tab, turn: { ...turn, isAgentReply: true } }
    // A new turn makes the last answer old news: the tab leaves the finish order.
    return { ...tab, turn, unseenAt: null, finishHold: null }
  }
  return { ...withTurnEnd(tab, now), turn: null }
}

/**
 * True when an event left everything the turn clock looks at as it was, like a streamed token:
 * the clock already noted that state, and noting it again walks every message for nothing.
 */
export const hasSameTurnInputs = (before: ChatTabState, after: ChatTabState): boolean =>
  before.status === after.status &&
  before.turn === after.turn &&
  before.messages === after.messages &&
  before.pending === after.pending

/**
 * A turn that ends well finishes the chat; a crash, an exit or an error result mid-turn does not.
 * A background agent still running holds the finish: the chat stays under "running" until a turn
 * ends with no agent left, usually Claude's reply to the last report (Jonas, 25.11.2026). Shells
 * do not hold it, since some never end and the row says what still runs. Claude's reply to a
 * report finishes the chat again once nothing is left running, since that reply carries the
 * result the user waited for; a reply while shells still run is only a step on the way, unless
 * an agent held the finish for it.
 */
const withTurnEnd = (tab: ChatTabState, now: number): ChatTabState => {
  const hasAgents = backgroundAgentsOf(tab).length > 0
  // Nothing to finish; with no agent left nothing holds a finish either, or the row would stay.
  if (tab.status !== 'idle' || tab.notice) return hasAgents ? tab : { ...tab, finishHold: null }
  const isAgentReply = !!tab.turn && isAgentReplyOf(tab, tab.turn)
  if (hasAgents) return { ...tab, finishHold: heldFinishOf(tab, isAgentReply, now) }
  if (isAgentReply && !tab.finishHold && backgroundWorkOf(tab).length > 0) return tab
  return { ...tab, finishedAt: now, finishHold: null }
}

/**
 * The hold after a turn that ended with agents listed. The user's answer starts it; Claude's
 * reply to a report while the list still names an agent marks it replied, so the list dropping
 * the agent finishes the chat (the list may lag behind the reply).
 */
const heldFinishOf = (tab: ChatTabState, isAgentReply: boolean, now: number): FinishHold | null => {
  if (!isAgentReply) return { kind: 'agents', since: tab.turn?.startedAt ?? now }
  return tab.finishHold && { ...tab.finishHold, kind: 'replied' }
}

/**
 * The turn answers a subagent's report: one stood right before it or opened it (its echo can
 * come after Claude started), and the user has sent nothing for it.
 */
const isAgentReplyOf = (tab: ChatTabState, turn: RunningTurn): boolean => {
  if (tab.pending.length) return false
  const messages = turnMessagesOf({ messages: tab.messages, turn })
  if (messages.some(isPromptEcho)) return false
  const before = tab.messages.find((message) => message.uuid === turn.afterUuid)
  return isAgentMessage(before) || isAgentMessage(messages[0])
}

/** A prompt sent into a report's turn makes it the user's: from then on it is a new turn. */
const withAgentReplyNoted = (tab: ChatTabState, turn: RunningTurn): ChatTabState => {
  const isAgentReply = isAgentReplyOf(tab, turn)
  if (isAgentReply === !!turn.isAgentReply) return tab
  return isAgentReply
    ? { ...tab, turn: { ...turn, isAgentReply } }
    : { ...tab, turn: { ...turn, isAgentReply }, unseenAt: null }
}
