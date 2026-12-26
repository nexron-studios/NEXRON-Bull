<script setup lang="ts">
import { computed } from 'vue'
import { RotateCw, Unplug } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import { bridgeService } from '@/api/services/bridge.service'

// The browser without its bridge: everything behind it waits on requests that never go out, so
// the app says so in a strip above the page, with a way to try again before the backoff does. It
// takes the notch's inset from the page below (`--safe-top` in App.vue). The live region around
// it is App.vue's, so it exists before the text arrives and gets announced.
const { t } = useI18n()

// An attempt ends within CONNECT_TIMEOUT_MS of the service, so the button is never stuck.
const isConnecting = computed(() => bridgeService.state.status === 'connecting')
</script>

<template>
  <div class="border-b border-border bg-popover pt-[env(safe-area-inset-top)] px-safe text-small">
    <div class="mx-auto flex w-full max-w-md items-center gap-3 py-2 pr-2 pl-4">
      <Unplug class="size-4 shrink-0 text-critical" aria-hidden="true" />
      <p class="min-w-0 flex-1 text-pretty">{{ t('bridge.unreachable') }}</p>
      <Button
        variant="outline"
        size="sm"
        class="motion-press shrink-0 touch-manipulation"
        :disabled="isConnecting"
        :aria-busy="isConnecting"
        @click="bridgeService.retry()"
      >
        <RotateCw class="size-3.5" aria-hidden="true" />
        {{ t('bridge.retry') }}
      </Button>
    </div>
  </div>
</template>
