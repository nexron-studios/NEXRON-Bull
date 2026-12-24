import type { Ref } from 'vue'
import {
  AgentdDisconnectedError,
  AgentdTimeoutError,
  type Machine
} from '@/api/services/agentd.service'
import { bridgeService } from '@/api/services/bridge.service'
import i18n from '@/i18n'
import { handleError } from '@/lib/error'
import type { LastKnownChat } from '@/lib/lastKnown'
import { isDesktopApp } from '@/lib/platform'
import { runningTabsOn } from '@/lib/runningTabs'
import { useDraftStore } from '@/stores/drafts'
import { useHeldPromptsStore } from '@/stores/heldPrompts'
import { useShellRunsStore } from '@/stores/shellRuns'
import { useWatchedTabsStore } from '@/stores/watchedTabs'
import { newTab, type ChatTabState, type SavedTab } from '@/utils/chatTab'
import { NO_LIVE_BLOCK } from '@/utils/liveStream'

const RECONNECT_FIRST_MS = 250
const RECONNECT_MAX_MS = 30_000

/**
 * Where the app stands with one machine. `delay` is the wait before the next try once a try
 * failed; `null` while nothing failed yet.
 */
type MachineLink =
  | { state: 'attaching'; promise: Promise<void>; delay: number | null }
  | { state: 'attached' }
  | { state: 'waiting'; delay: number; timer: ReturnType<typeof setTimeout> }
  | { state: 'failed'; delay: number }

/** What the chat store lends: its tabs and the steps that reopen one. */
export interface ChatAttachDeps {
  tabs: Ref<ChatTabState[]>
  activeId: Ref<string | null>
  tabOf: (id: string) => ChatTabState | undefined
  update: (id: string, change: (tab: ChatTabState) => ChatTabState) => void
  start: (tab: ChatTabState) => void
  loadHistory: (id: string) => Promise<void>
  /** Brings a chat on screen up to date without emptying it first. */
  refreshHistory: (id: string) => Promise<void>
  /** Tabs that show the copy a phone kept, until their machine answers. */
  lastKnown: Set<string>
  /** Prompts that will not reach Claude go back to the composer. */
  giveBack: (id: string) => void
  /** A prompt Claude took up while nobody listened. */
  forgetDraft: (id: string, uuid: string) => void
  /** Another app removed the tab: it leaves this one too. */
  dropRemoved: (id: string) => void
  /** The tab leaves this app only; `isMachineGone` asks its machine nothing more. */
  drop: (id: string, isMachineGone?: boolean) => void
}

/** In a browser the machine without a name is the bridge's, not the device in hand. */
export const disconnectedNoticeOf = (machine: Machine) => {
  const name = machine ?? bridgeService.state.host
  return name
    ? i18n.global.t('chat.disconnected', { machine: name })
    : i18n.global.t('chat.disconnected_local')
}

/** Ended here only because its machine went away: Claude still runs there. */
export const isDisconnected = (tab: Pick<ChatTabState, 'status' | 'notice' | 'machine'>) =>
  tab.status === 'ended' && tab.notice === disconnectedNoticeOf(tab.machine)

/**
 * Attaching to the tabs whose Claude runs on a machine: on start, after a lost connection, and
 * also to the tabs other apps started there. Claude outlives the app on every machine, so a tab here
 * is only a view onto it.
 */
