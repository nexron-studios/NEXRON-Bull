<script setup lang="ts">
import { computed } from 'vue'
import { Folder, GripVertical } from '@lucide/vue'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import ChatMutedMark from '@/components/chat/ChatMutedMark.vue'
import ChatStatusIcon from '@/components/chat/ChatStatusIcon.vue'
import ChatTitleText from '@/components/chat/ChatTitleText.vue'
import SessionActionsMenu from '@/components/session/SessionActionsMenu.vue'
import SessionShortId from '@/components/session/SessionShortId.vue'
import SessionContextMenu from '@/components/session/SessionContextMenu.vue'
import SessionRowBackground from '@/components/session/SessionRowBackground.vue'
import SessionRowBadges from '@/components/session/SessionRowBadges.vue'
import SessionRowLive from '@/components/session/SessionRowLive.vue'
import { useActivityLabel } from '@/composables/useActivityLabel'
import { useAgeFormat } from '@/composables/useAgeFormat'
import { useChatStore } from '@/stores/chat'
import { openQuestionOf } from '@/utils/answerCallouts'
import { backgroundWorkOf, isBusyStatus } from '@/utils/chatTab'
import { targetOfTab } from '@/utils/sessionActions'
import { liveActivityOf } from '@/utils/liveStream'
import { rowActivityOf, type SessionRow } from '@/utils/sessionList'

// Narrow: the status on a tile, beside it the title and what the chat does right now. The open chat
// lies on top as a card (Jonas, 25.12.2026). The session ID is in the wide row and the menus.
// `wide` is the full-width overview: one line per session, the step in its own column.
const {
  row,
  isActive,
  now,
  isWide = false,
  isSortable = false,
  isSeen = false
} = defineProps<{
  row: SessionRow
  isActive: boolean
  now: number
  isWide?: boolean
  isSortable?: boolean
  /** Finished and seen, next to rows that still carry a finish number: steps back */
  isSeen?: boolean
}>()
const emit = defineEmits<{ open: [] }>()

const { t } = useI18n()
const formatAge = useAgeFormat()
const activityLabel = useActivityLabel()
const { finishRanks } = storeToRefs(useChatStore())

const target = computed(() => targetOfTab(row.tab))
const rank = computed(() => finishRanks.value.get(row.tab.id) ?? null)
const isBusy = computed(() => row.group === 'needs' || row.group === 'running')
const isEmpty = computed(() => row.group === 'empty')
const age = computed(() =>
  row.since === null ? '' : formatAge.value(Math.max(0, now - row.since))
)
// A row under "needs" may also be an answer that ended on a question: its age is since the answer.
const ageLabel = computed(() =>
  t(isBusyStatus(row.status) ? 'sidebar.age_running' : 'sidebar.age_finished', { age: age.value })
)
// Its own computed: the live block changes with every token, its kind only now and then.
const liveKind = computed(() => liveActivityOf(row.tab.live))
const activity = computed(() => {
  const current = isBusy.value ? rowActivityOf(row.tab, liveKind.value) : null
  return current ? activityLabel(current) : ''
})
// Shells or agents Claude still runs get the line a busy row's activity has: under "done" a shell
// the chat left running, under "running" the agent that holds it there. While Claude itself works
// the line says what it does now instead.
const background = computed(() => (isEmpty.value ? [] : backgroundWorkOf(row.tab)))
const hasQuestion = computed(() => openQuestionOf(row.tab) !== null)
// The second line of a row where nothing runs, in the order the status icon ranks the states.
const restLabel = computed(() => {
  if (row.tab.limit.kind === 'waiting') return t('chat.status.waiting')
  if (isEmpty.value) return t('sidebar.empty_chat')
  if (hasQuestion.value) return t('chat.status.question')
  if (row.status !== 'idle') return t(`chat.status.${row.status}`)
  return row.tab.notice === null ? t('sidebar.machine_state.done') : t('chat.status.failed')
})
</script>

