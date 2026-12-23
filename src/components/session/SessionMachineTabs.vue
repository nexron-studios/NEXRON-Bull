<script setup lang="ts">
import { computed, nextTick, useTemplateRef, watch } from 'vue'
import { usePreferredReducedMotion, useResizeObserver } from '@vueuse/core'
import { TabsList } from 'reka-ui'
import { useI18n } from 'vue-i18n'
import SessionMachineTab from '@/components/session/SessionMachineTab.vue'
import { useScrollEdges } from '@/composables/useScrollEdges'
import { useSlidingMarker } from '@/composables/useSlidingMarker'
import type { MachineTab } from '@/utils/machineTabs'

// The machine switch of the sidebar: every machine as a tab, justified over the full width. Tabs
// share it equally as long as their names fit; then the row scrolls sideways.
const { tabs, selected } = defineProps<{ tabs: MachineTab[]; selected: string }>()

const list = useTemplateRef<HTMLElement>('list')
const marker = useTemplateRef<HTMLElement>('marker')

const { t } = useI18n()
const motion = usePreferredReducedMotion()
const { hasMoreLeft, hasMoreRight } = useScrollEdges(list)
const activeTab = () => list.value?.querySelector<HTMLElement>('[data-state="active"]') ?? null
const { box } = useSlidingMarker(list, marker, () => selected, activeTab)
const markerStyle = computed(() =>
  box.value ? { width: `${box.value.width}px`, transform: `translateX(${box.value.x}px)` } : {}
)

// Centred, so the neighbours stay in view as the next step to either side.
const reveal = (behavior: ScrollBehavior) => {
  const tab = activeTab()
  if (!list.value || !tab) return
  const left = tab.offsetLeft - (list.value.clientWidth - tab.offsetWidth) / 2
  list.value.scrollTo({ left, behavior })
}

watch(
  () => selected,
  async () => {
    await nextTick()
    reveal(motion.value === 'reduce' ? 'auto' : 'smooth')
  }
)
// On a phone the row can mount hidden behind another page, without a width to centre in: it reveals
// whenever it gets one, which on a normal mount is right away.
let hasWidth = false
useResizeObserver(list, () => {
  const hadWidth = hasWidth
  hasWidth = !!list.value?.clientWidth
  if (hasWidth && !hadWidth) reveal('auto')
})
</script>

<template>
  <div class="h-9 shrink-0 overflow-hidden rounded-lg bg-muted p-0.5 pointer-coarse:h-12">
    <TabsList as-child>
      <div
        ref="list"
        :aria-label="t('chat.machine')"
        class="relative grid h-full scrollbar-none auto-cols-[minmax(min-content,1fr)] grid-flow-col overflow-x-auto rounded-md"
        :class="{
          'mask-l-from-[calc(100%-1.5rem)]': hasMoreLeft,
          'mask-r-from-[calc(100%-1.5rem)]': hasMoreRight
        }"
      >
        <span
          ref="marker"
          class="pointer-events-none absolute inset-y-0 left-0 origin-left rounded-md bg-background shadow-sm"
          :class="{ invisible: !box }"
          :style="markerStyle"
          aria-hidden="true"
        />
        <SessionMachineTab v-for="tab in tabs" :key="tab.key" :tab />
      </div>
    </TabsList>
  </div>
</template>
