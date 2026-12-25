<script setup lang="ts">
import { computed, ref, useTemplateRef, watch, type HTMLAttributes } from 'vue'
import NchScrollEdge from '@/components/common/NchScrollEdge.vue'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle
} from '@/components/ui/sheet'
import { useDragDismiss } from '@/composables/useDragDismiss'
import { useScrollEdges } from '@/composables/useScrollEdges'
import { useSheetDepth } from '@/composables/useSheetDepth'
import { useIsPhone } from '@/composables/useViewport'

// A dialog on wider screens, a bottom sheet on phones (Figma "M10", "M11"): in thumb reach, and
// the screen behind stays visible at the top.
const {
  title,
  description,
  contentClass = '',
  restoresFocus = true,
  shouldFocusFirst = true
} = defineProps<{
  title: string
  description: string
  /** Classes of the dialog box on wider screens */
  contentClass?: HTMLAttributes['class']
  /** `false` when closing moved focus somewhere else on purpose, so it stays there */
  restoresFocus?: boolean
  /** `false` keeps the focus on the box itself instead of its first field (no phone keyboard) */
  shouldFocusFirst?: boolean
}>()

const open = defineModel<boolean>('open', { required: true })

const sheetBody = useTemplateRef<HTMLElement>('sheetBody')
// Pulled off the screen by the finger: it is gone already and does not slide out again.
const isDismissed = ref(false)

const isPhone = useIsPhone()
// A long sheet scrolls beneath its title.
const { hasMoreAbove } = useScrollEdges(sheetBody)
useSheetDepth(() => isPhone.value && open.value)
// The sheet box itself is Reka's, two levels above the body it renders here.
const sheet = computed(
  () => sheetBody.value?.closest<HTMLElement>('[data-slot="sheet-content"]') ?? null
)
useDragDismiss(sheet, {
  axis: 'y',
  onDismiss: () => {
    isDismissed.value = true
    open.value = false
  }
})
watch(open, (isOpen) => {
  if (isOpen) isDismissed.value = false
})

const keepFocus = (event: Event) => {
  if (!restoresFocus) event.preventDefault()
}
// The box itself takes the focus instead (FocusScope gives it tabindex -1): skipping the auto focus
// alone would leave it on the button behind the modal.
const skipFirstField = (event: Event) => {
  if (shouldFocusFirst) return
  event.preventDefault()
  if (event.target instanceof HTMLElement) event.target.focus({ preventScroll: true })
}
</script>

<template>
  <Sheet v-if="isPhone" v-model:open="open">
    <SheetContent
      side="bottom"
      :show-close-button="false"
      class="phone-sheet max-h-[calc(85dvh-var(--keyboard-offset,0px))] gap-3 rounded-t-2xl px-4 pt-2 pb-safe data-[side=bottom]:bottom-[var(--keyboard-offset,0px)]"
      :class="{ 'is-dismissed': isDismissed }"
      @open-auto-focus="skipFirstField"
      @close-auto-focus="keepFocus"
    >
      <span class="mx-auto h-1 w-10 shrink-0 rounded-full bg-input" aria-hidden="true" />
      <SheetHeader class="p-0">
        <SheetTitle class="text-title font-semibold">{{ title }}</SheetTitle>
        <SheetDescription class="text-small">{{ description }}</SheetDescription>
      </SheetHeader>
      <div class="relative -mx-4 flex min-h-0 flex-col">
        <div
          ref="sheetBody"
          class="flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain px-4"
        >
          <slot />
        </div>
        <NchScrollEdge edge="top" :is-shown="hasMoreAbove" />
      </div>
    </SheetContent>
  </Sheet>
  <Dialog v-else v-model:open="open">
    <!-- One column that never grows past the box: a truncated line inside would otherwise widen
         it to the line's full length and run out of the dialog. -->
    <DialogContent
      class="grid-cols-[minmax(0,1fr)]"
      :class="contentClass"
      @open-auto-focus="skipFirstField"
      @close-auto-focus="keepFocus"
    >
      <DialogHeader>
        <DialogTitle>{{ title }}</DialogTitle>
        <DialogDescription>{{ description }}</DialogDescription>
      </DialogHeader>
      <slot />
    </DialogContent>
  </Dialog>
</template>
