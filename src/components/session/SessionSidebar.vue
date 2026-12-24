<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { PanelLeftClose, Plus, Search } from '@lucide/vue'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import BrandBullLogo from '@/components/brand/BrandBullLogo.vue'
import BrandNexronLogo from '@/components/brand/BrandNexronLogo.vue'
import NchIconButton from '@/components/common/NchIconButton.vue'
import NchThemeToggle from '@/components/common/NchThemeToggle.vue'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent } from '@/components/ui/tabs'
import ChatNotifyToggle from '@/components/chat/ChatNotifyToggle.vue'
import NavSegments from '@/components/nav/NavSegments.vue'
import PowerMenu from '@/components/power/PowerMenu.vue'
import SessionGroupList from '@/components/session/SessionGroupList.vue'
import SessionMachineTabs from '@/components/session/SessionMachineTabs.vue'
import SessionPhoneHeader from '@/components/session/SessionPhoneHeader.vue'
import SessionQuotaFooter from '@/components/session/SessionQuotaFooter.vue'
import StaleAgentdCard from '@/components/update/StaleAgentdCard.vue'
import UpdateSidebarCard from '@/components/update/UpdateSidebarCard.vue'
import { isUnreachableError } from '@/api/agentdErrors'
import { isDesktopApp } from '@/lib/platform'
import SessionSearchField from '@/components/session/SessionSearchField.vue'
import SettingsLink from '@/components/settings/SettingsLink.vue'
import { useChatNavigation } from '@/composables/useChatNavigation'
import { useMachineSwitch } from '@/composables/useMachineSwitch'
import { useSessionList } from '@/composables/useSessionList'
import { useSidebarMachine } from '@/composables/useSidebarMachine'
import { useShortcutLabels } from '@/composables/useShortcutLabels'
import { NEW_SESSION_CHORD } from '@/utils/shortcuts'
import { useChatStore } from '@/stores/chat'
import { machineTabsOf, waitingElsewhereOf } from '@/utils/machineTabs'
import { tabDirectionOf, type TabDirection } from '@/utils/motion'
import type { SessionRow } from '@/utils/sessionList'

// `isWide`: the sidebar fills the window, rows become one-line columns and the header tools move in.
// `isPhone`: the list is the phone's home screen, with its own top bar.
const {
  isWide = false,
  isPhone = false,
  hasSearchOnOpen = false
} = defineProps<{
  isWide?: boolean
  isPhone?: boolean
  /** Opened from the rail's search button: start with the search field focused */
  hasSearchOnOpen?: boolean
}>()
const emit = defineEmits<{ new: []; hide: []; opened: [] }>()

const isSearchOpen = ref(false)
const query = ref('')

const { t } = useI18n()
const { labelOf } = useShortcutLabels()
const chat = useChatStore()
const { activeId } = storeToRefs(chat)
const { shownChatId } = useChatNavigation()
const {
  machineKey,
  machine,
  machineLabel,
  segments,
  tabsByMachine,
  listErrors,
  unreachable,
  switcherKind
} = useSidebarMachine()
const { rows, groups, now, isRanked, isPending, error, isFetching, refetch, reorder } =
  useSessionList(machine, query)

const direction = ref<TabDirection>('next')
const machineSwitch = useMachineSwitch(direction)

const hasListFailed = computed(() => !!error.value || listErrors.value.has(machine.value))
const isUnreachable = computed(
  () => isUnreachableError(error.value) || unreachable.value.has(machine.value)
)
const machineTabs = computed(() =>
  machineTabsOf(
    segments.value,
    machineKey.value,
    tabsByMachine.value,
    unreachable.value,
    now.value.getTime()
  )
)
const waitingElsewhere = computed(() => waitingElsewhereOf(machineTabs.value))

const toggleSearch = () => {
  isSearchOpen.value = !isSearchOpen.value
  query.value = ''
}

const resetSearch = () => {
  query.value = ''
}

const open = (row: SessionRow) => {
  activeId.value = row.tab.id
  emit('opened')
}

// Before the render that swaps the lists, so both already move the right way.
watch(
  machineKey,
  (next, previous) => {
    direction.value = tabDirectionOf(
      segments.value.map((segment) => segment.key),
      previous,
      next
    )
  },
  { flush: 'pre' }
)

onMounted(() => {
  if (hasSearchOnOpen) toggleSearch()
})
</script>

