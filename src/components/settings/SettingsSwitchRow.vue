<script setup lang="ts">
import { useId, type Component } from 'vue'
import { Switch } from '@/components/ui/switch'

// One on/off setting: what it does, a line on how, and the switch; the whole row toggles it.
// An icon in front where the setting stands alone in its card (Figma "42f").
defineProps<{ title: string; hint: string; icon?: Component; disabled?: boolean }>()

const isOn = defineModel<boolean>({ required: true })

const id = useId()
</script>

<template>
  <div class="flex items-center gap-3">
    <component
      :is="icon"
      v-if="icon"
      class="size-4 shrink-0 text-muted-foreground"
      aria-hidden="true"
    />
    <label
      :for="id"
      class="flex min-w-0 flex-1 flex-col gap-0.5"
      :class="disabled ? 'cursor-default' : 'cursor-pointer'"
    >
      <span :id="`${id}-title`" class="text-small">{{ title }}</span>
      <span :id="`${id}-hint`" class="text-meta text-muted-foreground">{{ hint }}</span>
    </label>
    <Switch
      :id
      v-model="isOn"
      :disabled
      :aria-labelledby="`${id}-title`"
      :aria-describedby="`${id}-hint`"
    />
  </div>
</template>
