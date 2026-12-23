<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Info, TriangleAlert, Unplug } from '@lucide/vue'
import { useTimeoutFn } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import { isDisconnected } from '@/stores/chatAttach'
import type { ChatTabState } from '@/utils/chatTab'

// The line above the composer: an error, a lost connection or a session that ended.
const { tab } = defineProps<{ tab: ChatTabState }>()

/** A woken phone or a short drop is back well within this; saying so would only flicker. */
const LOST_HINT_DELAY_MS = 4000

const isLostLong = ref(false)

const { t } = useI18n()

const isLost = computed(() => isDisconnected(tab))
const { start, stop } = useTimeoutFn(() => (isLostLong.value = true), LOST_HINT_DELAY_MS, {
  immediate: false
})
watch(
  isLost,
  (isNowLost) => {
    isLostLong.value = false
    if (isNowLost) start()
    else stop()
  },
  { immediate: true }
)
</script>

<template>
  <!-- Lost is a state, not an error: Claude goes on there and Bull reconnects by itself. -->
  <div v-if="isLost" role="status">
    <p
      v-if="isLostLong"
      class="message-fade mb-2 flex items-start gap-2 text-small text-muted-foreground"
    >
      <Unplug class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      {{ tab.notice }}
    </p>
  </div>
  <p
    v-else-if="tab.notice"
    class="mb-2 flex items-start gap-2 text-small text-critical"
    role="alert"
  >
    <TriangleAlert class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
    {{ tab.notice }}
  </p>
  <p
    v-else-if="tab.status === 'ended'"
    class="mb-2 flex items-center gap-2 text-small text-muted-foreground"
  >
    <Info class="size-4 shrink-0" aria-hidden="true" />
    {{ tab.isWorktreePlanned ? t('worktree.planned_hint') : t('chat.ended_hint') }}
  </p>
</template>
