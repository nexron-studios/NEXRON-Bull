<script setup lang="ts">
import { Circle, CircleDot } from '@lucide/vue'
import BrandClawdMark from '@/components/brand/BrandClawdMark.vue'

// One model in the picker: radio mark, Clawd, Claude Code's name and Bull's short hint.
defineProps<{ name: string; hint: string | null; isPicked: boolean }>()

const emit = defineEmits<{ pick: [] }>()
</script>

<template>
  <button
    type="button"
    :aria-pressed="isPicked"
    class="flex min-h-9 touch-manipulation items-center gap-2.5 rounded-md px-2.5 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-muted"
    @click="emit('pick')"
  >
    <CircleDot v-if="isPicked" class="size-3.5 text-brand" aria-hidden="true" />
    <Circle v-else class="size-3.5 text-muted-foreground" aria-hidden="true" />
    <BrandClawdMark :size="9" />
    <span class="w-24 shrink-0 text-small font-medium">{{ name }}</span>
    <span v-if="hint" class="min-w-0 truncate text-meta text-muted-foreground">{{ hint }}</span>
  </button>
</template>
