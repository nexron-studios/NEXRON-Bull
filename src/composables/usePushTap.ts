import { ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useChatNavigation } from '@/composables/useChatNavigation'
import { useChatStore } from '@/stores/chat'

/**
 * A tapped push opens its chat (`public/sw.js`): the running app gets `open_tab`, a new window
 * starts on `?tab=`. Either way the chat may not be there yet, since a browser keeps no tabs and
 * adopts them from the bridge after its start, so the wish waits until the tab shows up.
 */
const isOpenTabMessage = (data: unknown): data is { type: 'open_tab'; tab: string } =>
  typeof data === 'object' &&
  data !== null &&
  'type' in data &&
  data.type === 'open_tab' &&
  'tab' in data &&
  typeof data.tab === 'string'

export const usePushTap = (): void => {
  const { tabs } = storeToRefs(useChatStore())
  const { openChat } = useChatNavigation()
  // Read here, before the chat page drops a `?tab=` it does not know yet.
  const pending = ref(new URLSearchParams(window.location.search).get('tab'))

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event: MessageEvent<unknown>) => {
      if (isOpenTabMessage(event.data)) pending.value = event.data.tab
    })
    navigator.serviceWorker.startMessages()
  }

  watch(
    [pending, () => tabs.value.map((tab) => tab.id).join()],
    ([id]) => {
      if (!id || !tabs.value.some((tab) => tab.id === id)) return
      pending.value = null
      openChat(id)
    },
    { immediate: true }
  )
}
