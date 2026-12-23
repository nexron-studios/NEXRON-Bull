<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue'
import { useEventListener } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import ChatLightboxHeader from '@/components/chat/ChatLightboxHeader.vue'
import ChatLightboxPhoneBar from '@/components/chat/ChatLightboxPhoneBar.vue'
import ChatLightboxStage from '@/components/chat/ChatLightboxStage.vue'
import ChatLightboxToolbar from '@/components/chat/ChatLightboxToolbar.vue'
import ChatMarkupComment from '@/components/chat/ChatMarkupComment.vue'
import ChatMarkupSheet from '@/components/chat/ChatMarkupSheet.vue'
import { Dialog, DialogContent } from '@/components/ui/dialog'
import { useLightboxActions } from '@/composables/useLightboxActions'
import { useProvideMarkup } from '@/composables/useMarkup'
import { useMarkupTarget } from '@/composables/useMarkupTarget'
import { useIsPhone } from '@/composables/useViewport'
import { toast } from '@/lib/toast'
import { imageMeta, stepIndex, type LightboxImage } from '@/utils/attachments'
import { startModeOf, type LightboxMode } from '@/utils/lightbox'
import type { Size } from '@/utils/markup'
import { historyStepOf, isSendShortcut } from '@/utils/shortcuts'
import { isTextField } from '@/utils/textField'

// The large preview of an image from the composer or the history (Figma "20", "20b", "M19",
// "M20"): view and page, or draw on it. A sent image can take a comment along to the composer; an
// image still in the composer only takes its marks and their notes, as it is written about next
// to its chip there. The desktop always offers the drawing tools next to zoom and paging (Jonas,
// 25.11.2026: no switch between viewing and marking). The phone has no room for both, so it
// still switches; `initialMode` is what it opens in: the composer's own images ready to draw on,
// sent ones to look at.
const { images, initialMode = 'view' } = defineProps<{
  images: LightboxImage[]
  initialMode?: LightboxMode
}>()

const isOpen = defineModel<boolean>('open', { required: true })
const index = defineModel<number>('index', { required: true })

const stage = ref<InstanceType<typeof ChatLightboxStage> | null>(null)
const zoom = ref(1)
const natural = ref<Size | null>(null)

const { t, locale } = useI18n()
const isPhone = useIsPhone()
const markup = useProvideMarkup()
const target = useMarkupTarget()
const mode = ref<LightboxMode>(startModeOf(initialMode, !!target))

const current = computed(() => images[index.value] ?? null)
const hasSeveral = computed(() => images.length > 1)
const isMarking = computed(() => !!target && (!isPhone.value || mode.value === 'mark'))
// An image still in the composer is written about there, next to its chip: the preview only adds
// marks (and their notes), no comment of its own.
const isAttachment = computed(() => !!current.value?.id)
const meta = computed(() =>
  current.value ? imageMeta(current.value.bytes, locale.value, natural.value) : ''
)
const counter = computed(() =>
  hasSeveral.value
    ? t('chat.image_counter', { current: index.value + 1, total: images.length })
    : null
)

const { isApplying, apply, copy, download } = useLightboxActions({
  current,
  target,
  markup,
  onApplied: () => {
    mode.value = 'view'
    isOpen.value = false
  }
})

const KEY_STEPS: Partial<Record<string, number>> = { ArrowLeft: -1, ArrowRight: 1 }

// Leaving an image with unfinished marks goes through at once; it keeps them (`markup.load`), but a
// message sent from the composer would go without them, so this says so and offers to add them.
const unappliedToast = ref<string | number | null>(null)
const hintUnapplied = (canApply: boolean) => {
  if (!markup.isDirty.value) return
  unappliedToast.value = toast(t('images.unapplied'), {
    action: canApply
      ? { label: t('images.unapplied_apply'), onClick: () => void apply('compose') }
      : undefined
  })
}
// Its button acts on the shown image, so it goes once another could be shown.
// A fixed toast id would be shorter, but a toast shown again while it fades out goes with it.
const dismissHint = () => {
  if (unappliedToast.value !== null) toast.dismiss(unappliedToast.value)
  unappliedToast.value = null
}
onScopeDispose(dismissHint)

// Only the moment the marked copy is being made holds paging and closing: its result belongs to
// the shown image.
const step = (delta: number) => {
  if (isApplying.value) return
  hintUnapplied(false)
  index.value = stepIndex(index.value, delta, images.length)
}

// Every way out (Esc, ×, the overlay) comes through here.
const setOpen = (next: boolean) => {
  if (!next && isApplying.value) return
  if (!next) hintUnapplied(true)
  isOpen.value = next
}

const discard = () => {
  markup.reset()
  mode.value = 'view'
}

// Focus the image, not the first button: a focused icon button opens its tooltip right away.
const focusStage = (event: Event) => {
  event.preventDefault()
  stage.value?.focus()
}

