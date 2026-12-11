<script setup lang="ts">
import { computed } from 'vue'
import { BellRing } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import SettingsSwitchRow from '@/components/settings/SettingsSwitchRow.vue'
import { usePushSetting } from '@/composables/usePushSetting'

// Push on this phone or browser: the bridge tells it when a chat needs the user, finished or
// failed, even with Bull closed. The app window has its own system notifications instead.
const { t } = useI18n()
const { state, isBusy, setOn } = usePushSetting()

const isOn = computed({
  get: () => state.value === 'on',
  set: (value: boolean) => void setOn(value)
})
const canSwitch = computed(() => state.value === 'on' || state.value === 'off')
</script>

<template>
  <div class="rounded-xl border border-border bg-card px-3.5 py-3 @3xl:px-4">
    <SettingsSwitchRow
      v-model="isOn"
      :icon="BellRing"
      :title="t('notifications.push.title')"
      :hint="t(`notifications.push.hint.${state}`)"
      :disabled="!canSwitch || isBusy"
      :aria-busy="isBusy"
    />
  </div>
</template>
