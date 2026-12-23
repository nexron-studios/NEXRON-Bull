<script setup lang="ts">
import { computed } from 'vue'
import { RotateCw, Unplug } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import { bridgeService } from '@/api/services/bridge.service'

// The browser without its bridge: everything behind it waits on requests that never go out, so
// the app says so on top of the shell, with a way to try again before the backoff does. On a phone
// it sits below the header, so the way back to the list stays free. The live region around it is
// App.vue's, so it exists before the text arrives and gets announced.
const { t } = useI18n()

// An attempt ends within CONNECT_TIMEOUT_MS of the service, so the button is never stuck.
const isConnecting = computed(() => bridgeService.state.status === 'connecting')
</script>

<template>
  <div
    class="fixed inset-x-3 top-[calc(env(safe-area-inset-top)+4.25rem)] z-50 mx-auto flex max-w-md items-center gap-3 rounded-xl border border-border bg-popover py-2 pr-2 pl-3 text-small shadow-(--shadow-lift) sm:top-[calc(env(safe-area-inset-top)+0.75rem)]"
  >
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
</template>
