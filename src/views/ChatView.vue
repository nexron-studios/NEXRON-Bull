<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { PanelLeftOpen, Plus } from '@lucide/vue'
import { onKeyStroke } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { isDesktopApp } from '@/lib/platform'
import NchClawdEmpty from '@/components/common/NchClawdEmpty.vue'
import NchIconButton from '@/components/common/NchIconButton.vue'
import NchThemeToggle from '@/components/common/NchThemeToggle.vue'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'
import ChatNewDialog from '@/components/chat/ChatNewDialog.vue'
import ChatPaneSwitch from '@/components/chat/ChatPaneSwitch.vue'
import ChatNotifyToggle from '@/components/chat/ChatNotifyToggle.vue'
import ChatPhoneScreen from '@/components/chat/ChatPhoneScreen.vue'
import ChatSideColumns from '@/components/chat/ChatSideColumns.vue'
import ChatTabBar from '@/components/chat/ChatTabBar.vue'
import NavBottomBar from '@/components/nav/NavBottomBar.vue'
import NavRoutePage from '@/components/nav/NavRoutePage.vue'
import PanelToggle from '@/components/panel/PanelToggle.vue'
import PowerMenu from '@/components/power/PowerMenu.vue'
import PreviewSheet from '@/components/preview/PreviewSheet.vue'
import PreviewToggle from '@/components/preview/PreviewToggle.vue'
import SessionRail from '@/components/session/SessionRail.vue'
import SessionResizeHandle from '@/components/session/SessionResizeHandle.vue'
import SessionConfirmDialog from '@/components/session/SessionConfirmDialog.vue'
import SessionSidebar from '@/components/session/SessionSidebar.vue'
import SettingsLink from '@/components/settings/SettingsLink.vue'
import TerminalDrawer from '@/components/terminal/TerminalDrawer.vue'
import TerminalPhoneScreen from '@/components/terminal/TerminalPhoneScreen.vue'
import TerminalTabPane from '@/components/terminal/TerminalTabPane.vue'
import { useBullSlashCommands } from '@/composables/useBullSlashCommands'
import { useChatNavigation } from '@/composables/useChatNavigation'
import { useFinishTracking } from '@/composables/useFinishTracking'
import { useChatColumns } from '@/composables/useChatColumns'
import { useLimitPolicySync } from '@/composables/useLimitPolicySync'
import { usePhoneChatHistory } from '@/composables/usePhoneChatHistory'
import { usePhonePush } from '@/composables/usePhonePush'
import { useSidebarLayout } from '@/composables/useSidebarLayout'
import { useSidebarMachine } from '@/composables/useSidebarMachine'
import { useTabNotifications } from '@/composables/useTabNotifications'
import { useTerminals } from '@/composables/useTerminals'
import { useIsNarrow, useIsPhone } from '@/composables/useViewport'
import { useChatStore } from '@/stores/chat'
import { usePreviewStore } from '@/stores/preview'
import { useSessionActionsStore } from '@/stores/sessionActions'
import { foregroundShellOf } from '@/utils/activity'
import { useTerminalStore } from '@/stores/terminals'
import { targetOfTab } from '@/utils/sessionActions'
import {
  isNewSessionShortcut,
  isNewTerminalShortcut,
  isSidebarShortcut,
  isTerminalDrawerShortcut
} from '@/utils/shortcuts'
import { RAIL_WIDTH } from '@/utils/sidebarLayout'

const isNewOpen = ref(false)
const isDrawerOpen = ref(false)
const hasSearchOnOpen = ref(false)

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const chat = useChatStore()
const { tabs, activeId, activeTab } = storeToRefs(chat)
const terminals = useTerminalStore()
const {
  tabs: terminalTabs,
  activeTabId: shownTerminalId,
  activeTab: shownTerminal
} = storeToRefs(terminals)
// The tab bar goes with the sidebar: only the chats and terminals of the machine picked there.
const { machine, machineKey, tabsByMachine } = useSidebarMachine()
const isNarrow = useIsNarrow()
const isPhone = useIsPhone()
const {
  layout,
  savedLayout,
  size,
  panelWidth,
  windowWidth,
  preview,
  resize,
  toggleRail,
  showPanel
} = useSidebarLayout()
useTabNotifications()
usePhoneChatHistory()
useLimitPolicySync()
useBullSlashCommands()
const { isChatRoute, shownChatId, openChat } = useChatNavigation()
const { dragProgress, isInstant, underClass, underStyle, leaveSwiped } = usePhonePush(
  () => isChatRoute.value
)
const { here, openHere, toggleDrawer } = useTerminals(machine)

