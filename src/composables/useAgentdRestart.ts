import { computed, ref, watch } from 'vue'
import { promiseTimeout, useIntervalFn } from '@vueuse/core'
import { useQueryClient } from '@tanstack/vue-query'
import { HELLO_TIMEOUT_MS, agentdService } from '@/api/services/agentd.service'
import { machineService } from '@/api/services/machine.service'
import { useStaleAgentd } from '@/composables/useStaleAgentd'
import { useChatStore } from '@/stores/chat'
import { useHeldPromptsStore } from '@/stores/heldPrompts'
import { useRemoteControlStore } from '@/stores/remoteControl'
import { isRestartable } from '@/utils/agentdRestart'
import type { ChatTabState } from '@/utils/chatTab'

/** How long every chat here must have been quiet: a reply read and answered at once keeps its Claude. */
const QUIET_MS = 60 * 1000
const CHECK_MS = 15 * 1000
/** An idle Claude exits at once when its input closes; past this something else went wrong. */
const STOP_TIMEOUT_MS = 15 * 1000

/**
 * Brings this computer's agentd server up to the app's build without the user's help. An app
 * update cannot replace the running server, and the server never goes idle while an open chat
 * keeps its Claude, so fixes in agentd stayed out (Jonas, 29.11.2026). Once every chat here has
 * been quiet for a minute, the idle ones stop their Claude (the next prompt resumes the session),
 * the server is swapped, and the next request starts the new one. Desktop app only.
 *
 * A start counts as a quiet minute already: a stale server means Bull was just updated or opened,
 * so nobody is halfway through a reply, and the new server comes in with the first check instead
 * of a minute later (Jonas, 10.12.2026). Restored chats start out ended, so a chat whose Claude
 * still works shows up as working once attached and takes the credit away.
 */
export const useAgentdRestart = () => {
  const { isStale } = useStaleAgentd()
  const chat = useChatStore()
  const held = useHeldPromptsStore()
  const remote = useRemoteControlStore()
  const queryClient = useQueryClient()

  let isRestarting = false

  const localTabs = computed(() => chat.tabs.filter((tab) => tab.machine === null))
  const isQuietTab = (tab: ChatTabState) =>
    isRestartable(tab, {
      hasHeld: held.heldOf(tab.id).length > 0,
      hasQueued: chat.hasQueued(tab.id),
      isRemote: remote.stateOf(tab.id) !== 'off'
    })
  const isQuiet = computed(() => localTabs.value.every(isQuietTab))
  const quietSince = ref<number | null>(isQuiet.value ? Date.now() - QUIET_MS : null)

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

  const stopIdle = async () => {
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
    }
  }

  const restart = async () => {
    isRestarting = true
    try {
      // Stopping the chats here would gain nothing while a chat it cannot stop keeps the server.
      if (await hasUnstoppableChats()) return
      if (await isShutdownArmed()) return
      await stopIdle()
      await machineService.restartLocalAgentd()
      await chat.reattach(null)
      await queryClient.invalidateQueries({ queryKey: ['agentd', 'hello'] })
    } catch (error) {
      // Something started meanwhile; the next quiet minute tries again.
      console.warn('agentd.restart_refused', { error })
    } finally {
      isRestarting = false
      // After a refusal the quiet minute starts over before the next try.
      quietSince.value = isQuiet.value ? Date.now() : null
    }
  }

  const check = () => {
    if (isRestarting || !isStale.value || quietSince.value === null) return
    if (Date.now() - quietSince.value < QUIET_MS) return
    void restart()
  }

  watch(isQuiet, (quiet) => {
    quietSince.value = quiet ? Date.now() : null
  })
  useIntervalFn(check, CHECK_MS)
}
