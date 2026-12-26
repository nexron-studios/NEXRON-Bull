<script setup lang="ts">
import { computed, watchEffect } from 'vue'
import { useCssVar } from '@vueuse/core'
import 'vue-sonner/style.css'
import { isDesktopApp } from '@/lib/platform'
import { bridgeService } from '@/api/services/bridge.service'
import BridgeTokenScreen from '@/components/bridge/BridgeTokenScreen.vue'
import BridgeUnreachableNotice from '@/components/bridge/BridgeUnreachableNotice.vue'
import NchCopyHint from '@/components/common/NchCopyHint.vue'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import UpdateDialog from '@/components/update/UpdateDialog.vue'
import { useAgentdRestart } from '@/composables/useAgentdRestart'
import { useAppUpdateSchedule } from '@/composables/useAppUpdateSchedule'
import { useColorSchemeApply } from '@/composables/useColorScheme'
import { useCopyOnSelect } from '@/composables/useCopyOnSelect'
import { usePendingWorktreeTidies } from '@/composables/usePendingWorktreeTidies'
import { usePushSync } from '@/composables/usePushSetting'
import { usePushTap } from '@/composables/usePushTap'
import { useRemoteChats } from '@/composables/useRemoteChats'
import { useThemeToggle } from '@/composables/useThemeToggle'
import { useUiZoomApply } from '@/composables/useUiZoom'
import { isBehindSheet } from '@/composables/useSheetDepth'
import { useVirtualKeyboard } from '@/composables/useVirtualKeyboard'

useColorSchemeApply()
useThemeToggle()
useUiZoomApply()
useCopyOnSelect()
usePendingWorktreeTidies()
// Only the installed app has something to update; a browser tab reloads its own code.
if (isDesktopApp()) {
  useAppUpdateSchedule()
  useAgentdRestart()
  useRemoteChats()
} else {
  // A phone gets pushes from the bridge instead of the app's system notifications.
  usePushSync()
  usePushTap()
}

// Fields of the page lift the shell onto the keyboard; a sheet's field lifts only the sheet, which
// is teleported to <body> and reads --keyboard-offset (Kramlos, 20.11.2026).
const { isPageKeyboardOpen, keyboardOffset } = useVirtualKeyboard()
const pageKeyboardOffset = computed(() => (isPageKeyboardOpen.value ? keyboardOffset.value : 0))
const rootKeyboardOffset = useCssVar('--keyboard-offset', document.documentElement)
watchEffect(() => {
  rootKeyboardOffset.value = `${keyboardOffset.value}px`
})

// A browser reaches agentd through the bridge, which first wants this device's token.
const isBridgeUnreachable = computed(() => bridgeService.state.isUnreachable)
const needsToken = computed(() => {
  if (isDesktopApp()) return false
  const { status, isSigningIn } = bridgeService.state
  return isSigningIn || status === 'needs_token' || status === 'rejected'
})
</script>

<template>
  <TooltipProvider :delay-duration="300">
    <!-- The shell has a fixed height and scrolls inside its panes, never as a document. `relative`
         makes the clip hold for absolutely positioned descendants too (`sr-only` labels). `clip`,
         not `hidden`: a hidden box can still be scrolled by focus, and a focused hidden input far
         down a chat once pushed the whole app out of the window, leaving it blank. -->
    <!-- On iOS the keyboard covers the bottom of the shell; the padding lifts the composer and
         the rest onto it (0 where the browser resizes the page instead). -->
    <div
      class="motion-depth relative flex h-dvh min-h-0 flex-col overflow-clip bg-background"
      :class="{ 'is-behind': isBehindSheet }"
      :style="{
        paddingBottom: `${pageKeyboardOffset}px`,
        '--safe-bottom': isPageKeyboardOpen ? '0px' : undefined,
        '--safe-top': isBridgeUnreachable ? '0px' : undefined
      }"
    >
      <BridgeTokenScreen v-if="needsToken" />
      <template v-else>
        <!-- Above the page, in its flow: laid over it, the notice hid the phone's machine tabs. -->
        <div v-if="!isDesktopApp()" role="status" class="shrink-0">
          <Transition
            enter-active-class="transition-opacity duration-200 ease-out-soft"
            enter-from-class="opacity-0"
          >
            <BridgeUnreachableNotice v-if="isBridgeUnreachable" />
          </Transition>
        </div>
        <RouterView />
      </template>
    </div>
    <Toaster />
    <NchCopyHint />
    <UpdateDialog v-if="isDesktopApp()" />
  </TooltipProvider>
</template>