const isChatShown = computed(() => isNarrow.value || layout.value !== 'full')
// The drawer covers the chat on a narrow window: what finishes under it is not seen.
useFinishTracking(() => (isChatShown.value && !isDrawerOpen.value ? shownChatId.value : null))
/** The chat on screen: on the chat page, not covered by a terminal tab */
const shownChatTab = computed(() =>
  isChatRoute.value && !shownTerminal.value ? activeTab.value : null
)
const previewStore = usePreviewStore()
// Preview and info panel right of the chat; the drawer of a narrow window takes no room.
const { panel: infoPanel, preview: previewColumn } = useChatColumns(
  windowWidth,
  () => {
    if (isNarrow.value) return 0
    return layout.value === 'rail' ? RAIL_WIDTH : panelWidth.value
  },
  () => !!shownChatTab.value && isChatShown.value
)
const asideWidth = computed(() => {
  if (layout.value === 'rail') return `${RAIL_WIDTH}px`
  return layout.value === 'panel' ? `${panelWidth.value}px` : undefined
})

// A new session is a chat: from another page the dialog opens over the chat it will start.
const openNew = () => {
  isDrawerOpen.value = false
  isNewOpen.value = true
  if (!isChatRoute.value) void router.push({ name: 'chat' })
}
const toggleSidebar = () => {
  // A phone has no sidebar to toggle: the list is its home screen.
  if (isPhone.value) return
  if (isNarrow.value) isDrawerOpen.value = !isDrawerOpen.value
  else toggleRail()
}
// The chat comes back as soon as a session is picked from the full-width overview, the drawer
// or while another page is shown.
const handleOpened = () => {
  isDrawerOpen.value = false
  // Also for the chat that was already active behind a terminal tab.
  shownTerminalId.value = null
  // The drawer leaves the saved desktop layout alone.
  if (!isNarrow.value && layout.value === 'full') showPanel()
  if (!isChatRoute.value) void router.push({ name: 'chat' })
}
// The tab's close button always asks before the chat is removed; on a phone it then goes back to
// the list.
const sessionActions = useSessionActionsStore()
const removeTab = (id: string) => {
  const tab = chat.tabs.find((open) => open.id === id)
  if (tab) sessionActions.requestRemove(targetOfTab(tab))
}
// Also when that tab was already the shown one behind another page.
const showTerminal = (id: string) => {
  shownTerminalId.value = id
  if (!isChatRoute.value) void router.push({ name: 'chat' })
}
// Rail and panel swap while the edge glides: the old one keeps its own width as it fades out.
const holdGlideWidth = (el: Element) => {
  if (el instanceof HTMLElement) el.style.setProperty('--glide-width', `${el.offsetWidth}px`)
}
const searchFromRail = async () => {
  hasSearchOnOpen.value = true
  showPanel()
  await nextTick()
  hasSearchOnOpen.value = false
}

onKeyStroke(isNewSessionShortcut, (event) => {
  event.preventDefault()
  openNew()
})
// Ctrl+B is Claude Code's key for "run this shell in the background"; while a shell runs in the
// chat on screen it does that, otherwise it folds the sidebar as before.
onKeyStroke(isSidebarShortcut, (event) => {
  event.preventDefault()
  const tab = shownChatTab.value
  const shell = tab ? foregroundShellOf(tab) : null
  if (tab && shell) return void chat.sendToBackground(tab.id, shell.id)
  toggleSidebar()
})
// The drawer belongs to the chat on screen; on a phone there is no room under the chat.
onKeyStroke(isTerminalDrawerShortcut, (event) => {
  if (!isDesktopApp()) return
  event.preventDefault()
  if (isPhone.value || !isChatRoute.value || shownTerminal.value) return
  toggleDrawer()
})
onKeyStroke(isNewTerminalShortcut, (event) => {
  // A browser keeps its own meaning of the keys: it has no terminals to open.
  if (!isDesktopApp()) return
  event.preventDefault()
  openHere()
})

