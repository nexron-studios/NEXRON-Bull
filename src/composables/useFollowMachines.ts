import { watch } from 'vue'
import { useAllRecentSessions } from '@/composables/useAllRecentSessions'
import { useChatStore } from '@/stores/chat'

/**
 * Opens the chats running on the other machines in the app window. The bridge names a browser every
 * machine it reaches; the window learns from the poll of the recent sessions which ones answer, so
 * one that was asleep, or was added while Bull is open, follows on its own.
 */
export const useFollowMachines = () => {
  const chat = useChatStore()
  const { answeredAt } = useAllRecentSessions()

  watch(
    answeredAt,
    (current, previous) => {
      for (const [machine, at] of current) if (at !== previous?.get(machine)) chat.follow(machine)
    },
    { immediate: true }
  )
}
