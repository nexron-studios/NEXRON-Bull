<script setup lang="ts">
import { Laptop, Power } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import NchIconButton from '@/components/common/NchIconButton.vue'
import SettingsSwitchRow from '@/components/settings/SettingsSwitchRow.vue'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { usePower } from '@/composables/usePower'

// Keeps the computer awake for Claude and shuts it down afterwards; a dot while a shutdown is ahead.
const { t } = useI18n()
const { isSupported, keepAwake, isShutdownArmed } = usePower()
</script>

<template>
  <Popover v-if="isSupported">
    <PopoverTrigger as-child>
      <NchIconButton
        :label="isShutdownArmed ? t('power.armed') : t('power.title')"
        size="icon-sm"
        class="relative shrink-0"
      >
        <Power class="size-4" aria-hidden="true" />
        <span
          v-if="isShutdownArmed"
          class="absolute top-1 right-1 size-1.5 rounded-full bg-warning"
          aria-hidden="true"
        />
      </NchIconButton>
    </PopoverTrigger>
    <PopoverContent align="end" :collision-padding="8" class="w-88 gap-4 p-4">
      <SettingsSwitchRow
        v-model="keepAwake"
        :icon="Laptop"
        :title="t('power.keep_awake')"
        :hint="t('power.keep_awake_hint')"
      />
      <SettingsSwitchRow
        v-model="isShutdownArmed"
        :icon="Power"
        :title="t('power.shutdown')"
        :hint="t('power.shutdown_hint')"
      />
    </PopoverContent>
  </Popover>
</template>
