import { computed, ref, watch } from 'vue'
import { useEventListener } from '@vueuse/core'
import { defineStore } from 'pinia'
import { AgentdDisconnectedError, agentdService, type Machine } from '@/api/services/agentd.service'
import { bridgeService } from '@/api/services/bridge.service'
import { useIsPhone } from '@/composables/useViewport'
import i18n from '@/i18n'
import { createFrameQueue } from '@/lib/frameQueue'
import { handleError } from '@/lib/error'
import { readLastKnown, saveLastKnown } from '@/lib/lastKnown'
import { isDesktopApp } from '@/lib/platform'
import { startRefusalNoticeOf } from '@/lib/worktreeText'
import { queryClient } from '@/lib/queryClient'
import { disconnectedNoticeOf, isDisconnected, useChatAttach } from '@/stores/chatAttach'
import { useConnectorSetupStore } from '@/stores/connectorSetup'
import { useDraftStore } from '@/stores/drafts'
import { useHeldPromptsStore } from '@/stores/heldPrompts'
import { useHiddenSessionsStore } from '@/stores/hiddenSessions'
import { useImageNameStore } from '@/stores/imageNames'
import { useLimitPolicyStore } from '@/stores/limitPolicy'
import { useRememberedSettingsStore } from '@/stores/rememberedSettings'
import { useSavedTabsStore } from '@/stores/savedTabs'
import { useShellRunsStore, type ShellRun } from '@/stores/shellRuns'
import { useClaudeModelsStore } from '@/stores/claudeModels'
import { useSlashCommandsStore } from '@/stores/slashCommands'
import { useWorktreeSettingsStore } from '@/stores/worktreeSettings'
import type {
  AfterMove,
  AgentdEvent,
  AgentdRequest,
  ChatMessage,
  PromptBlock,
  ProfileProps,
  SessionSummaryProps
} from '@/types/agentd.type'
import {
  applyEvent,
  askOf,
  hasRepliedThisTurn,
  isBusyStatus,
  isRefusal,
  newTab,
  savedTabOf,
  hasSameTurnInputs,
  stampArrival,
  withAgentNotices,
  withBackgroundTasks,
  withFreshHistory,
  withHistory,
  withNewSession,
  withoutPending,
  withPendingPrompt,
  withTurnClock,
  withTurnCut,
  withoutAsk,
  type ChatTabState,
  type PermissionAsk,
  type SavedTab
} from '@/utils/chatTab'
import { apiRetryOf } from '@/utils/apiRetry'
import { buildContent, type PendingImage } from '@/utils/content'
import {
  finishRanksOf,
  tabFinishRanksOf,
  finishSortedOf,
  isSameRanks,
  withSeen,
  withUnseen
} from '@/utils/finishOrder'
import { hiddenKeyOf } from '@/utils/hiddenSessions'
import { withImageNotes } from '@/utils/imageNotes'
import { noteTextOf, type MarkNote } from '@/utils/markup'
import { IMAGE_REF_SLOTS, imageRefFormatOf, withPlainImageRefs } from '@/utils/imageRefs'
import { isWaitingTab, withLimit } from '@/utils/limits'
import { moveItem, reorderWithin } from '@/utils/order'
import {
  draftWithUnsent,
  isHeldWhile,
  pendingMessageOf,
  type Delivery,
  type SentDraft
} from '@/utils/pendingPrompts'
import { hiddenKeysOf, isUnknownOpError, targetOfTab } from '@/utils/sessionActions'
import { shellPromptBlocks } from '@/utils/shellBlocks'
import { parseSlashInput } from '@/utils/slashCommands'
import {
  isToolResultEvent,
  steeringOf,
  turnEndOf,
  withReadingPoint,
  type Steering
} from '@/utils/steering'
import { withSubagentEvent } from '@/utils/subagentActions'
import { fieldPatchOf } from '@/utils/fieldPatch'
import { isSubagentStream, isTokenEvent } from '@/utils/liveStream'
import {
  agentNoticesOf,
  backgroundTasksOf,
  connectorsOfStatus,
  type Connector
} from '@/utils/tabInsights'

const HISTORY_PAGE = 40
/** How far a reattached chat reads back for what is on screen before it starts over at the end. */
const MAX_REFRESH_PAGES = 5
const DENIED_MESSAGE = 'The user denied this tool use.'
/** How image references read in the app's language, for drafts that come back to the composer. */
const imageRefFormat = () => imageRefFormatOf(i18n.global.t('images.reference', IMAGE_REF_SLOTS))
/**
 * The text a message goes out with: what the user wrote, with each marked image's notes in front
 * ("Zu [Bild 1 (name)]: ① …"), references plain. Only here, so the draft and held messages never
 * carry them as text.
 */
const messageTextOf = (text: string, images: readonly PendingImage[]) => {
  const format = imageRefFormat()
  const lineOf = (n: number, image: PendingImage, notes: readonly MarkNote[]) =>
    i18n.global.t('images.comment_line', {
      ref: format.render(n, image.name),
      comment: notes.map(noteTextOf).join(' ')
    })
  return withPlainImageRefs(withImageNotes(text, images, lineOf), format)
}
/** What Claude reads when the user turned a call down and said why, as in the terminal. */
const deniedWithReason = (reason: string) =>
  `The user denied this tool use and said what to do instead: ${reason}`
// Said to Claude when the user turns down a plan to change it: stay in plan mode and wait for them.
const PLAN_ADJUST_MESSAGE =
  'The user wants to adjust the plan and will say how in their next message. Stay in plan mode and wait for it.'
/** A machine that does not say within this which tabs run there counts as unreachable. */
const RUNNING_TIMEOUT_MS = 10_000
/** agentd gives up on Claude after 60 s; this only covers a connection that drops meanwhile. */
const CONTROL_TIMEOUT_MS = 70_000
// Stop waits for the withdrawal before it interrupts; an older Claude Code may never answer it.
const WITHDRAW_TIMEOUT_MS = 1_500

/**
 * Why a tab's chat was left alone: it went on with another session since the user asked, it lost
 * its machine (Claude keeps running there), or Claude still runs there while the app reattaches.
 */
export const clearRefusalList = ['session_changed', 'disconnected', 'still_running'] as const
export type ClearRefusal = (typeof clearRefusalList)[number]

export class ClearRefusedError extends Error {
  readonly reason: ClearRefusal

  constructor(reason: ClearRefusal) {
    super(`clear refused: ${reason}`)
    this.name = 'ClearRefusedError'
    this.reason = reason
  }
}

/** A prompt waiting for Claude to start; `uuid` is its pending message in the tab. */
interface QueuedPrompt {
  uuid: string
  content: PromptBlock[]
  /** The uuid Claude gets with the message, for one sent into a running turn */
  stamp?: string
}

