<script setup lang="ts">
import { ArrowDown, ArrowUp } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import ChatMarkupNotes from '@/components/chat/ChatMarkupNotes.vue'
import NchKbd from '@/components/common/NchKbd.vue'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { useMarkup } from '@/composables/useMarkup'
import { useShortcutLabels } from '@/composables/useShortcutLabels'
import { SEND_CHORD } from '@/utils/shortcuts'

// Under the desktop preview (Figma "20b"), in the same dialog as the image: the ways out and the
// marks' notes behind a button (`ChatMarkupNotes`). A sent image (`hasComment`) also gets a field
// for what Claude should change, ready while viewing too; an image still in the composer gets
// none, as it is written about next to its chip there. "Ins Eingabefeld" hands it to the
// composer to write on; "Senden" (Ctrl/Cmd+Enter) sends it as a message of its own.
// Nothing here may grow with a mark: the image gets the height that is left, so it would shrink.
const {
  isMarking,
  isApplying,
  hasComment = true
} = defineProps<{ isMarking: boolean; isApplying: boolean; hasComment?: boolean }>()
const emit = defineEmits<{ discard: []; apply: []; send: [] }>()

const { t } = useI18n()
const { labelOf, ariaOf } = useShortcutLabels()
const markup = useMarkup()
</script>

<template>
  <section
    :aria-label="t(hasComment ? 'images.comment_title' : 'images.marks_title')"
    class="flex flex-col gap-2 rounded-xl border border-border bg-popover p-2.5 text-popover-foreground shadow-xl"
  >
    <template v-if="hasComment">
      <Label for="markup-comment" class="sr-only">{{ t('images.comment_title') }}</Label>
      <Textarea
        id="markup-comment"
        v-model="markup.comment.value"
        :placeholder="
          t(
            markup.allNotes.value.length
              ? 'images.comment_placeholder_general'
              : 'images.comment_placeholder'
          )
        "
        aria-describedby="markup-comment-hint"
        class="max-h-28 min-h-13 resize-none text-small"
      />
      <p id="markup-comment-hint" class="sr-only">{{ t('images.comment_hint') }}</p>
    </template>
    <div class="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
      <div class="mr-auto flex items-center gap-3">
        <ChatMarkupNotes :is-marking @send="emit('send')" />
        <div v-if="isMarking" class="flex items-center gap-2">
          <Checkbox
            id="markup-keep-original"
            v-model="markup.isKeepingOriginal.value"
            :disabled="!markup.strokes.value.length"
          />
          <Label for="markup-keep-original" class="text-small text-secondary-foreground">
            {{ t('images.keep_original') }}
          </Label>
        </div>
      </div>
      <div class="flex gap-1.5">
        <Button variant="outline" size="sm" @click="emit('discard')">
          {{ t('images.discard') }}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          :disabled="!markup.isDirty.value"
          :aria-busy="isApplying"
          @click="emit('apply')"
        >
          <ArrowDown aria-hidden="true" />
          {{ t('images.apply') }}
        </Button>
        <Button
          size="sm"
          class="bg-brand-strong text-brand-foreground hover:bg-brand-strong-hover"
          :disabled="!markup.isDirty.value"
          :aria-busy="isApplying"
          :aria-keyshortcuts="ariaOf(SEND_CHORD)"
          @click="emit('send')"
        >
          <ArrowUp aria-hidden="true" />
          {{ t('images.send') }}
          <NchKbd :key-label="labelOf(SEND_CHORD)" is-on-fill />
        </Button>
      </div>
    </div>
  </section>
</template>