export const useChatAttach = ({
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
  dropRemoved,
  drop
}: ChatAttachDeps) => {
  const links = new Map<Machine, MachineLink>()
  /** The app window's other machines: kept attached without a tab there, to show what starts. */
  const watched = new Set<Machine>()

  /**
   * Opens the tabs another app started; a tab opened meanwhile by a second ask is left out, since
   * every answer was computed against the tabs from before its own wait.
   */
  const openAdopted = (adopted: SavedTab[]): ChatTabState[] => {
    const watchedTabs = useWatchedTabsStore()
    const opened = adopted
      .filter((tab) => !tabOf(tab.id) && !watchedTabs.isClosed(tab.id))
      .map(newTab)
    if (!opened.length) return opened
    tabs.value = [...tabs.value, ...opened]
    watchedTabs.markAdopted(opened.map((tab) => tab.id))
    return opened
  }

  /**
   * The tabs whose Claude still runs on the machine; opens the ones new here and drops the ones
   * another app removed while this one was away.
   */
  const runningOn = async (machine: Machine): Promise<string[]> => {
    // A kept copy counts as unknown: its title, session and model may have changed since.
    const known = new Set(tabs.value.map((tab) => tab.id).filter((id) => !lastKnown.has(id)))
    const { running, adopted, closed } = await runningTabsOn(machine, known)
    for (const id of closed) if (tabOf(id)) dropRemoved(id)
    for (const fields of adopted)
      if (lastKnown.has(fields.id))
        update(fields.id, (tab) => ({
          ...tab,
          ...fields,
          // Empty when the starting app sent none; the tab may know better.
          title: fields.title || tab.title,
          account: fields.account || tab.account,
          messages: tab.sessionId === fields.sessionId ? tab.messages : []
        }))
    openAdopted(adopted)
    return running
  }

  /** Opens the chats a phone kept, read-only until their machine answers. */
  const restoreLastKnown = (chats: LastKnownChat[]) => {
    openAdopted(chats.map((chat) => chat.tab))
    const messagesOf = new Map(chats.map(({ tab, messages }) => [tab.id, messages]))
    tabs.value = tabs.value.map((tab) => {
      lastKnown.add(tab.id)
      const messages = messagesOf.get(tab.id) ?? []
      return {
        ...tab,
        messages,
        history: messages.length ? 'loaded' : tab.history,
        notice: disconnectedNoticeOf(tab.machine)
      }
    })
  }

  const hasUnsent = (id: string) => {
    const draft = useDraftStore().drafts[id]
    return (
      useHeldPromptsStore().heldOf(id).length > 0 ||
      useShellRunsStore().runsOf(id).length > 0 ||
      (!!draft &&
        (!!draft.text.trim() ||
          draft.images.length > 0 ||
          draft.pastes.length > 0 ||
          draft.readingCount > 0))
    )
  }

  /** An ended chat of another app nobody needs here: not the open one, nothing typed is lost. */
  const isLeftBehind = ({ id, status }: Pick<ChatTabState, 'id' | 'status'>) =>
    status === 'ended' && isWatchedOnly(id) && id !== activeId.value && !hasUnsent(id)

  const attachTo = async (machine: Machine) => {
    const running = await runningOn(machine)
    const notice = disconnectedNoticeOf(machine)
    for (const tab of tabs.value.filter((t) => t.machine === machine)) {
      // A kept tab may still name the bridge as it was called last time.
      if (tab.notice === notice || lastKnown.has(tab.id))
        update(tab.id, (t) => ({ ...t, notice: null }))
      if (!running.includes(tab.id)) {
        // Claude is gone there; a tab that is starting again keeps its queued prompts.
        if (tab.status === 'ended') giveBack(tab.id)
        // Another app's chat that ended meanwhile goes.
        if (isLeftBehind(tab)) drop(tab.id)
        else if (!lastKnown.has(tab.id)) continue
        else if (tab.messages.length) void refreshHistory(tab.id)
        else lastKnown.delete(tab.id)
        continue
      }
      // Messages written while nobody listened are only in the transcript, with every prompt
      // Claude took up meanwhile; the others it echoes once it gets to them.
      tab.pending.forEach((prompt) => forgetDraft(tab.id, prompt.uuid))
      void refreshHistory(tab.id)
      start(tab)
    }
  }

  /**
   * One attach per machine at a time: a lost bridge socket asks through its `disconnected` events
   * and again once it is back; two would load every history twice.
   */
  const attach = (machine: Machine): Promise<void> => {
    const link = links.get(machine)
    if (link?.state === 'attaching') return link.promise
    if (link?.state === 'waiting') clearTimeout(link.timer)
    const delay = link?.state === 'waiting' || link?.state === 'failed' ? link.delay : null
    const promise = attachTo(machine).then(
      () => void links.set(machine, { state: 'attached' }),
      (error: unknown) => {
        if (delay === null) links.delete(machine)
        else links.set(machine, { state: 'failed', delay })
        throw error
      }
    )
    links.set(machine, { state: 'attaching', promise, delay })
    return promise
  }

  const isRetrying = (machine: Machine) => {
    const link = links.get(machine)
    if (!link || link.state === 'attached') return false
    return link.state !== 'attaching' || link.delay !== null
  }

  const hasTabsOn = (machine: Machine) => tabs.value.some((tab) => tab.machine === machine)

  // A try still running decides by its own outcome; one already waiting keeps its time.
  const scheduleReconnect = (machine: Machine) => {
    const link = links.get(machine)
    if (!watched.has(machine) && !hasTabsOn(machine)) {
      if (link?.state === 'waiting') clearTimeout(link.timer)
      if (link?.state !== 'attaching') links.delete(machine)
      return
    }
    if (link?.state === 'waiting' || link?.state === 'attaching') return
    // Nothing here waits for a machine only watched. Asking at once would also start its old agentd
    // again while another window replaces it.
    const firstWait = hasTabsOn(machine) ? RECONNECT_FIRST_MS : RECONNECT_MAX_MS
    const wait = link?.state === 'failed' ? link.delay : firstWait
    // A failed try is recovered by the next one; the notice already tells the user.
    const timer = setTimeout(() => attach(machine).catch(() => scheduleReconnect(machine)), wait)
    links.set(machine, { state: 'waiting', delay: Math.min(wait * 2, RECONNECT_MAX_MS), timer })
  }

  /** Attaches every machine with tabs here, and `others` besides (see the transport's `onReady`). */
  const attachAll = (others: Machine[]) => {
    // The bridge names every machine it reaches; asking it for one it no longer has only fails.
    const isGone = (machine: Machine) => !isDesktopApp() && !others.includes(machine)
    for (const tab of tabs.value) if (isGone(tab.machine) && isLeftBehind(tab)) drop(tab.id)
    const own = tabs.value.map((tab) => tab.machine).filter((machine) => !isGone(machine))
    for (const machine of new Set([...own, ...others]))
      attach(machine).catch((error: unknown) => {
        // A machine that is not reachable yet is tried again until its tabs can attach.
        if (error instanceof AgentdDisconnectedError || watched.has(machine))
          scheduleReconnect(machine)
        else handleError(error)
      })
  }

  /**
   * The app window's machine list: attaches to each new one, and leaves one taken off the list
   * along with the tabs only watched there (see `isOnlyWatched`). Their Claude keeps running.
   */
  const watchMachines = (machines: Machine[]) => {
    for (const machine of [...watched].filter((known) => !machines.includes(known))) {
      watched.delete(machine)
      const left = tabs.value.filter((tab) => tab.machine === machine && isOnlyWatched(tab.id))
      left.forEach((tab) => drop(tab.id, true))
      if (!hasTabsOn(machine)) scheduleReconnect(machine)
    }
    for (const machine of machines.filter((name) => !watched.has(name))) {
      watched.add(machine)
      // Its tabs may have attached it already. One that is off is tried again until it answers;
      // the sidebar says so meanwhile.
      if (!links.has(machine)) attach(machine).catch(() => scheduleReconnect(machine))
    }
  }

  /** Claude keeps running on that machine; the app attaches again once it reaches it. */
  const markDisconnected = (machine: Machine) => {
    const wasRetrying = isRetrying(machine)
    if (links.get(machine)?.state === 'attached') links.delete(machine)
    const notice = disconnectedNoticeOf(machine)
    const wasLive = tabs.value.some((tab) => tab.machine === machine && tab.status !== 'ended')
    tabs.value = tabs.value.map((tab) =>
      tab.machine === machine && tab.status !== 'ended'
        ? {
            ...tab,
            status: 'ended',
            statusBeforeMove: null,
            live: NO_LIVE_BLOCK,
            turn: null,
            permissions: [],
            notice
          }
        : tab
    )
    if (wasLive || wasRetrying || watched.has(machine)) scheduleReconnect(machine)
  }

  const adoptStartedOn = async (machine: Machine) => {
    const known = new Set(tabs.value.map((tab) => tab.id))
    const { adopted } = await runningTabsOn(machine, known)
    for (const tab of openAdopted(adopted)) {
      void loadHistory(tab.id)
      start(tab)
    }
  }

  /**
   * Another app started a tab this one has none for: open it too and attach. Only the new ones;
   * attaching again to the others would reload their chats. The event does not say its machine,
   * but only an attached one can have sent it. Each is asked on its own: one that went away
   * meanwhile keeps no other machine's tab closed.
   */
  const adoptStarted = async () => {
    const attached = [...links].flatMap(([machine, link]) =>
      link.state === 'attached' ? [machine] : []
    )
    const results = await Promise.allSettled(attached.map(adoptStartedOn))
    for (const result of results) {
      if (result.status === 'fulfilled') continue
      const error: unknown = result.reason
      // Its `disconnected` reattaches it, and that adopts its new tabs as well.
      if (error instanceof AgentdDisconnectedError || error instanceof AgentdTimeoutError) continue
      handleError(error)
    }
  }

  /** Another app started this tab; this one only watches it and does not save it. */
  const isWatchedOnly = (id: string) => useWatchedTabsStore().isAdopted(id)

  /** Another app's tab with nothing typed here, so it can leave this app and lose nothing. */
  const isOnlyWatched = (id: string) => isWatchedOnly(id) && !hasUnsent(id)

  /**
   * Closed here: never opened again while its Claude still runs, as it does until the undo is gone.
   * In the app window one that is undone, or whose stop failed, may come back (`allowAgain`).
   */
  const forgetClosed = (id: string) => useWatchedTabsStore().markClosed(id)
  const allowAgain = (id: string) => {
    if (isDesktopApp()) useWatchedTabsStore().unmarkClosed(id)
  }

  return {
    restoreLastKnown,
    attach,
    attachAll,
    watchMachines,
    markDisconnected,
    adoptStarted,
    isWatchedOnly,
    isOnlyWatched,
    forgetClosed,
    allowAgain
  }
}
