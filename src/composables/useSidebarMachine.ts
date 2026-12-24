import { computed, watch } from 'vue'
import {
  StorageSerializers,
  createSharedComposable,
  tryOnScopeDispose,
  useStorage
} from '@vueuse/core'
import { useQueryClient } from '@tanstack/vue-query'
import { storeToRefs } from 'pinia'
import { agentdService, type Machine } from '@/api/services/agentd.service'
import { isUnreachableError } from '@/api/agentdErrors'
import { recentKey, useMachines } from '@/composables/useAgentdCatalog'
import { useAllRecentSessions } from '@/composables/useAllRecentSessions'
import { useMachineNames } from '@/composables/useMachineNames'
import { useIsPhone } from '@/composables/useViewport'
import { useChatStore } from '@/stores/chat'
import { useTerminalStore } from '@/stores/terminals'
import type { ChatTabState } from '@/utils/chatTab'
import type { MachineSegment } from '@/utils/machineTabs'

/** Tab value for this computer; Reka tabs cannot hold null. */
export const THIS_MACHINE = 'this'
const MACHINE_STORAGE_KEY = 'bull.sidebar.machine'
const KNOWN_HOSTS_STORAGE_KEY = 'bull.sidebar.knownHosts'

/** What stands where the machine switch goes: nothing while there is only this computer. */
export type SwitcherKind = 'pending' | 'tabs' | 'none'

/**
 * Which machine the sidebar and the tab bar show; the chat on screen is always one of it. Shared:
 * panel and rail ask at the same time, and the hosts, segments and per-machine tabs are worked out
 * once (the tabs on every streamed token).
 */
