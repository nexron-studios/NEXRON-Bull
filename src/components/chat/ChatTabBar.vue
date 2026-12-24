<script setup lang="ts">
import { computed, nextTick, onMounted, useTemplateRef, watch } from 'vue'
import { X } from '@lucide/vue'
import { useEventListener, useMounted, useResizeObserver, useScroll } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { VueDraggable } from 'vue-draggable-plus'
import { useI18n } from 'vue-i18n'
import NchIconButton from '@/components/common/NchIconButton.vue'
import ChatMutedMark from '@/components/chat/ChatMutedMark.vue'
import ChatStatusIcon from '@/components/chat/ChatStatusIcon.vue'
import ChatTitleText from '@/components/chat/ChatTitleText.vue'
import SessionContextMenu from '@/components/session/SessionContextMenu.vue'
import TerminalNewMenu from '@/components/terminal/TerminalNewMenu.vue'
import TerminalTabList from '@/components/terminal/TerminalTabList.vue'
import { useDragOptions } from '@/composables/useDragOptions'
import { useFlipMove } from '@/composables/useFlipMove'
import { useShortcutLabels } from '@/composables/useShortcutLabels'
import { useSlidingMarker } from '@/composables/useSlidingMarker'
import { useChatStore } from '@/stores/chat'
import type { TerminalRequest } from '@/stores/terminalRequests'
import { openQuestionOf } from '@/utils/answerCallouts'
import { isEmptyChat } from '@/utils/sessionList'
import type { ChatTabState } from '@/utils/chatTab'
import type { TerminalEntry } from '@/utils/terminalEntry'
import { shownStatusOf } from '@/utils/shownStatus'
import { targetOfTab } from '@/utils/sessionActions'
import { nearestScrollOf } from '@/utils/nearestScroll'
import { MOVE_CHORD, moveStepOf } from '@/utils/shortcuts'

// The tabs of one machine. `activeId` is the chat or terminal tab on screen; `here` is where
// "Terminal here" opens.
const { tabs, terminalTabs, activeId, here } = defineProps<{
  tabs: ChatTabState[]
  terminalTabs: TerminalEntry[]
  activeId: string | null
  here: TerminalRequest
}>()
const emit = defineEmits<{
  select: [id: string]
  selectTerminal: [id: string]
  close: [id: string]
  new: []
  reorder: [ids: string[]]
  move: [id: string, step: -1 | 1]
}>()

const bar = useTemplateRef<HTMLElement>('bar')
const list = useTemplateRef('list')
const line = useTemplateRef<HTMLElement>('line')

// Many tabs first shrink down to this width each, title truncated; past that the bar scrolls.
const TAB_MIN_REM = 8
const TAB_GAP_REM = 0.25

const { t } = useI18n()
const { ariaOf } = useShortcutLabels()
const dragOptions = useDragOptions('x')
const { finishRanks, tabFinishRanks } = storeToRefs(useChatStore())
const tabOrder = () => tabs.map((tab) => tab.id).join('|')
const activeCell = () =>
  activeId ? (bar.value?.querySelector<HTMLElement>(`[data-tab-cell="${activeId}"]`) ?? null) : null
// A chat that finishes moves to its place in the finish order; the tabs slide there.
const { skipNext: skipNextMove } = useFlipMove(bar, 'data-tab-cell', tabOrder)
// The underline glides to a newly selected tab and along with the active tab when the order
// changes, on the same spring as the tabs.
const {
  box: underline,
  measure: measureUnderline,
  skipNext: skipNextUnderline
} = useSlidingMarker(bar, line, () => `${activeId}|${tabOrder()}`, activeCell)

const handleDrop = (moved: ChatTabState[]) => {
  skipNextMove()
  skipNextUnderline()
  emit(
    'reorder',
    moved.map((tab) => tab.id)
  )
}
// Tabs that no longer fit fade out at the edge they are hidden behind, so the bar says it goes on.
const { arrivedState, measure: measureScroll } = useScroll(bar)
// `arrivedState` claims "more to the right" before anything is measured.
const isMounted = useMounted()
const hasMoreLeft = computed(() => isMounted.value && !arrivedState.left)
const hasMoreRight = computed(() => isMounted.value && !arrivedState.right)

// The list may shrink its tabs, but never below their minimum width: a flex item's own minimum is
// its content, which with truncating titles is their full width, so it is given explicitly.
const listMinWidth = computed(
  () => `${tabs.length * TAB_MIN_REM + Math.max(tabs.length - 1, 0) * TAB_GAP_REM}rem`
)

// The sliding marker observes the active tab itself (terminal tabs sit outside `list`). A chat tab
// left of it that changes width moves it without resizing it, but resizes the whole list.
useResizeObserver(list, measureUnderline)
useResizeObserver([bar, list], () => measureScroll())

// A mouse wheel only scrolls up and down; over the bar it scrolls the tabs sideways. A touchpad's
// own sideways swipe is left to the browser.
useEventListener(
  bar,
  'wheel',
  (event: WheelEvent) => {
    const el = bar.value
    if (!el || el.scrollWidth <= el.clientWidth) return
    if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return
    event.preventDefault()
    el.scrollLeft += event.deltaY
  },
  { passive: false }
)