// Resumed tabs and tabs restored after a restart carry no messages yet; load them when shown.
// Only ended tabs: a session that just started has no transcript to read.
watch(
  activeId,
  () => {
    const tab = activeTab.value
    if (tab?.sessionId && tab.status === 'ended' && !tab.messages.length)
      void chat.loadHistory(tab.id)
  },
  { immediate: true }
)
watch([isNarrow, isPhone], () => {
  isDrawerOpen.value = false
})
// A page needs the content column: picked in the drawer or the full-width sidebar, opened on start
// or by a link while the saved layout is full width.
watch(
  [() => route.name, isNarrow],
  () => {
    isDrawerOpen.value = false
    if (!isChatRoute.value && !isNarrow.value && layout.value === 'full') showPanel()
  },
  { immediate: true }
)
// A terminal tab takes the chat's place: opened from another page (the settings' login, a tab
// clicked there), the chat page comes back to show it.
watch(shownTerminalId, (id) => {
  if (id && !isChatRoute.value) void router.push({ name: 'chat' })
})
// Widening the sidebar to full width on a page asks for the sessions overview it then shows.
watch(savedLayout, (next) => {
  if (next === 'full' && !isChatRoute.value) void router.push({ name: 'chat' })
})
// "No chat open" is the phone's list, and it is saved with the tabs. Wider, the tab bar is back and
// one of its tabs is shown, as after closing a tab there: also when the app starts wide. A machine
// without a chat keeps the empty view.
watch(
  isPhone,
  (isNowPhone) => {
    if (!isNowPhone && !activeId.value)
      activeId.value = tabsByMachine.value.get(machine.value)?.at(-1)?.id ?? null
  },
  { immediate: true }
)
</script>