export const useSidebarMachine = createSharedComposable(() => {
  const { nameOf } = useMachineNames()
  const { tabs, activeId, activeTab } = storeToRefs(useChatStore())
  const {
    tabs: terminalTabs,
    activeTabId: activeTerminalId,
    activeTab: activeTerminal
  } = storeToRefs(useTerminalStore())
  const isPhone = useIsPhone()
  const machines = useMachines()
  // Not followed from another browser tab: that would swap the tab bar under the chat shown here.
  const storedMachine = useStorage(MACHINE_STORAGE_KEY, THIS_MACHINE, undefined, {
    listenToStorageChanges: false
  })
  // The hosts of the last list that arrived; `null` until one ever did. While the list loads or
  // after it failed, the switcher shows these, so it neither jumps in nor vanishes.
  const knownHosts = useStorage<string[] | null>(KNOWN_HOSTS_STORAGE_KEY, null, undefined, {
    serializer: StorageSerializers.object
  })

  /** The chat last on screen on each machine, to come back to. */
  const lastChats = new Map<Machine, string>()

  // Hosts from ~/.ssh/config (or the last known ones) plus every host a chat or terminal runs on, so
  // a remote tab always keeps its segment and the switcher never hides the way back.
  const hosts = computed(() => [
    ...new Set([
      ...(machines.data.value ?? knownHosts.value ?? []),
      ...[...tabs.value, ...terminalTabs.value].flatMap((tab) => (tab.machine ? [tab.machine] : []))
    ])
  ])
  // A stored host that is not known (yet, or any more) shows this computer instead.
  const machineKey = computed({
    get: () => (hosts.value.includes(storedMachine.value) ? storedMachine.value : THIS_MACHINE),
    set: (key: string) => {
      if (key === machineKey.value) return
      storedMachine.value = key
      // On a phone the list is the screen; picking a machine there opens no chat.
      if (!isPhone.value) showLastChat()
    }
  })
  const machine = computed(() => (machineKey.value === THIS_MACHINE ? null : machineKey.value))
  const segments = computed<MachineSegment[]>(() => [
    { key: THIS_MACHINE, machine: null, label: nameOf(null) },
    ...hosts.value.map((host) => ({ key: host, machine: host, label: nameOf(host) }))
  ])
  const machineLabel = computed(
    () => segments.value.find((segment) => segment.key === machineKey.value)?.label ?? ''
  )
  // Only the very first start has nothing to show yet; afterwards the known hosts stand in.
  const switcherKind = computed<SwitcherKind>(() => {
    const count = segments.value.length
    if (machines.isPending.value && knownHosts.value === null && count < 2) return 'pending'
    return count > 1 ? 'tabs' : 'none'
  })
  // Asked in the background, so a machine that is off says so before anyone taps it. The quota
  // polls every machine as well, so this opens no connection of its own.
  const recents = useAllRecentSessions()
  const queryClient = useQueryClient()
  const listErrors = recents.errors
  const unreachable = computed(
    () =>
      new Set<Machine>(
        [...listErrors.value].flatMap(([host, error]) => (isUnreachableError(error) ? [host] : []))
      )
  )
  // A phone's socket that dropped failed every question on it: ask again once it is back, not only
  // at the next poll.
  tryOnScopeDispose(
    agentdService.onReady(() => {
      if (unreachable.value.size) void recents.refetch()
    })
  )
  // A tab there reports, so the machine is back (its chats attached again, or it woke up): ask at
  // once, or a chat waiting on it would stay hidden behind "not reachable" until the next poll.
  // Its last known status alone proves nothing: it outlives a machine that fell asleep.
  tryOnScopeDispose(
    agentdService.onEvent((event) => {
      if (!unreachable.value.size || !('tab' in event)) return
      const tab = tabs.value.find(({ id }) => id === event.tab)
      if (!tab || !unreachable.value.has(tab.machine)) return
      // Not cancelling: a streaming reply sends an event per token.
      void queryClient.refetchQueries(
        { queryKey: recentKey(tab.machine) },
        { cancelRefetch: false }
      )
    })
  )
  // One pass over the tabs for all segments; it runs on every streamed token.
  const tabsByMachine = computed(() => {
    const byMachine = new Map<string | null, ChatTabState[]>()
    for (const tab of tabs.value) {
      const list = byMachine.get(tab.machine)
      if (list) list.push(tab)
      else byMachine.set(tab.machine, [tab])
    }
    return byMachine
  })

  const showLastChat = () => {
    const open = tabsByMachine.value.get(machine.value) ?? []
    const last = open.find((tab) => tab.id === lastChats.get(machine.value)) ?? open.at(-1)
    activeTerminalId.value = null
    activeId.value = last?.id ?? null
  }

  watch(
    () => machines.data.value,
    (hostList) => {
      if (hostList) knownHosts.value = hostList
    }
  )
  // A first list that fails leaves nothing to stand in; the next start then shows no placeholder
  // instead of one that would jump away again.
  watch(
    () => machines.isError.value,
    (isError) => {
      if (isError && knownHosts.value === null) knownHosts.value = []
    }
  )

  // A chat or terminal opened from anywhere (overview, notification, settings) brings its machine
  // along, also right after opening. A terminal that was closed leaves its machine in place: the
  // chat behind it may be one of another.
  watch(
    [() => activeTab.value?.id, () => activeTerminal.value?.id],
    (_ids, [, oldTerminalId]) => {
      const tab = activeTab.value
      const isTerminalClosed =
        !!oldTerminalId && !terminalTabs.value.some((entry) => entry.id === oldTerminalId)
      if (isTerminalClosed && !activeTerminal.value && !isPhone.value) {
        if (tab?.machine !== machine.value) showLastChat()
        return
      }
      if (tab) lastChats.set(tab.machine, tab.id)
      const shown = activeTerminal.value ?? tab
      if (shown) storedMachine.value = shown.machine ?? THIS_MACHINE
    },
    { immediate: true }
  )

  return {
    machineKey,
    machine,
    machineLabel,
    segments,
    tabsByMachine,
    listErrors,
    unreachable,
    switcherKind
  }
})