<template>
  <div class="@container relative flex h-full min-h-0 flex-col gap-3 bg-background">
    <SessionPhoneHeader
      v-if="isPhone"
      v-model:search-open="isSearchOpen"
      v-model:query="query"
      @close-search="toggleSearch"
    />
    <div v-else class="flex h-12 shrink-0 items-center gap-2 pr-2 pl-4">
      <!-- Like the homeserver start page: name | NEXRON logo -->
      <div class="mr-1 flex min-w-0 flex-1 items-center gap-3 select-none">
        <span
          class="flex items-center gap-2 font-wordmark text-title leading-none whitespace-nowrap uppercase"
        >
          <BrandBullLogo :size="24" />
          {{ t('global.app_name') }}
        </span>
        <!-- A narrow panel keeps bull, name and the collapse button; the studio logo goes. -->
        <span class="h-5 w-px shrink-0 bg-input @max-sidebar:hidden" aria-hidden="true" />
        <BrandNexronLogo :height="20" class="@max-sidebar:hidden" />
      </div>
      <!-- Only while the sidebar fills the window; otherwise the main toolbar holds these. -->
      <template v-if="isWide">
        <NchThemeToggle class="shrink-0" />
        <PowerMenu />
        <ChatNotifyToggle />
        <SettingsLink class="shrink-0" />
      </template>
      <NchIconButton :label="t('sidebar.hide')" size="icon-sm" @click="emit('hide')">
        <PanelLeftClose class="size-4" aria-hidden="true" />
      </NchIconButton>
    </div>

    <div v-if="!isPhone" class="flex w-full shrink-0 gap-2 px-3" :class="{ 'max-w-md': isWide }">
      <Button
        class="h-9 flex-1 justify-start bg-brand-strong text-brand-foreground hover:bg-brand-strong-hover"
        @click="emit('new')"
      >
        <Plus class="size-4" aria-hidden="true" />
        {{ t('sidebar.new_session') }}
        <kbd
          class="ml-auto rounded border border-brand-foreground/40 px-1 font-sans text-meta"
          aria-hidden="true"
          >{{ labelOf(NEW_SESSION_CHORD) }}</kbd
        >
      </Button>
      <NchIconButton
        :label="t('sidebar.search')"
        variant="outline"
        size="icon-lg"
        :aria-pressed="isSearchOpen"
        :class="{ 'bg-muted': isSearchOpen }"
        @click="toggleSearch"
      >
        <Search class="size-4" aria-hidden="true" />
      </NchIconButton>
    </div>

    <!-- The phone has its bottom bar instead. -->
    <NavSegments v-if="!isPhone" class="mx-3" :class="{ 'max-w-md': isWide }" />

    <div
      v-if="isSearchOpen && !isPhone"
      class="w-full shrink-0 px-3"
      :class="{ 'max-w-md': isWide }"
    >
      <SessionSearchField v-model="query" @close="toggleSearch" />
    </div>

    <!-- Manual: a tab that only gets the focus back with the window must not swap the chat. -->
    <Tabs v-model="machineKey" activation-mode="manual" class="min-h-0 flex-1 gap-0">
      <!-- Bull's machine list; until it arrives the switch keeps its place. -->
      <Skeleton
        v-if="switcherKind === 'pending'"
        class="mx-3 h-9 shrink-0 rounded-lg"
        :class="{ 'max-w-md': isWide }"
      />
      <SessionMachineTabs
        v-else-if="switcherKind === 'tabs'"
        :tabs="machineTabs"
        :selected="machineKey"
        class="mx-3"
        :class="{ 'w-fit max-w-[calc(100%-1.5rem)] min-w-md': isWide }"
      />
      <!-- Without the switch there is no tab to label the panel, so it is a region named after
           the machine instead of a tab panel pointing at a trigger that does not exist. -->
      <TabsContent
        :value="machineKey"
        class="relative flex min-h-0 flex-col overflow-x-clip"
        v-bind="
          switcherKind === 'tabs'
            ? {}
            : { role: 'region', 'aria-labelledby': undefined, 'aria-label': machineLabel }
        "
      >
        <!-- Another machine's chats come in from the side of its tab; what both lists show stays. -->
        <Transition :css="false" @enter="machineSwitch.onEnter" @leave="machineSwitch.onLeave">
          <SessionGroupList
            :key="machineKey"
            :groups
            :query
            :active-id="shownChatId"
            :now="now.getTime()"
            :has-rows="rows.length > 0"
            :is-pending="isPending && !hasListFailed"
            :is-error="hasListFailed"
            :is-unreachable="isUnreachable"
            :is-fetching="isFetching"
            :is-ranked="isRanked"
            :machine
            :machine-label="machineLabel"
            :waiting-elsewhere="waitingElsewhere"
            :is-wide
            :has-fab="isPhone"
            @open="open"
            @new="emit('new')"
            @reset-search="resetSearch"
            @retry="refetch()"
            @reorder="reorder"
            @show-machine="(key) => (machineKey = key)"
          />
        </Transition>
      </TabsContent>
    </Tabs>
    <UpdateSidebarCard v-if="!isPhone && isDesktopApp()" />
    <StaleAgentdCard v-if="!isPhone && isDesktopApp()" />
    <SessionQuotaFooter v-if="!isPhone" />
    <!-- The phone's main action sits in the thumb zone above the bottom bar (Fitts). Searching
         hides it: the keyboard is up then and the field has the screen. -->
    <!-- The wrapper is the Transition's element: the button's root is the renderless tooltip. -->
    <Transition name="fade">
      <div
        v-if="isPhone && !isSearchOpen"
        class="absolute right-4 bottom-4 mr-[env(safe-area-inset-right)]"
      >
        <NchIconButton
          :label="t('sidebar.new_session')"
          class="motion-press size-14 rounded-full bg-brand-strong text-brand-foreground shadow-(--shadow-lift) hover:bg-brand-strong-hover hover:text-brand-foreground"
          @click="emit('new')"
        >
          <Plus class="size-6" aria-hidden="true" />
        </NchIconButton>
      </div>
    </Transition>
  </div>
</template>