<template>
  <div class="flex min-h-0 flex-1">
    <!-- Phone: the list is home and a chat is pushed over it. The list stays mounted underneath
         (hidden, inert), so search and scroll position are still there on the way back. -->
    <!-- Pages below, the bottom bar under them; an open chat covers both (Figma "M01", "M14"). -->
    <div v-if="isPhone" class="relative flex min-w-0 flex-1 flex-col">
      <SessionSidebar
        v-show="isChatRoute"
        is-phone
        class="phone-under min-h-0 min-w-0 flex-1 pt-safe px-safe"
        :class="underClass"
        :style="underStyle"
        :inert="!!activeTab"
        data-route-content
        @new="openNew"
      />
      <NavRoutePage v-if="!isChatRoute" class="pt-safe px-safe" edge="bottom" @new="openNew" />
      <NavBottomBar
        class="phone-under"
        :class="underClass"
        :style="underStyle"
        :inert="!!activeTab && isChatRoute"
      />
      <Transition name="phone-push" :css="!isInstant">
        <ChatPhoneScreen
          v-if="activeTab && isChatRoute"
          :tab="activeTab"
          class="absolute inset-0 bg-background shadow-lg"
          @back="activeId = null"
          @swiped="leaveSwiped"
          @drag="dragProgress = $event"
          @close="removeTab(activeTab.id)"
        />
      </Transition>
      <Transition name="phone-push">
        <TerminalPhoneScreen
          v-if="shownTerminal"
          :key="shownTerminal.id"
          :entry="shownTerminal"
          class="absolute inset-0 z-10 bg-background"
          @back="shownTerminalId = null"
        />
      </Transition>
    </div>
    <aside
      v-else-if="!isNarrow"
      class="relative flex w-(--glide-width) shrink-0 flex-col"
      :class="layout === 'full' ? 'flex-1' : 'border-r border-border'"
      :style="{ '--glide-width': asideWidth }"
      :aria-label="t('sidebar.label')"
      data-snap-sidebar
      data-glide
    >
      <Transition name="glide-swap" @before-leave="holdGlideWidth">
        <SessionRail
          v-if="layout === 'rail'"
          data-glide-content
          @new="openNew"
          @search="searchFromRail"
          @expand="showPanel"
        />
        <SessionSidebar
          v-else
          :is-wide="layout === 'full'"
          data-glide-content
          :has-search-on-open
          @new="openNew"
          @hide="toggleRail"
          @opened="handleOpened"
        />
      </Transition>
      <SessionResizeHandle
        :size
        :window-width
        @preview="preview"
        @resize="resize"
        @toggle="toggleRail"
      />
    </aside>
    <Sheet v-else v-model:open="isDrawerOpen">
      <SheetContent
        side="left"
        :show-close-button="false"
        class="gap-0 bg-background p-0 data-[side=left]:w-80 data-[side=left]:max-w-[85vw]"
      >
        <SheetTitle class="sr-only">{{ t('sidebar.label') }}</SheetTitle>
        <SheetDescription class="sr-only">{{ t('sidebar.description') }}</SheetDescription>
        <SessionSidebar @new="openNew" @hide="isDrawerOpen = false" @opened="handleOpened" />
      </SheetContent>
    </Sheet>

    <div v-if="isChatShown && !isPhone" class="flex min-w-0 flex-1 flex-col" data-snap-chat>
      <header class="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
        <NchIconButton
          v-if="isNarrow"
          :label="t('sidebar.show')"
          size="icon-sm"
          class="shrink-0"
          @click="isDrawerOpen = true"
        >
          <PanelLeftOpen class="size-4" aria-hidden="true" />
        </NchIconButton>
        <ChatTabBar
          :key="machineKey"
          :tabs="tabsByMachine.get(machine) ?? []"
          :terminal-tabs="terminalTabs.filter((entry) => entry.machine === machine)"
          :active-id="(isChatRoute && shownTerminalId) || shownChatId"
          :here
          @select="openChat"
          @select-terminal="showTerminal"
          @close="removeTab"
          @new="openNew"
          @reorder="chat.reorder"
          @move="chat.moveTab"
        />
        <NchThemeToggle class="shrink-0" />
        <PowerMenu />
        <ChatNotifyToggle />
        <SettingsLink class="shrink-0" />
        <PreviewToggle
          v-if="shownChatTab"
          :is-pressed="previewColumn.shownAs.value !== 'none'"
          @toggle="previewColumn.toggle"
        />
        <PanelToggle
          v-if="infoPanel.layout.value.canShow"
          :is-pressed="infoPanel.isOpen.value"
          @toggle="infoPanel.toggle"
        />
      </header>

      <div class="flex min-h-0 flex-1">
        <NavRoutePage v-if="!isChatRoute" edge="top" @new="openNew" />
        <TerminalTabPane v-else-if="shownTerminal" :entry="shownTerminal" />
        <div v-else-if="shownChatTab" class="flex min-w-0 flex-1 flex-col">
          <ChatPaneSwitch
            :tab="shownChatTab"
            :tabs
            class="min-w-0"
            @preview="previewColumn.show(shownChatTab, $event)"
          />
          <TerminalDrawer :key="shownChatTab.id" :chat-id="shownChatTab.id" :here />
        </div>
        <main v-else class="flex min-h-0 flex-1 flex-col p-6">
          <NchClawdEmpty :title="t('chat.empty_title')" :hint="t('chat.empty_hint')">
            <Button @click="openNew">
              <Plus class="size-4" aria-hidden="true" />
              {{ t('sidebar.new_session') }}
            </Button>
          </NchClawdEmpty>
        </main>
        <ChatSideColumns
          v-if="shownChatTab"
          :tab="shownChatTab"
          :panel="infoPanel"
          :preview="previewColumn"
        />
      </div>
    </div>

    <ChatNewDialog v-model:open="isNewOpen" />
    <PreviewSheet
      v-if="activeTab"
      :tab="activeTab"
      :is-open="previewColumn.shownAs.value === 'sheet'"
      @close="previewStore.closeSheet"
    />
    <SessionConfirmDialog />
  </div>
</template>
