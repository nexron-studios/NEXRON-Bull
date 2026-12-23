<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue'
import { MessageSquareText, X } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import NchIconButton from '@/components/common/NchIconButton.vue'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import { useMarkup } from '@/composables/useMarkup'
import { isRemoveKey } from '@/utils/shortcuts'

// Every note of the image in one list, over the image instead of in the layout, so a new note
// never makes the image smaller (Jonas, 23.12.2026). Notes are written on the image; this is where
// they are read and changed together, and the only place for an attachment's notes from earlier
// rounds. The button stays without notes, so the row it sits in keeps its height.
// A long note wraps and grows up to a few lines, then scrolls. The × removes the mark with its
// note; Backspace in a pin's empty note does too, as a pin is nothing without it.
const { isMarking } = defineProps<{ isMarking: boolean }>()

const { t } = useI18n()
const markup = useMarkup()
const isOpen = ref(false)
const list = useTemplateRef('list')

const rowLookOf = (id: string) => {
  const stroke = markup.strokes.value.find((mark) => mark.id === id)
  return { color: stroke?.color ?? 'transparent', isPin: stroke?.tool === 'pin' }
}

const rows = computed(() =>
  isMarking
    ? [...markup.numbers.value].map(([id, number]) => ({ id, number, ...rowLookOf(id) }))
    : []
)
const count = computed(() => markup.earlierNotes.value.length + rows.value.length)

const handleNoteKeydown = (event: KeyboardEvent, row: { id: string; isPin: boolean }) => {
  if (!row.isPin || markup.notes.value[row.id] || !isRemoveKey(event)) return
  event.preventDefault()
  markup.removeMark(row.id)
}

// Esc closes only the list; it stops here, before the preview's listener on the window.
const handleEscape = (event: KeyboardEvent) => {
  if (event.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  isOpen.value = false
}

// A removed note can take the focus with it; the list keeps it, so Esc still means the list.
watch(count, async (now, before) => {
  if (!isOpen.value || now >= before) return
  if (!now) isOpen.value = false
  await nextTick()
  if (document.activeElement === document.body) list.value?.focus()
})
</script>

<template>
  <Popover v-model:open="isOpen">
    <PopoverTrigger as-child>
      <Button variant="ghost" size="sm" :disabled="!count">
        <MessageSquareText aria-hidden="true" />
        {{ t('images.notes_button') }}
        <span v-if="count" class="text-muted-foreground tabular-nums">{{ count }}</span>
      </Button>
    </PopoverTrigger>
    <PopoverContent side="top" align="start" class="w-96" @keydown.esc="handleEscape">
      <!-- The padding keeps the focus ring of a note inside the scrolling box. -->
      <ol
        ref="list"
        tabindex="-1"
        :aria-label="t('images.notes_title')"
        class="-m-1 flex max-h-82 flex-col gap-1 overflow-y-auto overscroll-contain p-1 outline-none"
      >
        <!-- An attachment's notes from earlier rounds: their marks are burnt in, so the number is
             fixed and only the text changes; the × takes the note, not the mark. -->
        <li
          v-for="note in markup.earlierNotes.value"
          :key="`earlier-${note.number}`"
          class="flex items-start gap-2"
        >
          <span
            class="mt-1 grid size-5 shrink-0 place-items-center rounded-full bg-secondary text-meta font-bold text-secondary-foreground ring-1 ring-border"
            aria-hidden="true"
          >
            {{ note.number }}
          </span>
          <Textarea
            :model-value="note.text"
            rows="1"
            :aria-label="`${t('images.note_label')} ${note.number}`"
            :placeholder="t('images.note_placeholder')"
            class="max-h-24 min-h-7 resize-none py-1 text-small"
            @update:model-value="markup.setEarlierNote(note.number, String($event))"
          />
          <NchIconButton
            :label="t('images.remove_note', { n: note.number })"
            size="icon-xs"
            class="mt-1 shrink-0 text-muted-foreground"
            @click="markup.removeEarlierNote(note.number)"
          >
            <X aria-hidden="true" />
          </NchIconButton>
        </li>
        <li v-for="row in rows" :key="row.id" class="flex items-start gap-2">
          <span
            class="mt-1 grid size-5 shrink-0 place-items-center rounded-full text-meta font-bold text-stage-foreground ring-1 ring-stage/50 [text-shadow:0_0_2px_rgb(0_0_0/0.6)]"
            :style="{ backgroundColor: row.color }"
            aria-hidden="true"
          >
            {{ row.number }}
          </span>
          <Textarea
            :model-value="markup.notes.value[row.id] ?? ''"
            rows="1"
            :aria-label="`${t('images.note_label')} ${row.number}`"
            :placeholder="t('images.note_placeholder')"
            class="max-h-24 min-h-7 resize-none py-1 text-small"
            @update:model-value="markup.setNote(row.id, String($event))"
            @blur="markup.settleNote(row.id)"
            @keydown="handleNoteKeydown($event, row)"
          />
          <!-- mousedown would blur the note first, and an empty one gives its row up on blur. -->
          <NchIconButton
            :label="t('images.remove_mark', { n: row.number })"
            size="icon-xs"
            class="mt-1 shrink-0 text-muted-foreground"
            @mousedown.prevent
            @click="markup.removeMark(row.id)"
          >
            <X aria-hidden="true" />
          </NchIconButton>
        </li>
      </ol>
    </PopoverContent>
  </Popover>
</template>
