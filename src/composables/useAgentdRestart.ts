import { computed, ref, watch } from 'vue'
import { useIntervalFn } from '@vueuse/core'
import { useQueryClient } from '@tanstack/vue-query'
import { machineService } from '@/api/services/machine.service'
import { useStaleAgentd } from '@/composables/useStaleAgentd'
import { useChatStore } from '@/stores/chat'
import { useHeldPromptsStore } from '@/stores/heldPrompts'
import { isRestartable } from '@/utils/agentdRestart'

/** How long every chat here must have been quiet: a reply read and answered at once keeps its Claude. */
const QUIET_MS = 60 * 1000
const CHECK_MS = 15 * 1000

/**
 * Brings this computer's agentd server up to the app's build without the user's help. An app
 * update cannot replace the running server, and the server never goes idle while an open chat
 * keeps its Claude, so fixes in agentd stayed out (Jonas, 29.11.2026). Once every chat here has
 * been quiet for a minute, the idle ones stop their Claude (the next prompt resumes the session),
 * the server is swapped, and the next request starts the new one. Desktop app only.
 */
export const useAgentdRestart = () => {
  const { isStale } = useStaleAgentd()
  const chat = useChatStore()
  const held = useHeldPromptsStore()
  const queryClient = useQueryClient()

  const quietSince = ref<number | null>(null)
  let isRestarting = false

  const localTabs = computed(() => chat.tabs.filter((tab) => tab.machine === null))
  const isQuiet = computed(() =>
    localTabs.value.every((tab) =>
      isRestartable(tab, {
        hasHeld: held.heldOf(tab.id).length > 0,
        hasQueued: chat.hasQueued(tab.id)
      })
    )
  )

  const restart = async () => {
    isRestarting = true
    try {
      for (const tab of localTabs.value) {
        if (tab.status === 'idle') await chat.stopAndWait(tab.id)
      }
      await machineService.restartLocalAgentd()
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

  watch(
    isQuiet,
    (quiet) => {
      quietSince.value = quiet ? Date.now() : null
    },
    { immediate: true }
  )
  useIntervalFn(check, CHECK_MS)
}
