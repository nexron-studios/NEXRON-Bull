<script setup lang="ts">
import { useTemplateRef } from 'vue'
import { Unplug } from '@lucide/vue'
import { TabsTrigger } from 'reka-ui'
import { useI18n } from 'vue-i18n'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useClippedTooltip } from '@/composables/useClippedTooltip'
import type { MachineTab } from '@/utils/machineTabs'

// One machine in the switch: its name, and what is going on there while it is hidden. Reka's own
// trigger, not the shadcn one: that paints the active tab itself and would double the marker.
// No icon: Bull does not know whether a machine is a server or a PC.
const { tab } = defineProps<{ tab: MachineTab }>()

const name = useTemplateRef<HTMLElement>('name')

const { t } = useI18n()
const { open, setOpen } = useClippedTooltip([name])

const DOT_CLASS = { needs: 'bg-critical', running: 'bg-warning', done: 'bg-good' } as const
</script>

<template>
  <TabsTrigger
    :value="tab.key"
    class="motion-press relative flex h-full min-w-0 touch-manipulation items-center justify-center rounded-md px-2 text-small text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset data-active:font-medium data-active:text-foreground"
  >
    <!-- The tooltip sits inside the tab: as its trigger it would overwrite the tab's data-state. -->
    <Tooltip :open @update:open="setOpen">
      <TooltipTrigger as="span" class="flex w-full items-center justify-center gap-1.5">
        <!-- The hidden copy asks for the name's width, at most 5.5rem: the tab never gets narrower
             than that, while the name itself may use whatever room the tab has. -->
        <span class="flex min-w-0 flex-col">
          <span class="invisible h-0 max-w-22 overflow-hidden font-medium" aria-hidden="true">{{
            tab.label
          }}</span>
          <span ref="name" class="truncate">{{ tab.label }}</span>
        </span>
        <Unplug v-if="tab.isUnreachable" class="size-3.5 shrink-0" aria-hidden="true" />
        <span
          v-else-if="tab.state"
          class="size-1.5 shrink-0 rounded-full"
          :class="DOT_CLASS[tab.state]"
          aria-hidden="true"
        />
        <span v-if="tab.isUnreachable" class="sr-only">{{ t('sidebar.unreachable') }}</span>
        <span v-else-if="tab.state" class="sr-only">{{
          t(`sidebar.machine_state.${tab.state}`)
        }}</span>
      </TooltipTrigger>
      <TooltipContent>{{ tab.label }}</TooltipContent>
    </Tooltip>
  </TabsTrigger>
</template>
