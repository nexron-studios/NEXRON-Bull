<script setup lang="ts">
import { ref, useTemplateRef } from 'vue'
import { useIntersectionObserver } from '@vueuse/core'
import { ImageOff, RotateCcw } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import { useChatImage } from '@/composables/useChatImage'
import { useImagePreview } from '@/composables/useImagePreview'

// A picture file Claude shows in its answer. The space it waits in is as high as it can get, so
// the chat never grows under the reader when it arrives. Only spans: it can stand inside a <p>.
const { path, label, messageId } = defineProps<{
  path: string
  label: string
  messageId: string | null
}>()

const { t } = useI18n()
const openPreview = useImagePreview()
const frame = useTemplateRef<HTMLElement>('frame')

// Read once it scrolls into view: a long history can hold many renders of some MB each.
// Not `useElementVisibility` with `once`: for a picture visible from the start it stops only when
// that scrolls away, and stays at "not visible".
const wasSeen = ref(false)
const { stop } = useIntersectionObserver(frame, (entries) => {
  if (!entries.some((entry) => entry.isIntersecting)) return
  wasSeen.value = true
  stop()
})

const { image, isError, reload } = useChatImage(
  () => path,
  () => messageId,
  () => wasSeen.value
)
</script>

<template>
  <span ref="frame" class="my-1 mr-2 inline-block max-w-full align-top">
    <!-- No fade: each streamed token puts this back into new HTML, which would restart it. -->
    <button
      v-if="image"
      type="button"
      :aria-label="t('chat.open_image', { name: label })"
      class="block max-w-full cursor-zoom-in rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
      @click="openPreview(image)"
    >
      <img
        :src="image.src"
        alt=""
        class="block max-h-60 max-w-full rounded-xl border border-border"
      />
    </button>
    <span
      v-else-if="isError"
      class="inline-flex max-w-full flex-wrap items-center gap-x-1.5 text-small text-muted-foreground"
    >
      <ImageOff class="size-4 shrink-0" aria-hidden="true" />
      <span class="min-w-0 break-words">{{ t('chat.image_unavailable', { name: label }) }}</span>
      <Button variant="ghost" size="sm" @click="reload">
        <RotateCcw class="size-4" aria-hidden="true" />
        {{ t('chat.history_retry') }}
      </Button>
    </span>
    <span
      v-else
      role="img"
      :aria-label="t('chat.image_loading', { name: label })"
      class="block h-60 w-80 max-w-full animate-pulse rounded-xl bg-foreground/10"
    />
  </span>
</template>