<template>
  <SessionContextMenu :target>
    <div class="group/row relative">
      <!-- Mouse only; the order is a preference, nothing a keyboard user needs to reach a session.
           It lies over the tile's edge, so a plain click opens the chat like the rest of the row. -->
      <span
        v-if="isSortable"
        data-drag-handle
        class="absolute inset-y-0 left-0 z-10 flex w-4 cursor-grab touch-none items-center text-muted-foreground opacity-0 transition-opacity duration-150 group-hover/row:opacity-100"
        aria-hidden="true"
        @click="emit('open')"
      >
        <!-- The dots sit in the row's padding, left of the tile. -->
        <GripVertical class="size-3.5 shrink-0" :class="{ '-translate-x-0.75': !isWide }" />
      </span>
      <button
        type="button"
        class="motion-press flex w-full touch-manipulation items-center gap-3 rounded-xl py-2 pr-2.5 text-left has-[[data-copy-id]:active]:transform-none pointer-coarse:pr-12"
        :class="[
          isWide ? 'pl-5' : 'pl-2',
          isActive ? 'bg-card shadow-sm ring-1 ring-input' : 'hover:bg-muted/60'
        ]"
        :aria-current="isActive ? 'true' : undefined"
        @click="emit('open')"
      >
        <!-- Seen: icon and title at 72 % like Figma. The muted parts keep their colour, at 72 %
             they would drop to 3:1. -->
        <span
          class="grid shrink-0 place-items-center"
          :class="[isWide ? 'size-4' : 'size-9 rounded-sm bg-muted', { 'opacity-72': isSeen }]"
        >
          <ChatStatusIcon
            :is-large="!isWide"
            :status="row.status"
            :is-empty
            :rank
            :is-failed="row.tab.notice !== null"
            :is-waiting="row.tab.limit.kind === 'waiting'"
            :has-question
          />
        </span>
        <span v-if="isWide" class="flex min-w-0 flex-1 items-center gap-4 text-small">
          <span class="flex w-64 min-w-0 shrink-0 items-center gap-1.5">
            <span class="truncate font-medium text-foreground" :class="{ 'opacity-72': isSeen }">
              <ChatTitleText :title="row.title || t('chat.new_chat')" :tab="row.tab" />
            </span>
            <ChatMutedMark v-if="row.tab.isMuted" />
          </span>
          <span
            class="flex w-40 min-w-0 shrink-0 items-center gap-1.5 text-meta text-muted-foreground"
          >
            <SessionShortId v-if="row.tab.sessionId" :session-id="row.tab.sessionId" />
            <template v-else>
              <Folder class="size-3.5 shrink-0" aria-hidden="true" />
              <span class="truncate">{{ row.folder }}</span>
            </template>
          </span>
          <span
            class="shrink-0 overflow-hidden rounded-sm border border-border px-1.5 text-meta text-subtle"
          >
            <Transition name="quip" mode="out-in">
              <span :key="row.account" class="inline-block">{{ row.account }}</span>
            </Transition>
          </span>
          <span class="min-w-0 flex-1">
            <span v-if="isEmpty" class="text-meta text-muted-foreground">
              {{ t('sidebar.empty_chat') }}
            </span>
            <SessionRowLive v-else :key="row.tab.id" :tab-id="row.tab.id" :activity :background />
          </span>
        </span>
        <span v-else class="flex min-w-0 flex-1 flex-col gap-0.5">
          <span class="flex min-w-0 items-center gap-1.5">
            <span
              class="truncate text-small font-medium text-foreground"
              :class="{ 'opacity-72': isSeen }"
            >
              <ChatTitleText :title="row.title || t('chat.new_chat')" :tab="row.tab" />
            </span>
            <ChatMutedMark v-if="row.tab.isMuted" />
            <span
              v-if="age"
              class="ml-auto shrink-0 text-meta text-muted-foreground tabular-nums pointer-fine:group-focus-within/row:opacity-0 pointer-fine:group-hover/row:opacity-0"
            >
              <span aria-hidden="true">{{ age }}</span>
              <span class="sr-only">{{ ageLabel }}</span>
            </span>
          </span>
          <span class="flex min-w-0 items-center gap-1.5 text-meta text-muted-foreground">
            <span v-if="activity" class="min-w-0 flex-1 truncate">{{ activity }}</span>
            <SessionRowBackground
              v-else-if="background.length"
              :tasks="background"
              class="flex-1"
            />
            <!-- The status icon already says this to screen readers. -->
            <span v-else class="min-w-0 flex-1 truncate" aria-hidden="true">{{ restLabel }}</span>
            <SessionRowBadges :key="row.tab.id" :tab-id="row.tab.id" />
            <span class="max-w-2/5 shrink-0 overflow-hidden">
              <Transition name="quip" mode="out-in">
                <span :key="row.account" class="block truncate">{{ row.account }}</span>
              </Transition>
            </span>
          </span>
        </span>
        <span
          v-if="isWide && age"
          class="shrink-0 self-center text-meta text-muted-foreground tabular-nums pointer-fine:group-focus-within/row:opacity-0 pointer-fine:group-hover/row:opacity-0"
        >
          <span aria-hidden="true">{{ age }}</span>
          <span class="sr-only">{{ ageLabel }}</span>
        </span>
      </button>
      <!-- Over the age on hover and focus; always there where there is no hover. -->
      <SessionActionsMenu
        v-if="target"
        :target
        :size="isWide ? 'icon-sm' : 'icon-xs'"
        :trigger-class="[
          'absolute right-1 z-10 bg-muted opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 pointer-coarse:top-1/2 pointer-coarse:size-11 pointer-coarse:-translate-y-1/2 pointer-coarse:bg-transparent pointer-coarse:opacity-100',
          isWide ? 'top-1/2 -translate-y-1/2' : 'top-1.5'
        ]"
      />
    </div>
  </SessionContextMenu>
</template>
