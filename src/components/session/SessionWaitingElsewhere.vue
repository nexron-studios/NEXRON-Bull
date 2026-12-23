<script setup lang="ts">
import { ChevronRight } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import type { MachineTab } from '@/utils/machineTabs'

// Below "nothing is waiting for you": the other machines where something is, one tap away.
const { machines } = defineProps<{ machines: MachineTab[] }>()
const emit = defineEmits<{ show: [key: string] }>()

const { t } = useI18n()
</script>

<template>
  <div v-if="machines.length" class="flex min-w-0 flex-wrap gap-1.5">
    <Button
      v-for="machine in machines"
      :key="machine.key"
      variant="outline"
      size="xs"
      class="touch-hit relative max-w-full pointer-coarse:h-9"
      @click="emit('show', machine.key)"
    >
      <span class="size-1.5 shrink-0 rounded-full bg-critical" aria-hidden="true" />
      <span class="truncate">{{ t('sidebar.waiting_elsewhere', { machine: machine.label }) }}</span>
      <ChevronRight aria-hidden="true" />
    </Button>
  </div>
</template>