// Ctrl+Shift+Left/Right is the keyboard way of dragging; focus stays on the moved tab.
const handleKeydown = async (event: KeyboardEvent, id: string) => {
  const step = moveStepOf(event)
  if (!step) return
  event.preventDefault()
  emit('move', id, step)
  await nextTick()
  bar.value?.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)?.focus()
}

// After the render that renamed, opened or closed a tab, so the new geometry is measured.
watch(
  () => [...tabs, ...terminalTabs].map((tab) => `${tab.id}:${tab.title}`).join('|'),
  measureUnderline,
  { flush: 'post' }
)

// A tab selected out of sight (a new terminal at the end, a chat picked in the sidebar, the last
// one of another machine) scrolls into view. Only the bar moves: `scrollIntoView` also scrolled the
// clipped header around it.
const revealActive = () => {
  const el = bar.value
  const cell = activeCell()
  if (!el || !cell) return
  const item = cell.getBoundingClientRect()
  const viewStart = el.getBoundingClientRect().left + el.clientLeft
  el.scrollLeft = nearestScrollOf(
    { itemStart: item.left, itemEnd: item.right, viewStart, viewEnd: viewStart + el.clientWidth },
    el.scrollLeft
  )
}
watch(() => activeId, revealActive, { flush: 'post' })
onMounted(revealActive)

// Geist loads after the first paint; the tabs are measured again in their real width.
onMounted(() => void document.fonts.ready.then(measureUnderline))
</script>

<template>
  <div class="flex min-w-0 flex-1 items-center gap-1 self-stretch">
    <div class="motion-fade-in relative flex min-w-0 self-stretch">
      <nav
        ref="bar"
        class="relative flex min-w-0 flex-1 scrollbar-none items-center gap-1 overflow-x-auto"
        :aria-label="t('global.app_name')"
      >
        <!-- Drawn in the tab's own width; only the glide scales it (Figma "16 Motion"). A 1 px line
         scaled to the width also scaled its pixel rounding under the UI zoom and fell short. -->
        <span
          ref="line"
          class="pointer-events-none absolute bottom-0 left-0 h-0.5 origin-left bg-brand"
          :class="{ invisible: !underline }"
          :style="
            underline
              ? { width: `${underline.width}px`, transform: `translateX(${underline.x}px)` }
              : undefined
          "
          aria-hidden="true"
        />
        <VueDraggable
          ref="list"
          :model-value="tabs"
          class="flex min-w-0 items-center gap-1"
          :style="{ minWidth: listMinWidth }"
          v-bind="dragOptions"
          @update:model-value="handleDrop"
        >
          <!-- Right click: mute the chat, and what its "…" offers. -->
          <SessionContextMenu
            v-for="tab in tabs"
            :key="tab.id"
            :target="targetOfTab(tab)"
            as="div"
            :data-tab-cell="tab.id"
            class="group flex max-w-60 min-w-32 items-center rounded-lg border"
            :class="
              tab.id === activeId ? 'border-border bg-card' : 'border-transparent hover:bg-muted/60'
            "
          >
            <button
              type="button"
              class="flex min-w-0 items-center gap-2 py-1.5 pr-1 pl-3 text-small"
              :data-tab-id="tab.id"
              :aria-current="tab.id === activeId ? 'page' : undefined"
              :aria-keyshortcuts="ariaOf(MOVE_CHORD)"
              @click="emit('select', tab.id)"
              @keydown="handleKeydown($event, tab.id)"
            >
              <ChatStatusIcon
                :status="shownStatusOf(tab)"
                :is-empty="isEmptyChat(tab)"
                :rank="tabFinishRanks.get(tab.id) ?? null"
                :is-seen="!finishRanks.has(tab.id)"
                :is-newest-unseen="finishRanks.get(tab.id) === 1"
                :is-failed="tab.notice !== null"
                :is-waiting="tab.limit.kind === 'waiting'"
                :has-question="openQuestionOf(tab) !== null"
              />
              <span
                class="truncate"
                :class="tab.id === activeId ? 'text-foreground' : 'text-subtle'"
              >
                <ChatTitleText :title="tab.title || t('chat.new_chat')" :tab />
              </span>
              <ChatMutedMark v-if="tab.isMuted" />
            </button>
            <NchIconButton
              :label="t('chat.close_tab')"
              size="icon-xs"
              class="mr-1"
              data-no-drag
              @click="emit('close', tab.id)"
            >
              <X aria-hidden="true" />
            </NchIconButton>
          </SessionContextMenu>
        </VueDraggable>
        <TerminalTabList :tabs="terminalTabs" :active-id @select="emit('selectTerminal', $event)" />
      </nav>
      <div
        class="pointer-events-none absolute inset-y-0 left-0 w-8 bg-linear-to-r from-background to-transparent transition-opacity duration-150 ease-out"
        :class="hasMoreLeft ? 'opacity-100' : 'opacity-0'"
        aria-hidden="true"
      />
      <div
        class="pointer-events-none absolute inset-y-0 right-0 w-8 bg-linear-to-l from-background to-transparent transition-opacity duration-150 ease-out"
        :class="hasMoreRight ? 'opacity-100' : 'opacity-0'"
        aria-hidden="true"
      />
    </div>
    <!-- Outside the scrolling tabs, so a new chat is one click away however many are open. -->
    <div class="shrink-0"><TerminalNewMenu :here @new-chat="emit('new')" /></div>
  </div>
</template>