export const useChatStore = defineStore(
  'chat',
  () => {
    // Listens from the start: agentd sends the models once per start and attach, often before
    // any composer exists (the app opening on the overview).
    useClaudeModelsStore()
    // The tabs of the last run; only those Claude had started can reopen.
    const saved = useSavedTabsStore()
    const tabs = ref<ChatTabState[]>(saved.tabs.filter((tab) => tab.sessionId).map(newTab))
    // Tabs showing the copy a phone kept of its chats, until their machine answers.
    const lastKnown = new Set<string>()
    // What a tab showed before a refresh that has not succeeded yet: messages that arrived since
    // have a gap in front of them, which the next refresh has to close.
    const unrefreshed = new Map<string, Set<string>>()
    // A browser without its bridge shows the last known state: nothing goes out.
    const isOffline = computed(() => !isDesktopApp() && bridgeService.state.status !== 'ready')
    const activeId = ref<string | null>(saved.activeId)
    const isPhone = useIsPhone()
    // Messages typed while Claude was still starting; sent once it reports `started`. Reactive, so
    // the pane can tell a chat with a prompt on the way from an empty one.
    const queued = ref(new Map<string, QueuedPrompt[]>())
    // Chats whose Claude stops for the swap of the agentd server and comes back right after it.
    // `waking`: the swap is over, but this Claude has not exited yet.
    const suspended = new Map<string, 'suspended' | 'waking'>()
    // What the user typed for each pending prompt, by its uuid; goes back into the composer if
    // the prompt never reaches Claude. Plain map: images are whole data URLs.
    const sentDrafts = new Map<string, SentDraft>()
    // Pending prompts that carry `!` output. Claude Code reads them but never echoes them (bash
    // tags, checked with 2.1.327), so they would wait for an echo forever.
    const unechoed = new Set<string>()
    // The `!` runs each pending prompt took along; they go back to the chat if it never gets out.
    const sentShell = new Map<string, ShellRun[]>()
    // Pending prompts sent into a running turn, by their uuid, until Claude read them. Reactive:
    // the prompt's line in the chat says Claude reads it at its next step.
    const steering = ref(new Map<string, Steering>())

    const activeTab = computed(() => tabs.value.find((tab) => tab.id === activeId.value) ?? null)
    /**
     * Finished tabs not seen yet: tab id → number in the finish order, ① the newest. The same Map
     * while only streamed text changes, so the rows and tabs reading it skip those updates.
     */
    const finishRanks = computed<Map<string, number>>((previous) => {
      const next = finishRanksOf(tabs.value)
      return previous && isSameRanks(previous, next) ? previous : next
    })
    /** Every finished tab, seen or not: tab id → its number in the tab bar, ① the newest. */
    const tabFinishRanks = computed<Map<string, number>>((previous) => {
      const next = tabFinishRanksOf(tabs.value)
      return previous && isSameRanks(previous, next) ? previous : next
    })

    // Writes only the fields that changed into the tab, instead of a new tab in a new list. Every
    // streamed token changes a tab; a new list made the sidebar, the notifications and the open
    // chat compute and render everything again for each one. Now only readers of the changed
    // fields (the live text, the token count) run. So `tabOf` hands out the live tab: an action
    // that awaits copies what it needs afterwards first.
    const update = (id: string, change: (tab: ChatTabState) => ChatTabState) => {
      const tab = tabOf(id)
      if (!tab) return
      const next = change(tab)
      if (next === tab) return
      // `/clear` moves the tab to a new session; the one it leaves can still be reopened.
      if (tab.sessionId && next.sessionId !== tab.sessionId)
        useRememberedSettingsStore().remember(tab.sessionId, tab)
      const { changed, removed } = fieldPatchOf(tab, next)
      Object.assign(tab, changed)
      for (const key of removed) Reflect.deleteProperty(tab, key)
    }
    const tabOf = (id: string) => tabs.value.find((tab) => tab.id === id)
    /** Every request about a tab goes to the machine its session runs on. */
    const toTab = (id: string, message: AgentdRequest) =>
      agentdService.send(message, tabOf(id)?.machine ?? null)

    /**
     * Prompts that will not reach Claude (all pending ones without `uuids`) leave the chat and go
     * back into the composer, so nothing typed is lost.
     */
    const giveBack = (id: string, uuids?: string[]) => {
      const tab = tabOf(id)
      const back = tab?.pending.filter((prompt) => !uuids || uuids.includes(prompt.uuid)) ?? []
      if (!uuids) queued.value.delete(id)
      if (!back.length) return
      const draft = useDraftStore().draftOf(id)
      const unsent = back.flatMap((prompt) => sentDrafts.get(prompt.uuid) ?? [])
      Object.assign(draft, draftWithUnsent(draft, unsent, imageRefFormat()))
      back.forEach((prompt) => sentDrafts.delete(prompt.uuid))
      useShellRunsStore().putBack(
        id,
        back.flatMap((prompt) => sentShell.get(prompt.uuid) ?? [])
      )
      back.forEach((prompt) => forgetShell(prompt.uuid))
      back.forEach((prompt) => steering.value.delete(prompt.uuid))
      update(id, (t) => withoutPending(t, new Set(back.map((prompt) => prompt.uuid))))
    }

    // Image names outlive the app only under a session id: a new tab gets one once Claude started,
    // a `/clear` only with the next init. So they are remembered again once Claude took the prompt.
    const rememberImageNames = (id: string, uuid: string) => {
      const tab = tabOf(id)
      const draft = sentDrafts.get(uuid)
      if (!tab || !draft) return
      const scope = { tabId: id, machine: tab.machine, sessionId: tab.sessionId }
      useImageNameStore().remember(scope, messageTextOf(draft.text, draft.images), draft.images)
    }

    /** A prompt Claude took up: its image names under the session it landed in, then its draft goes. */
    const forgetDraft = (id: string, uuid: string) => {
      rememberImageNames(id, uuid)
      sentDrafts.delete(uuid)
      forgetShell(uuid)
      steering.value.delete(uuid)
    }

    /** Sent into the running turn and not read by Claude yet. */
    const isSteering = (uuid: string) => steering.value.has(uuid)

    /** The tab's prompts sent into a running turn that Claude has not read yet, oldest first. */
    const steeringIn = (id: string) =>
      (tabOf(id)?.pending ?? []).flatMap((prompt) => {
        const sent = steering.value.get(prompt.uuid)
        return sent ? [{ prompt, ...sent }] : []
      })

    const forgetShell = (uuid: string) => {
      sentShell.delete(uuid)
      unechoed.delete(uuid)
    }

    /** Drops the drafts of prompts the tab no longer waits for: echoed or taken back. */
    const forgetSettled = (id: string, before: ChatTabState['pending']) => {
      const waiting = new Set(tabOf(id)?.pending.map((prompt) => prompt.uuid))
      for (const prompt of before) if (!waiting.has(prompt.uuid)) forgetDraft(id, prompt.uuid)
    }

    const sendNow = (id: string, { uuid, content, stamp }: QueuedPrompt) =>
      toTab(id, { op: 'send', tab: id, content, ...(stamp ? { uuid: stamp } : {}) }).catch(
        (error: unknown) => {
          handleError(error)
          giveBack(id, [uuid])
        }
      )

    /** A planned worktree is named after the prompt that starts Claude: the first one waiting. */
    const worktreePlanOf = (tab: ChatTabState) => {
      if (!tab.isWorktreePlanned) return null
      const first = queued.value.get(tab.id)?.[0]
      const draft = first && sentDrafts.get(first.uuid)
      const hint = draft ? messageTextOf(draft.text, draft.images) : ''
      return { hint, root: useWorktreeSettingsStore().rootOrDefault(tab.machine) }
    }

    const start = (tab: ChatTabState) => {
      update(tab.id, (t) => ({ ...t, status: 'starting', notice: null }))
      const payload = {
        tab: tab.id,
        profile: tab.profile,
        cwd: tab.cwd,
        resume: tab.sessionId,
        model: tab.model,
        permission_mode: tab.permissionMode,
        is_fresh: tab.isFresh,
        effort: tab.effort,
        worktree: worktreePlanOf(tab)
      }
      agentdService.send({ op: 'start', ...payload }, tab.machine).catch((error: unknown) => {
        handleError(error)
        giveBack(tab.id)
        update(tab.id, (t) => ({ ...t, statusBeforeMove: null }))
      })
    }

    const flushQueue = (id: string) => {
      const waiting = queued.value.get(id) ?? []
      if (!waiting.length) return
      for (const prompt of waiting) rememberImageNames(id, prompt.uuid)
      // The prompts are on their way: the turn runs from here, as after a direct send.
      update(id, (t) => withTurnClock({ ...t, status: 'working', notice: null }, Date.now()))
      for (const prompt of waiting) void sendNow(id, prompt)
      queued.value.delete(id)
    }

    /** Keeps a prompt until Claude runs in the tab, starting it if needed; false when it runs. */
    const queueForStart = (tab: ChatTabState, entry: QueuedPrompt): boolean => {
      const isSuspended = suspended.has(tab.id)
      if (!isSuspended && tab.status !== 'ended' && tab.status !== 'starting') return false
      queued.value.set(tab.id, [...(queued.value.get(tab.id) ?? []), entry])
      if (!isSuspended && tab.status === 'ended') start(tab)
      return true
    }

    /** A prompt waits for Claude to start in this tab. */
    const hasQueued = (id: string) => !!queued.value.get(id)?.length

    /** Messages held while Claude worked go back into the composer: stopped or gone, not sent. */
    const giveBackHeld = (id: string) => {
      const held = useHeldPromptsStore().takeAll(id)
      if (!held.length) return
      const draft = useDraftStore().draftOf(id)
      Object.assign(draft, draftWithUnsent(draft, held, imageRefFormat()))
    }

    // Claude finished: the next held message goes out as a turn of its own, the rest waits for
    // that turn's end. Sent together, Claude read the later ones in the middle of the first task
    // and dropped some of them. A turn that ended at the limit hands all of them to agentd's
    // queue instead, which sends them at the reset even with the app closed.
    const flushHeld = (id: string) => {
      const held = useHeldPromptsStore()
      const count = goesToLimitQueue(id) ? held.heldOf(id).length : 1
      for (const prompt of held.take(id, count))
        if (!queueForLimit(id, prompt.text, prompt.images)) dispatch(id, prompt.text, prompt.images)
    }

    // The sidebar lists today's sessions from `recent`; a closed tab or a finished turn changes it.
    const refreshRecent = (machine: Machine) =>
      void queryClient.invalidateQueries({ queryKey: ['agentd', 'recent', machine] })

    /** A pending prompt becomes a message as sent, where Claude read it. */
    const settle = (id: string, prompt: ChatMessage) => {
      unechoed.delete(prompt.uuid)
      update(id, (tab) => applyEvent(tab, { type: 'message', tab: id, message: prompt }))
    }

    /**
     * Claude answers: it took the prompts it does not echo, so they become messages as sent. One
     * sent into the running turn only once Claude came to read it, at a tool result or the turn's
     * end; an answer before that was still about something else.
     */
    const settleUnechoed = (id: string, event: AgentdEvent) => {
      const isAnswer =
        (event.type === 'message' && event.message.role === 'assistant') || !!turnEndOf(event)
      if (!isAnswer) return
      for (const prompt of tabOf(id)?.pending.filter(({ uuid }) => unechoed.has(uuid)) ?? []) {
        const sent = steering.value.get(prompt.uuid)
        if (!sent || sent.isDue) settle(id, prompt)
      }
    }

    /**
     * A turn ended with prompts sent into it still unread: Claude takes them as its next turn, so
     * the tab keeps running instead of finishing (and the planned account move waits). Only once:
     * a prompt still unread at the end of that next turn is settled as sent, so no line waits for
     * an echo forever. An error result (a stop, a failure) ends the turn for real; what Claude
     * still holds shows up with its own turn.
     */
    const carriesTurn = (id: string, event: AgentdEvent): boolean => {
      const end = turnEndOf(event)
      if (!end) return false
      const unread = steeringIn(id)
      for (const { prompt } of unread.filter((sent) => sent.isCarried)) settle(id, prompt)
      return !end.isError && unread.some((sent) => !sent.isCarried)
    }

    /** Claude got to a point where it reads what waits for it. */
    const markReadingPoint = (id: string, event: AgentdEvent) => {
      const isTurnEnd = !!turnEndOf(event)
      if (!isTurnEnd && !isToolResultEvent(event)) return
      for (const { prompt, ...sent } of steeringIn(id))
        steering.value.set(prompt.uuid, withReadingPoint(sent, isTurnEnd))
    }

    const handleEvent = (event: AgentdEvent) => {
      if (event.type === 'disconnected') {
        // Their exit will not be heard any more; the reattach starts what still runs.
        for (const [id, state] of suspended)
          if (state === 'waking' && tabOf(id)?.machine === event.machine) suspended.delete(id)
        return attach.markDisconnected(event.machine)
      }
      if (!('tab' in event) || !event.tab) return
      const id = event.tab
      if (event.type === 'started' && !tabOf(id)) return void attach.adoptStarted()
      if (event.type === 'closed') return dropRemoved(id)
      const now = Date.now()
      const wasBusy = !!tabOf(id)?.turn
      const before = tabOf(id)
      const pendingBefore = before?.pending ?? []
      // Claude is gone or never started: what it has not taken up never reaches it. Any other
      // error (a failed login, a limit step, a refused `/clear`) says nothing about what was sent.
      const isRefused =
        (event.type === 'error' && !!before && isRefusal(before, event)) ||
        event.type === 'worktree_refused'
      // A suspended chat keeps what was sent meanwhile: it goes out once its Claude is back.
      const isSuspendedExit = event.type === 'exited' && suspended.has(id)
      if ((event.type === 'exited' && !isSuspendedExit) || isRefused) {
        giveBack(id)
        giveBackHeld(id)
      }
      settleUnechoed(id, event)
      const isCarried = carriesTurn(id, event)
      update(id, (tab) => {
        const next = applyEvent(tab, stampArrival(event, now))
        if (!isCarried && hasSameTurnInputs(tab, next)) return next
        return withTurnClock(isCarried ? { ...next, status: 'working' } : next, now)
      })
      markReadingPoint(id, event)
      if (event.type === 'worktree_refused')
        update(id, (tab) => ({ ...tab, notice: startRefusalNoticeOf(event) }))
      forgetSettled(id, pendingBefore)
      const notices = event.type === 'claude' ? agentNoticesOf(event.event, now) : []
      // Most events carry none; skip the second pass over all tabs for them.
      if (notices.length) update(id, (tab) => withAgentNotices(tab, notices))
      // An exited or vanished Claude took its background agents and shells along; a restart lists
      // none of them.
      const tasks =
        event.type === 'claude'
          ? backgroundTasksOf(event.event)
          : event.type === 'exited' || isRefused
            ? { active: [] }
            : null
      if (tasks) update(id, (tab) => withBackgroundTasks(tab, tasks, now))
      const live =
        event.type === 'claude'
          ? withSubagentEvent(tabOf(id)?.liveSubagents ?? {}, event.event, now)
          : null
      if (live) update(id, (tab) => ({ ...tab, liveSubagents: live }))
      const retry = event.type === 'claude' ? apiRetryOf(event.event, now) : null
      if (retry) update(id, (tab) => ({ ...tab, retry }))
      if (event.type === 'limit') update(id, (tab) => withLimit(tab, event.state, now))
      if (event.type === 'started') {
        suspended.delete(id)
        flushQueue(id)
      }
      // `start` reports its own failure in the chat.
      if (isSuspendedExit && suspended.get(id) === 'waking') wake(id).catch(() => undefined)
      const tab = tabOf(id)
      if (tab && wasBusy && tab.turn === null) {
        refreshRecent(tab.machine)
        // A turn that failed (the limit itself) is agentd's to handle; a second move would race it.
        if (tab.moveAfterTurn && !tab.notice) moveNow(id, tab.moveAfterTurn)
        else if (tab.moveAfterTurn) update(id, (t) => ({ ...t, moveAfterTurn: null }))
      }
      if (tab?.status === 'idle') flushHeld(id)
    }

    // Every running chat streams many tokens per second. They wait for the next frame and are
    // applied together, so a chat renders once per frame instead of once per token.
    const tokens = createFrameQueue(handleEvent)
    const onEvent = (event: AgentdEvent) => {
      if (isSubagentStream(event)) return
      if (isTokenEvent(event)) return tokens.push(event)
      // Everything else comes after the tokens that arrived before it.
      tokens.drain()
      handleEvent(event)
    }

    const openNew = (fields: Omit<SavedTab, 'id' | 'title' | 'sessionId' | 'isFresh'>) => {
      const tab = newTab({
        ...fields,
        id: crypto.randomUUID(),
        title: '',
        sessionId: null,
        isFresh: true
      })
      tabs.value = [...tabs.value, tab]
      activeId.value = tab.id
      if (!tab.isWorktreePlanned) start(tab)
    }

    const historyPage = (tab: ChatTabState, before: string | null) =>
      agentdService.ask<'history'>(
        {
          op: 'history',
          profile: tab.profile,
          session_id: tab.sessionId ?? '',
          before,
          limit: HISTORY_PAGE,
          is_fresh: tab.isFresh
        },
        tab.machine
      )

    /**
     * What was said while the connection was gone, without taking the chat off the screen: the
     * shown messages stay until the transcript's newest pages reach back to them.
     */
    const refreshHistory = async (id: string) => {
      const tab = tabOf(id)
      if (!tab?.sessionId) return
      const { sessionId } = tab
      const before = unrefreshed.get(id)
      const shown =
        before && tab.messages.some(({ uuid }) => before.has(uuid))
          ? before
          : new Set(tab.messages.map((message) => message.uuid))
      unrefreshed.set(id, shown)
      const taken = new Set(tab.pending.map((prompt) => prompt.uuid))
      // The kept copy has cut messages, so the pages have to cover all of it.
      const [oldest] = shown
      const isCovered = (messages: ChatMessage[]) =>
        !shown.size ||
        messages.some(({ uuid }) => (lastKnown.has(id) ? uuid === oldest : shown.has(uuid)))
      let hasFailed = false
      update(id, (t) => ({ ...t, history: 'loading' }))
      try {
        let page = await historyPage(tab, null)
        let messages = page.messages
        for (let n = 1; n < MAX_REFRESH_PAGES && page.has_more && !isCovered(messages); n++) {
          page = await historyPage(tab, messages[0]?.uuid ?? null)
          messages = [...page.messages, ...messages]
        }
        lastKnown.delete(id)
        unrefreshed.delete(id)
        if (tabOf(id)?.sessionId === sessionId)
          update(id, (t) => withFreshHistory(t, messages, page.has_more, shown))
      } catch (error) {
        hasFailed = true
        // Gone again: the next reattach reads it.
        if (!(error instanceof AgentdDisconnectedError)) handleError(error)
      } finally {
        // Claude took these up or echoes them again; the copy sent back then is not theirs.
        update(id, (t) => ({
          ...withoutPending(t, taken),
          history: hasFailed && !t.messages.length ? 'failed' : 'loaded'
        }))
      }
    }

    const loadHistory = async (id: string) => {
      const tab = tabOf(id)
      if (!tab?.sessionId) return
      update(id, (t) => ({ ...t, history: 'loading' }))
      try {
        const page = await historyPage(tab, tab.messages[0]?.uuid ?? null)
        update(id, (t) => ({ ...withHistory(t, page.messages, page.has_more), history: 'loaded' }))
      } catch (error) {
        update(id, (t) => ({ ...t, history: 'failed' }))
        handleError(error)
      }
    }

    const attach = useChatAttach({
      tabs,
      activeId,
      tabOf,
      update,
      start,
      loadHistory,
      refreshHistory,
      lastKnown,
      giveBack,
      forgetDraft,
      dropRemoved: (id) => dropRemoved(id),
      drop: (id) => drop(id)
    })

    const resume = (session: SessionSummaryProps, machine: Machine) => {
      // Continued on purpose: it belongs in the lists again once its tab closes.
      useHiddenSessionsStore().unhide([hiddenKeyOf(machine, session.account, session.session_id)])
      const open = tabs.value.find(
        (tab) => tab.sessionId === session.session_id && tab.machine === machine
      )
      if (open) {
        activeId.value = open.id
        return
      }
      const fields = {
        id: crypto.randomUUID(),
        title: session.title,
        profile: session.profile,
        account: session.account,
        cwd: session.cwd,
        machine,
        sessionId: session.session_id,
        ...useRememberedSettingsStore().settingsFor(session.session_id),
        isFresh: false
      }
      tabs.value = [...tabs.value, newTab(fields)]
      activeId.value = fields.id
    }

    /**
     * `!` commands run since the last prompt go in front of it, as Claude Code does. A slash
     * command must stay first in its prompt, so they wait for the next one.
     */
    const shellRunsFor = (id: string, text: string): ShellRun[] =>
      parseSlashInput(text) ? [] : useShellRunsStore().takeDone(id)

    /** agentd keeps it for the reset and lists it on the waiting card; no echo comes before that. */
    const goesToLimitQueue = (id: string): boolean => {
      const tab = tabOf(id)
      return !!tab && isWaitingTab(tab) && useLimitPolicyStore().policy.queue
    }

    const queueForLimit = (id: string, text: string, images: PendingImage[]): boolean => {
      if (!goesToLimitQueue(id)) return false
      const content = buildContent(messageTextOf(text, images), images)
      toTab(id, { op: 'send', tab: id, content }).catch(handleError)
      return true
    }

    /** A message that cannot go out now waits in the composer, in front of what is there. */
    const keepInDraft = (id: string, text: string, images: PendingImage[]) => {
      const draft = useDraftStore().draftOf(id)
      Object.assign(draft, draftWithUnsent(draft, [{ text, images }], imageRefFormat()))
    }

    /**
     * `afterTurn` holds the message above the composer, still open to change, and it goes out as
     * the next prompt once the turn ends: Enter during an approval. `intoTurn` (Enter while Claude
     * works, as in the terminal; Jonas, 30.11.2026) sends it into the running turn at once; only a
     * slash command still waits, since Claude Code runs it only as a turn of its own.
     */
    const send = (
      id: string,
      text: string,
      images: PendingImage[],
      delivery: Delivery = 'afterTurn'
    ) => {
      const tab = tabOf(id)
      if (!tab) return
      if (isOffline.value) return keepInDraft(id, text, images)
      if (queueForLimit(id, text, images)) return
      if (isHeldWhile(tab.status, text, delivery))
        return useHeldPromptsStore().hold(id, { text, images })
      dispatch(id, text, images)
    }

    /** "Jetzt einwerfen": a held message goes into the running turn without waiting for its end. */
    const sendHeldNow = (id: string, heldId: string) => {
      if (isOffline.value) return
      const prompt = useHeldPromptsStore().release(id, heldId)
      if (prompt) send(id, prompt.text, prompt.images, 'intoTurn')
    }

    /**
     * Enter while Claude works: the held messages go into the turn, oldest first, up to the first
     * slash command. That one runs only as a turn of its own, and what was written after it waits.
     */
    const sendAllHeldNow = (id: string) => {
      const held = useHeldPromptsStore().heldOf(id)
      const slashAt = held.findIndex((prompt) => parseSlashInput(prompt.text) !== null)
      for (const prompt of slashAt < 0 ? held : held.slice(0, slashAt)) sendHeldNow(id, prompt.id)
    }

    const dispatch = (id: string, text: string, images: PendingImage[]) => {
      const tab = tabOf(id)
      if (!tab) return
      const runs = shellRunsFor(id, text)
      const content = [
        ...runs.flatMap(shellPromptBlocks),
        ...buildContent(messageTextOf(text, images), images)
      ]
      const now = Date.now()
      const prompt = pendingMessageOf(content, crypto.randomUUID(), now, hasRepliedThisTurn(tab))
      if (runs.length) {
        sentShell.set(prompt.uuid, runs)
        unechoed.add(prompt.uuid)
      }
      sentDrafts.set(prompt.uuid, { text, images })
      rememberImageNames(id, prompt.uuid)
      update(id, (t) => withPendingPrompt(t, prompt))
      if (queueForStart(tab, { uuid: prompt.uuid, content })) return
      // Into a running turn: the turn and an open approval stay as they are, and the message gets
      // a uuid, so a stop can still withdraw it while it waits.
      const isRunning = tab.status === 'working' || tab.status === 'asking'
      const stamp = isRunning ? crypto.randomUUID() : undefined
      if (stamp) steering.value.set(prompt.uuid, steeringOf(stamp))
      update(id, (t) =>
        withTurnClock(isRunning ? t : { ...t, status: 'working', notice: null }, now)
      )
      void sendNow(id, { uuid: prompt.uuid, content, stamp })
    }

    /**
     * Sends text Claude Code takes as a command (`/compact …`). Claude echoes no prompt for it, so
     * nothing waits in the chat for an echo; the turn shows as running until its result.
     */
    const sendCommand = (id: string, text: string) => {
      const tab = tabOf(id)
      if (!tab) return
      if (isOffline.value) return keepInDraft(id, text, [])
      const entry = { uuid: crypto.randomUUID(), content: [{ type: 'text' as const, text }] }
      if (queueForStart(tab, entry)) return
      update(id, (t) => withTurnClock({ ...t, status: 'working', notice: null }, Date.now()))
      void sendNow(id, entry)
    }

    /** Resolves once Claude runs in the tab, starting it if it ended. */
    const ensureStarted = async (id: string) => {
      const tab = tabOf(id)
      if (!tab) throw new Error(`no tab ${id}`)
      const isSuspended = suspended.has(id)
      if (!isSuspended && tab.status !== 'ended' && tab.status !== 'starting') return
      // Its worktree is named after the first prompt; nothing else may make it before that.
      if (tab.isWorktreePlanned && tab.status === 'ended')
        throw new Error(i18n.global.t('worktree.waits_for_prompt'))
      const answer = agentdService.waitFor(
        (e) =>
          'tab' in e &&
          e.tab === id &&
          ['started', 'error', 'exited', 'worktree_refused'].includes(e.type) &&
          // The swap's own stop; its Claude comes back.
          !(isSuspended && e.type === 'exited')
      )
      if (tab.status === 'ended' && !isSuspended) start(tab)
      const event = await answer
      if (event.type === 'error') throw new Error(event.message)
      if (event.type === 'worktree_refused') throw new Error(startRefusalNoticeOf(event))
      if (event.type === 'exited') throw new Error(`Claude in tab ${id} exited`)
    }

    /** A control request to the tab's Claude (`get_context_usage`, `rewind_files`, …); its answer. */
    const askClaude = async (
      id: string,
      request: { subtype: string } & Record<string, unknown>,
      timeoutMs = CONTROL_TIMEOUT_MS
    ) => {
      const { response } = await agentdService.ask<'control_result'>(
        { op: 'control', tab: id, request },
        tabOf(id)?.machine ?? null,
        timeoutMs
      )
      return response
    }

    /**
     * The MCP servers Claude has right now; `mcp_status` answers without a turn. A `system/init`
     * that came while it was asked is newer and stays.
     */
    const refreshConnectors = async (id: string): Promise<Connector[]> => {
      const before = tabOf(id)?.connectors
      const connectors = connectorsOfStatus(await askClaude(id, { subtype: 'mcp_status' }))
      if (tabOf(id)?.connectors === before) update(id, (t) => ({ ...t, connectors }))
      return connectors
    }

    /**
     * Claude reads its MCP config again, as `/reload-plugins` does: a server added with
     * `claude mcp add` meanwhile connects without a restart, which `mcp_status` alone would not
     * list. Refused while a turn runs.
     */
    const reloadMcpConfig = (id: string) =>
      askClaude(id, { subtype: 'reload_plugins', refuse_if_busy: true })

    /** Claude starts again in the same session: the chat stays, the config is read anew. */
    const restart = async (id: string) => {
      await stopAndWait(id)
      await ensureStarted(id)
    }

    /** Reads the chat again from the transcript, e.g. after a rewind cut it. */
    const reloadHistory = (id: string) => {
      update(id, (t) => ({ ...t, messages: [], hasMore: false }))
      return loadHistory(id)
    }

    /**
     * Stopped before Claude started: what waits goes back into the composer in the order it was
     * sent. Each one goes in front of the draft, so the last one goes first. Queued slash commands
     * (`/compact …`) have no pending message; only their text goes back.
     */
    const giveBackQueued = (id: string) => {
      const pendingUuids = new Set(tabOf(id)?.pending.map((prompt) => prompt.uuid))
      for (const entry of [...(queued.value.get(id) ?? [])].reverse()) {
        if (pendingUuids.has(entry.uuid)) {
          giveBack(id, [entry.uuid])
          continue
        }
        const text = entry.content
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .join('')
        keepInDraft(id, text, [])
      }
      giveBack(id)
    }

    const interrupt = async (id: string) => {
      giveBackHeld(id)
      // Claude has not started yet: stopping takes what waits back into the composer. Claude still
      // starts and then idles; only the prompt is withdrawn.
      if (hasQueued(id)) return giveBackQueued(id)
      // Before the stop: once the turn ends, Claude would start the next one with what waits.
      await withdrawUnread(id)
      return toTab(id, { op: 'interrupt', tab: id }).catch(handleError)
    }

    /**
     * Stop takes back what was sent into the turn and is still waiting: Claude drops it from its
     * queue (`cancel_async_message`) and it goes back into the composer. One Claude already read
     * stays; so does one an older Claude Code cannot withdraw, which it then runs after the stop.
     */
    const withdrawUnread = async (id: string) => {
      const outcomes = await Promise.all(
        steeringIn(id).map(async ({ prompt, stamp }) => ({
          uuid: prompt.uuid,
          isWithdrawn: await isWithdrawn(id, stamp)
        }))
      )
      giveBack(
        id,
        outcomes.filter((outcome) => outcome.isWithdrawn).map((outcome) => outcome.uuid)
      )
    }

    const isWithdrawn = async (id: string, stamp: string): Promise<boolean> => {
      try {
        const answer = await askClaude(
          id,
          { subtype: 'cancel_async_message', message_uuid: stamp },
          WITHDRAW_TIMEOUT_MS
        )
        return (answer as { cancelled?: unknown } | null)?.cancelled === true
      } catch (error: unknown) {
        // An older Claude Code without the request: the message stays and runs after the stop.
        console.warn('chat.withdraw_failed', { message: String(error) })
        return false
      }
    }

    /** Ctrl+B: the running call goes on in the background, Claude's turn continues. */
    const sendToBackground = (id: string, toolUseId: string) =>
      toTab(id, { op: 'background', tab: id, tool_use_id: toolUseId }).catch(handleError)

    const decide = (
      id: string,
      decision: (permission: PermissionAsk) => Record<string, unknown>
    ) => {
      const tab = tabOf(id)
      const permission = tab && askOf(tab)
      if (!permission) return
      update(id, (t) => withoutAsk(t, permission.requestId))
      toTab(id, {
        op: 'permission',
        tab: id,
        request_id: permission.requestId,
        decision: decision(permission)
      }).catch(handleError)
    }

    /** `reason`: what the user typed when turning the call down; Claude reads it. */
    const answer = (id: string, isAllowed: boolean, reason = '') =>
      decide(id, ({ input }) => {
        if (isAllowed) return { behavior: 'allow', updatedInput: input }
        const said = reason.trim()
        return { behavior: 'deny', message: said ? deniedWithReason(said) : DENIED_MESSAGE }
      })

    const adjustPlan = (id: string) =>
      decide(id, () => ({ behavior: 'deny', message: PLAN_ADJUST_MESSAGE }))

    // Claude Code stores the rules it suggested itself ("git push:*"), like "don't ask again".
    const allowAlways = (id: string) =>
      decide(id, ({ input, suggestions }) => ({
        behavior: 'allow',
        updatedInput: input,
        updatedPermissions: suggestions
      }))

    // AskUserQuestion is answered through the permission channel: allowed, with the answers added.
    const answerQuestion = (id: string, answers: Record<string, string>) =>
      decide(id, ({ input }) => ({ behavior: 'allow', updatedInput: { ...input, answers } }))

    /** Ends Claude for this tab and resolves once the process is gone. */
    const stopAndWait = async (id: string) => {
      const tab = tabOf(id)
      // Stopped for good or moved: the swap must not bring it back, and what waited goes back.
      if (suspended.delete(id) && tab?.status === 'ended') giveBackQueued(id)
      if (!tab || tab.status === 'ended') return
      const exited = agentdService.waitFor((e) => e.type === 'exited' && e.tab === id)
      // Stopping waits for the current turn; interrupting first ends it right away.
      if (tab.status === 'working' || tab.status === 'asking') await interrupt(id)
      await toTab(id, { op: 'stop', tab: id })
      await exited
    }

    /** Stops an idle chat's Claude for the swap of the agentd server; `wake` brings it back. */
    const suspend = async (id: string) => {
      const stopped = stopAndWait(id)
      suspended.set(id, 'suspended')
      try {
        await stopped
      } catch (error) {
        // The stop never went out: Claude still runs.
        suspended.delete(id)
        throw error
      }
    }

    /**
     * Starts a suspended chat's Claude again and resolves once it runs; its prompts follow. One
     * that has not exited yet starts when it does.
     */
    const wake = async (id: string) => {
      const tab = tabOf(id)
      if (!tab) suspended.delete(id)
      if (!tab || !suspended.has(id)) return
      if (tab.status !== 'ended') return void suspended.set(id, 'waking')
      suspended.delete(id)
      await ensureStarted(id)
    }

    /** The session the chat goes on with there; `null` when the move failed. */
    const moveSession = async (
      id: string,
      from: string | null,
      to: string,
      sessionId: string,
      machine: Machine
    ): Promise<string | null> => {
      try {
        await stopAndWait(id)
        const moved = await agentdService.ask<'moved'>(
          {
            op: 'move_session',
            from,
            to,
            session_id: sessionId,
            is_fresh: tabOf(id)?.isFresh ?? false
          },
          machine
        )
        return moved.session_id
      } catch (error) {
        handleError(error)
        return null
      }
    }

    // Replaces claude-takealong: stop, copy the session into the other profile, continue there.
    // agentd copies nothing for a new chat whose transcript Claude has not written yet, and makes
    // a long chat a new one with a handoff note (another session id), so the other account does
    // not pay for the whole history again.
    const switchAccount = async (id: string, profile: ProfileProps) => {
      const tab = tabOf(id)
      if (!tab?.sessionId || tab.profile === profile.dir || tab.statusBeforeMove) return
      const { profile: from, sessionId, machine } = tab
      const wasBusy = isBusyStatus(tab.status)
      // Until Claude runs in the other account, lists show the chat as it will be (`listedTabOf`):
      // the stop interrupts a turn or an approval, so a busy chat is finished from here on.
      update(id, (t) => ({ ...t, statusBeforeMove: isBusyStatus(t.status) ? 'idle' : t.status }))
      const movedTo = await moveSession(id, from, profile.dir, sessionId, machine)
      if (!movedTo) return update(id, (t) => ({ ...t, statusBeforeMove: null }))
      // A turn the move interrupted goes on in the other account: the panel keeps it. A finished
      // one does not; the next prompt is something new.
      update(id, (t) => ({
        ...(wasBusy ? withTurnCut(t) : t),
        profile: profile.dir,
        account: profile.label,
        status: 'ended',
        ...(movedTo === sessionId ? {} : { sessionId: movedTo, isFresh: true })
      }))
      const moved = tabOf(id)
      if (moved) start(moved)
    }

    /** Moves the chat to another account now; agentd restarts Claude there and reports the move. */
    const limitMove = (id: string, profile: string, then: AfterMove) =>
      toTab(id, { op: 'limit_move', tab: id, profile, then }).catch(handleError)

    const moveNow = (id: string, profile: string) => {
      update(id, (t) => ({ ...t, moveAfterTurn: null, limit: { kind: 'none' } }))
      void limitMove(id, profile, 'ready')
    }

    /** The move suggested at 90 %: right away when Claude is free, else once the turn ends. */
    const moveAfterTurn = (id: string, profile: string) => {
      if (!tabOf(id)?.turn) return moveNow(id, profile)
      update(id, (t) => ({ ...t, moveAfterTurn: profile, limit: { kind: 'none' } }))
    }

    /** "Stay": the suggestion goes away until agentd makes the next one. */
    const dismissLimit = (id: string) => update(id, (t) => ({ ...t, limit: { kind: 'none' } }))

    const queueRemove = (id: string, entry: number) =>
      toTab(id, { op: 'queue_remove', tab: id, entry }).catch(handleError)

    /** Sends the waiting messages now instead of at the reset. */
    const queueSend = (id: string) => toTab(id, { op: 'queue_send', tab: id }).catch(handleError)

    /**
     * Empties the chat of a tab, only while it still shows `sessionId`: `/clear` to a running Claude,
     * a new session in the same tab for a stopped one. The old transcript stays on disk.
     */
    const clearChat = async (id: string, sessionId: string) => {
      const tab = tabOf(id)
      if (!tab || tab.sessionId !== sessionId) throw new ClearRefusedError('session_changed')
      const { machine } = tab
      if (tab.status !== 'ended') {
        await agentdService.ask<'cleared'>({ op: 'clear', tab: id, session_id: sessionId }, machine)
        return refreshRecent(machine)
      }
      // A lost connection ends the tab here too, but Claude goes on there and comes back with the
      // old session on reattach. Only a Claude that is really gone may be replaced locally.
      if (machine && tab.notice === disconnectedNoticeOf(machine))
        throw new ClearRefusedError('disconnected')
      const { tabs: running } = await agentdService.ask<'running'>(
        { op: 'running' },
        machine,
        RUNNING_TIMEOUT_MS
      )
      if (running.includes(id)) throw new ClearRefusedError('still_running')
      if (tabOf(id)?.sessionId !== sessionId) throw new ClearRefusedError('session_changed')
      update(id, (t) => withNewSession(t, crypto.randomUUID()))
      refreshRecent(machine)
    }

    /** Puts closed tabs back where they were, e.g. when a removal is undone. */
    const restoreTabs = (saved: { tab: SavedTab; index: number }[]) => {
      const next = [...tabs.value]
      for (const { tab, index } of [...saved].sort((a, b) => a.index - b.index))
        if (!next.some((open) => open.id === tab.id)) next.splice(index, 0, newTab(tab))
      tabs.value = next
      for (const { tab } of saved) attach.allowAgain(tab.id)
    }

    /**
     * Removed here, so removed everywhere: `closeOnMachine` has agentd stop its Claude and every
     * other app drop the tab. A caller with an undo passes `isAnnounced: false` and announces it
     * once the undo is gone. One whose machine dropped still runs there: the close goes out on a
     * new connection (lost if the machine is still unreachable).
     */
    const close = (id: string, isAnnounced = true) => {
      const tab = tabOf(id)
      if (tab && isAnnounced) closeOnMachine(tab).catch(handleError)
      attach.forgetClosed(id)
      drop(id)
    }

    const closeOnMachine = async (tab: ChatTabState) => {
      try {
        await agentdService.ask<'closed'>({ op: 'close', tab: tab.id }, tab.machine)
      } catch (error) {
        if (!isUnknownOpError(error, 'close')) {
          attach.allowAgain(tab.id)
          throw error
        }
        // An agentd from before removal sync: the other apps keep the tab, but Claude stops.
        if (tab.status !== 'ended' || isDisconnected(tab))
          await agentdService.send({ op: 'stop', tab: tab.id }, tab.machine)
      }
    }

    /** Another app removed the tab: it leaves this one too, and its session the lists here. */
    const dropRemoved = (id: string) => {
      const tab = tabOf(id)
      if (!tab) return
      useHiddenSessionsStore().hide(hiddenKeysOf(targetOfTab(tab)))
      drop(id)
    }

    /** The tab leaves this app only; Claude and the other apps are left alone. */
    const drop = (id: string, isMachineGone = false) => {
      const tab = tabOf(id)
      lastKnown.delete(id)
      unrefreshed.delete(id)
      queued.value.delete(id)
      tab?.pending.forEach((prompt) => sentDrafts.delete(prompt.uuid))
      tab?.pending.forEach((prompt) => steering.value.delete(prompt.uuid))
      useDraftStore().discard(id)
      useHeldPromptsStore().takeAll(id)
      useShellRunsStore().forget(id)
      useSlashCommandsStore().forget(id)
      useClaudeModelsStore().forget(id)
      useConnectorSetupStore().set(id, null)
      if (tab?.sessionId) useRememberedSettingsStore().remember(tab.sessionId, tab)
      tabs.value = tabs.value.filter((t) => t.id !== id)
      // On a phone no open chat is the list; another chat must not take the closed one's place.
      // Elsewhere one of the same machine does, the only ones in the tab bar.
      const peers = tabs.value.filter((t) => isMachineGone || t.machine === tab?.machine)
      if (activeId.value === id) activeId.value = isPhone.value ? null : (peers.at(-1)?.id ?? null)
      // Asking a machine taken off the list would connect to it again.
      if (tab && !isMachineGone) refreshRecent(tab.machine)
    }

    /** The turn that ended at `at` finished while the user looked elsewhere. */
    const markUnseen = (id: string, at: number) => update(id, (tab) => withUnseen(tab, at))

    /**
     * The turn that ended at `at` moves its tab into the finish order; a drag afterwards stands
     * until the next chat finishes. Ignored when the tab went on meanwhile.
     */
    const lineUpByFinish = (id: string, at: number) => {
      const tab = tabOf(id)
      if (tab?.turn !== null || tab.finishedAt !== at) return
      tabs.value = finishSortedOf(tabs.value)
    }

    /** The user looked at the chat: it leaves the finish order. */
    const markSeen = (id: string) => {
      // Skips the pass over all tabs on every focus change and tab switch.
      const unseenAt = tabOf(id)?.unseenAt ?? null
      if (unseenAt !== null) update(id, withSeen)
    }

    /** The order after a drag in the tab bar, which shows one machine's tabs; saved with the tabs. */
    const reorder = (ids: string[]) => {
      tabs.value = reorderWithin(tabs.value, ids)
    }

    /** A muted tab never notifies; saved with the tabs. */
    const setMuted = (id: string, isMuted: boolean) => update(id, (tab) => ({ ...tab, isMuted }))

    /** The window from the context report, or `null` to guess again after a model switch. */
    const setContextWindow = (id: string, contextWindow: number | null) =>
      update(id, (tab) => ({ ...tab, contextWindow }))

    /** One place left or right, the keyboard way of dragging a tab. */
    const moveTab = (id: string, step: -1 | 1) => {
      const machine = tabOf(id)?.machine
      const shown = tabs.value.filter((tab) => tab.machine === machine).map((tab) => tab.id)
      const from = shown.indexOf(id)
      reorder(moveItem(shown, from, from + step))
    }

    // A phone starts with its last known chats and keeps them up to date when it is put away.
    if (!isDesktopApp()) {
      attach.restoreLastKnown(readLastKnown())
      useEventListener(document, 'visibilitychange', () => {
        // Only what the bridge let this device read may stay on it.
        if (document.visibilityState !== 'hidden' || !bridgeService.isSignedIn()) return
        // Without a session there is nothing a machine could bring up to date.
        const started = tabs.value.filter((tab) => tab.sessionId)
        saveLastKnown(started.map((tab) => ({ tab: savedTabOf(tab), messages: tab.messages })))
      })
    }

    // A device that was locked out keeps no chat, neither on screen nor for the next save.
    watch(
      () => bridgeService.state.status,
      (status) => {
        if (status === 'rejected') for (const { id } of tabs.value) drop(id)
      }
    )

    agentdService.onEvent(onEvent)
    // Claude outlives the app on every machine; restored tabs pick up where it is now.
    agentdService.onReady(attach.attachAll)

    const isRemoteWatched = (tab: ChatTabState | null) =>
      !!tab?.machine && attach.isWatchedOnly(tab.id)

    // Runs only when a saved field changes, never for a streamed token. A watched tab is not
    // saved: adoption brings it back while it runs, and restored it would count as this app's own.
    watch(
      () => ({
        // Another machine may be off at the next start; the window would open on no chat.
        activeId: isRemoteWatched(activeTab.value) ? null : activeId.value,
        tabs: tabs.value.filter((tab) => !attach.isWatchedOnly(tab.id)).map(savedTabOf)
      }),
      saved.save
    )

    /**
     * Attaches to a machine again after its server was swapped: a drop with no live tab there
     * schedules no reconnect, and chats other apps start are only adopted on an attached machine.
     */
    const reattach = (machine: Machine) => attach.attach(machine)

    return {
      tabs,
      activeId,
      activeTab,
      finishRanks,
      tabFinishRanks,
      openNew,
      resume,
      loadHistory,
      send,
      sendCommand,
      sendHeldNow,
      sendAllHeldNow,
      isOffline,
      isSteering,
      ensureStarted,
      askClaude,
      refreshConnectors,
      reloadMcpConfig,
      restart,
      reloadHistory,
      hasQueued,
      interrupt,
      sendToBackground,
      answer,
      allowAlways,
      adjustPlan,
      answerQuestion,
      switchAccount,
      limitMove,
      moveAfterTurn,
      dismissLimit,
      queueRemove,
      queueSend,
      stopAndWait,
      suspend,
      wake,
      reattach,
      watchMachines: attach.watchMachines,
      isOnlyWatched: attach.isOnlyWatched,
      clearChat,
      setMuted,
      setContextWindow,
      restoreTabs,
      refreshRecent,
      close,
      closeOnMachine,
      reorder,
      moveTab,
      markUnseen,
      markSeen,
      lineUpByFinish
    }
  },
  // Saved through the small `savedTabs` store: the plugin would watch this one deeply.
  { persist: false }
)