/** Undo and redo of the drawing; false for any other key. */
const handleMarkKey = (event: KeyboardEvent) => {
  const action = historyStepOf(event)
  if (!action) return false
  event.preventDefault()
  markup[action]()
  return true
}

// On the window, so the keys also work from the teleported list of notes, and once focus dropped
// to the page because the focused note went.
useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (!isOpen.value) return
  // Also from inside a note or the comment, where a plain Enter has its own meaning.
  if (target && isSendShortcut(event)) {
    event.preventDefault()
    void apply('send')
    return
  }
  // The comment field keeps its own keys: text undo, and arrows that move the caret.
  if (isTextField(event.target)) return
  if (isMarking.value && handleMarkKey(event)) return
  // Arrows page while marking too, since the composer's images open ready to mark.
  const delta = KEY_STEPS[event.key]
  if (!delta || !hasSeveral.value) return
  event.preventDefault()
  step(delta)
})

// Esc closes the preview at once, before Reka hands it to the newest layer: with the pointer
// resting on a tool, that is the tool's tooltip, and Esc only hid the hint. On the window, as focus
// drops to the page once a note closes. A note being written stops its Esc before it gets here, to
// cancel the note instead. A held key repeats: the Esc that closed the list of notes must not go
// on to close the preview.
useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (!isOpen.value || event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
  event.preventDefault()
  if (!event.repeat) setOpen(false)
})

// A marked copy marked again numbers on after what is painted into it already, and its notes
// from earlier rounds come along to change.
watch(current, (image) => markup.load(image, index.value), { immediate: true })

watch(index, () => {
  natural.value = null
  zoom.value = 1
})

watch(isOpen, (open) => {
  if (open) {
    dismissHint()
    mode.value = startModeOf(initialMode, !!target)
    return
  }
  markup.endNote()
  mode.value = 'view'
  zoom.value = 1
})

// The phone shows strokes only while marking, so it switches for the ones that are there already:
// kept from before the preview was closed, or drawn before a desktop window got this narrow. After
// the watcher above, which picks the mode to open in.
watch([isPhone, isOpen, markup.strokes], ([phone, open, strokes]) => {
  if (phone && open && strokes.length) mode.value = 'mark'
})
</script>

<template>
  <Dialog :open="isOpen" @update:open="setOpen">
    <DialogContent
      :show-close-button="false"
      class="inset-0 flex h-dvh max-h-none w-screen max-w-none translate-x-0 translate-y-0 flex-col rounded-none text-stage-foreground ring-0 sm:max-w-none"
      :class="isPhone ? 'gap-0 bg-stage p-0 pt-safe px-safe' : 'gap-3.5 bg-stage/75 px-10 py-6'"
      @open-auto-focus="focusStage"
    >
      <template v-if="current">
        <ChatLightboxHeader
          :name="current.name"
          :meta
          :counter
          :is-phone
          :is-marking
          @close="setOpen(false)"
          @cancel="discard"
          @download="download"
        />

        <template v-if="isPhone">
          <ChatLightboxStage
            ref="stage"
            :image="current"
            :natural
            :zoom="1"
            :is-marking
            :can-page="hasSeveral"
            is-phone
            @step="step"
            @load="natural = $event"
          />
          <ChatMarkupSheet
            v-if="isMarking"
            :is-applying
            :has-comment="!isAttachment"
            @apply="apply('compose')"
            @send="apply('send')"
          />
          <ChatLightboxPhoneBar
            v-else
            class="pb-safe"
            :index
            :total="images.length"
            :can-mark="!!target"
            :has-comment="!isAttachment"
            :is-applying
            @step="step"
            @copy="copy"
            @mark="mode = 'mark'"
            @apply="apply('compose')"
            @send="apply('send')"
          />
        </template>

        <!-- One dialog: the comment sits under the image and its tools, not in a second panel. -->
        <div v-else class="flex min-h-0 flex-1 flex-col items-center gap-3.5">
          <ChatLightboxStage
            ref="stage"
            class="w-full"
            :image="current"
            :natural
            :zoom
            :is-marking
            :can-page="hasSeveral"
            :is-phone="false"
            @step="step"
            @load="natural = $event"
          />
          <ChatLightboxToolbar
            v-model:zoom="zoom"
            class="max-w-full flex-wrap justify-center"
            :can-mark="!!target"
            @copy="copy"
            @download="download"
          />
          <ChatMarkupComment
            v-if="target && (isMarking || !isAttachment || !!current.notes?.length)"
            class="w-full max-w-200 shrink-0"
            :is-marking
            :has-comment="!isAttachment"
            :is-applying
            @discard="discard"
            @apply="apply('compose')"
            @send="apply('send')"
          />
        </div>
      </template>
    </DialogContent>
  </Dialog>
</template>
