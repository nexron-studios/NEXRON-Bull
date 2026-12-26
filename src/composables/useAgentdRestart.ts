import { computed, onScopeDispose, watch } from 'vue'
import { promiseTimeout } from '@vueuse/core'
import { useQueryClient } from '@tanstack/vue-query'
import { HELLO_TIMEOUT_MS, agentdService } from '@/api/services/agentd.service'
import { machineService } from '@/api/services/machine.service'
import { quotaKey } from '@/composables/useQuota'
import { useStaleAgentd } from '@/composables/useStaleAgentd'
import { useChatStore } from '@/stores/chat'
import { useHeldPromptsStore } from '@/stores/heldPrompts'
import { useRemoteControlStore } from '@/stores/remoteControl'
import { hasPendingWakeup, isRestartable } from '@/utils/agentdRestart'
import type { ChatTabState } from '@/utils/chatTab'

/**
 * How long every chat here must have been idle: Claude starts a turn by itself right after a
 * background task ended, and a held message goes out as a turn ends.
 */
const SETTLE_MS = 3 * 1000
/** After a try that something held up. */
const RETRY_MS = 15 * 1000
/** An idle Claude exits at once when its input closes; past this something else went wrong. */
const STOP_TIMEOUT_MS = 15 * 1000

/**
 * Brings this computer's agentd server up to the app's build without the user's help. An app
 * update cannot replace the running server, and the server never goes idle while an open chat
 * keeps its Claude, so fixes in agentd stayed out (Jonas, 29.11.2026). As soon as no chat here
 * works (Jonas, 26.12.2026; it was a quiet minute before), the idle ones stop their Claude, the
 * server is swapped, and their Claude resumes on the new one. That brings back what it had
 * scheduled (`CronCreate`); a self-paced loop would not come back, so the swap waits for it.
 * Desktop app only.
 */
export const useAgentdRestart = () => {
  const { isStale } = useStaleAgentd()
  const chat = useChatStore()
  const held = useHeldPromptsStore()
  const remote = useRemoteControlStore()
  const queryClient = useQueryClient()

  let isRestarting = false
  /** Once per app start: a server that still reads stale after its swap must not swap forever. */
  let isSwapped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const localTabs = computed(() => chat.tabs.filter((tab) => tab.machine === null))
  const isQuietTab = (tab: ChatTabState) =>
    isRestartable(tab, {
      hasHeld: held.heldOf(tab.id).length > 0,
      hasQueued: chat.hasQueued(tab.id),
      isRemote: remote.stateOf(tab.id) !== 'off'
    })
  const isQuiet = computed(() => localTabs.value.every(isQuietTab))
  const isDue = computed(() => isStale.value && isQuiet.value)

  /**
   * Whether the server runs Claude for a chat this window cannot stop: another app's (the phone's,
   * say), or one of its own that reads ended here because it is not attached (yet), as restored
   * tabs right after the start.
   */
  const hasUnstoppableChats = async () => {
    const { tabs } = await agentdService.ask<'running'>({ op: 'running' }, null, HELLO_TIMEOUT_MS)
    const stoppable = new Set(
      localTabs.value.filter((tab) => tab.status !== 'ended').map((tab) => tab.id)
    )
    return tabs.some((id) => !stoppable.has(id))
  }

  /** The armed shutdown lives in the server only; an agentd from before `power` has none. */
  const isShutdownArmed = () =>
    agentdService.ask<'power'>({ op: 'power' }, null, HELLO_TIMEOUT_MS).then(
      (power) => power.is_shutdown_armed,
      () => false
    )

  /** What the swap would cut off although no chat works: nothing is stopped before this is clear. */
  const isHeldUp = async () => {
    if (agentdService.hasOpenChange(null)) return true
    if (localTabs.value.some((tab) => tab.status !== 'ended' && hasPendingWakeup(tab, Date.now())))
      return true
    return (await hasUnstoppableChats()) || (await isShutdownArmed())
  }

  /** Stops the idle chats' Claude and notes each in `stopped`, also when a later one refuses. */
  const stopIdle = async (stopped: string[]) => {
    for (const { id } of localTabs.value) {
      // Read again for each: a prompt held or sent meanwhile keeps the chat as it is.
      const tab = chat.tabs.find((t) => t.id === id)
      if (!tab || tab.status === 'ended') continue
      if (!isQuietTab(tab)) throw new Error(`chat ${id} got busy`)
      await Promise.race([
        chat.stopAndWait(id),
        promiseTimeout(STOP_TIMEOUT_MS).then(() => {
          throw new Error(`Claude in chat ${id} did not stop`)
        })
      ])
      stopped.push(id)
    }
  }

  /** Not awaited: a chat that cannot start says so itself and must not hold up the others. */
  const resume = (stopped: string[]) => {
    for (const id of stopped)
      chat.ensureStarted(id).catch((error: unknown) => {
        console.warn('agentd.resume_failed', { id, error })
      })
  }

  const restart = async () => {
    isRestarting = true
    const stopped: string[] = []
    try {
      if (await isHeldUp()) return
      await stopIdle(stopped)
      if (agentdService.hasOpenChange(null)) throw new Error('a change started meanwhile')
      await machineService.restartLocalAgentd()
      isSwapped = true
    } catch (error) {
      // Something started meanwhile; the next try follows.
      console.warn('agentd.restart_refused', { error })
    } finally {
      // Before the reattach, which drops another app's chat that reads ended.
      resume(stopped)
      isRestarting = false
      if (!isSwapped) plan(RETRY_MS)
    }
    if (!isSwapped) return
    await chat.reattach(null).catch((error: unknown) => {
      console.warn('agentd.reattach_failed', { error })
    })
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['agentd', 'hello'] }),
      // The new server may know more of the quota than the old one did.
      queryClient.invalidateQueries({ queryKey: quotaKey(null) })
    ])
  }

  const plan = (delay: number) => {
    clearTimeout(timer)
    if (!isDue.value || isRestarting || isSwapped) return
    timer = setTimeout(() => void restart(), delay)
  }

  watch(isDue, () => plan(SETTLE_MS), { immediate: true })
  onScopeDispose(() => clearTimeout(timer))
}
