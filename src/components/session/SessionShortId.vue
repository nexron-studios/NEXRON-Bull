<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { copyText } from '@/lib/clipboard'
import { shortIdOf } from '@/utils/sessionList'

// The first characters of the session ID, the part every name of this chat shares: the title in
// the Claude app ends in it (`<title> · 1a87`), the Agent Dashboard and other sessions use
// `<folder>-1a87`. Rows leave the folder out: most chats start in the same one, so it only
// repeated itself down the list (Jonas, 24.12.2026).
// A click copies the full session ID. It sits inside the row's button, so it cannot be a button
// itself: a control inside a control is invalid and screen readers never reach it. Keyboard users
// copy from the row's "…" and context menu, so assistive tech hears only the ID, not "click to
// copy". A tap goes to the row: on a touch screen the small ID is where a tap to open the chat
// lands. Pressing it leaves the row alone: it takes no focus, and `data-copy-id` lets the row skip
// its press animation (`SessionRow`).
const { sessionId } = defineProps<{ sessionId: string }>()

const { t } = useI18n()

const copyId = () => void copyText(sessionId)
</script>

<template>
  <Tooltip>
    <TooltipTrigger as-child>
      <span
        class="shrink-0 cursor-copy font-mono text-meta transition-colors duration-150 hover:text-foreground pointer-coarse:pointer-events-none"
        data-copy-id
        @mousedown.prevent
        @click.stop="copyId"
        >{{ shortIdOf(sessionId) }}</span
      >
    </TooltipTrigger>
    <TooltipContent :aria-label="t('global.session_id', { id: sessionId })">
      {{ t('global.session_id_copy', { id: sessionId }) }}
    </TooltipContent>
  </Tooltip>
</template>
