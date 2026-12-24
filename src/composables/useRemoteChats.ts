import { watch } from 'vue'
import { useMachines } from '@/composables/useAgentdCatalog'
import { useChatStore } from '@/stores/chat'

/**
 * Shows the chats running on every machine in Bull's list, also when it changes. For the app
 * window only: a browser hears its machines from the bridge.
 */
export const useRemoteChats = () => {
  const { data: machines } = useMachines()
  const chat = useChatStore()

  watch(machines, (names) => names && chat.watchMachines(names), { immediate: true })
}
