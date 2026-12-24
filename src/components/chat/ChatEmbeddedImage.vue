<script setup lang="ts">
import { ref, useTemplateRef } from 'vue'
import { useElementVisibility } from '@vueuse/core'
import { ImageOff } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import ChatImageLightbox from '@/components/chat/ChatImageLightbox.vue'
import { useChatImage } from '@/composables/useChatImage'

// A picture file Claude shows in its answer. The space it waits in is as high as it can get, so
// the chat never grows under the reader when it arrives. Only spans: it can stand inside a <p>.
const { path, label } = defineProps<{ path: string; label: string }>()

const { t } = useI18n()
const frame = useTemplateRef<HTMLElement>('frame')
// Read once it scrolls into view: a long history can hold many renders of some MB each.
const wasSeen = useElementVisibility(frame, { once: true })
const isPreviewOpen = ref(false)
const previewIndex = ref(0)

const { image, isError } = useChatImage(
  () => path,
  () => wasSeen.value
)
</script>

<template>
  <span ref="frame" class="my-1 mr-2 inline-block max-w-full align-top">
    <button
      v-if="image"
      type="button"
      :aria-label="t('chat.open_image', { name: label })"
      class="message-fade block max-w-full cursor-zoom-in rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
      @click="isPreviewOpen = true"
    >
      <img
        :src="image.src"
        alt=""
        class="block max-h-60 max-w-full rounded-xl border border-border"
      />
    </button>
    <span
      v-else-if="isError"
      class="inline-flex max-w-full items-center gap-1.5 text-small text-muted-foreground"
    >
      <ImageOff class="size-4 shrink-0" aria-hidden="true" />
      <span class="min-w-0 break-words">{{ t('chat.image_unavailable', { name: label }) }}</span>
    </span>
    <span
      v-else
      role="img"
      :aria-label="t('chat.image_loading', { name: label })"
      class="block h-60 w-80 max-w-full animate-pulse rounded-xl bg-foreground/10"
    />
    <ChatImageLightbox
      v-if="image"
      v-model:open="isPreviewOpen"
      v-model:index="previewIndex"
      :images="[image]"
    />
  </span>
</template>
