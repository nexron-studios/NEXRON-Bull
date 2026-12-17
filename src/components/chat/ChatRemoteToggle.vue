<script setup lang="ts">
import { computed } from 'vue'
import { LoaderCircle, Smartphone } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import NchIconButton from '@/components/common/NchIconButton.vue'
import { useRemoteControlStore } from '@/stores/remoteControl'
import type { ChatTabState } from '@/utils/chatTab'

// One click lets the Claude app on the phone steer this chat; a second click ends it.
const { tab } = defineProps<{ tab: ChatTabState }>()

const { t } = useI18n()
const remote = useRemoteControlStore()

const state = computed(() => remote.stateOf(tab.id))
const label = computed(() => t(`remote_control.${state.value}`))
// A worktree chat gets its folder with the first prompt; Claude cannot start before that.
const isUnavailable = computed(() => tab.isWorktreePlanned && tab.status === 'ended')

const handleToggle = async () => {
  try {
    await remote.toggle(tab.id)
  } catch (error) {
    toast.error(t('remote_control.failed'), {
      description: error instanceof Error ? error.message : String(error)
    })
  }
}
</script>

<template>
  <NchIconButton
    :label
    size="icon-sm"
    class="shrink-0"
    :class="{ 'bg-accent text-foreground': state === 'on' }"
    :aria-pressed="state !== 'off'"
    :disabled="isUnavailable || remote.isPending(tab.id)"
    @click="handleToggle"
  >
    <LoaderCircle
      v-if="state === 'connecting'"
      class="size-4 motion-safe:animate-spin"
      aria-hidden="true"
    />
    <Smartphone v-else class="size-4" aria-hidden="true" />
  </NchIconButton>
</template>
