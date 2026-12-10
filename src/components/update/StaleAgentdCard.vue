<script setup lang="ts">
import { ServerCog } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { useStaleAgentd } from '@/composables/useStaleAgentd'

// Beside the update card in the sidebar: the app is newer than the agentd server still running
// this computer's chats. Nothing to press: `useAgentdRestart` swaps the server once every chat here
// is quiet (right after a start at once), and the card goes with the server's next `hello`.
const { isStale } = useStaleAgentd()
const { t } = useI18n()
</script>

<template>
  <Transition
    enter-active-class="transition-opacity duration-200 ease-out"
    enter-from-class="opacity-0"
    leave-active-class="transition-opacity duration-100 ease-out"
    leave-to-class="opacity-0"
  >
    <section
      v-if="isStale"
      class="mx-3 mb-3 flex shrink-0 items-start gap-2.5 rounded-lg border border-border bg-card p-2.5"
      :aria-label="t('update.stale_agentd.label')"
      role="status"
    >
      <span class="grid size-7.5 shrink-0 place-items-center rounded-md bg-muted">
        <ServerCog class="size-4 text-warning" aria-hidden="true" />
      </span>
      <div class="flex min-w-0 flex-1 flex-col">
        <span class="text-small font-medium">{{ t('update.stale_agentd.title') }}</span>
        <span class="text-meta text-pretty text-muted-foreground">
          {{ t('update.stale_agentd.sub') }}
        </span>
      </div>
    </section>
  </Transition>
</template>
