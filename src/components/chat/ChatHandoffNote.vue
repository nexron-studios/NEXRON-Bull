<script setup lang="ts">
import { computed } from 'vue'
import { ArrowLeftRight } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import ChatMarkdown from '@/components/chat/ChatMarkdown.vue'
import { handoffBodyOf } from '@/utils/handoff'

// The note a long chat starts with on its new account. It is long and written for Claude, so it
// stays folded under the prompt it came with.
const { text } = defineProps<{ text: string }>()

const { t } = useI18n()

const body = computed(() => handoffBodyOf(text))
</script>

<template>
  <details class="w-full max-w-[72ch] rounded-lg border border-border/60">
    <summary
      class="flex cursor-pointer items-center gap-2 px-3 py-1 text-meta text-muted-foreground select-none"
    >
      <ArrowLeftRight class="size-4 text-brand" aria-hidden="true" />
      {{ t('chat.handoff.note') }}
    </summary>
    <div class="max-h-96 overflow-auto border-t border-border/60 px-3 py-2">
      <ChatMarkdown :text="body" size="small" />
    </div>
  </details>
</template>
