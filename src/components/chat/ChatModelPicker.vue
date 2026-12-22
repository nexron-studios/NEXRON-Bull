<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { ChevronRight } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import ChatEffortSteps from '@/components/chat/ChatEffortSteps.vue'
import ChatModelOption from '@/components/chat/ChatModelOption.vue'
import NchRangeSwitch from '@/components/common/NchRangeSwitch.vue'
import { useIsPhone } from '@/composables/useViewport'
import { useChatSettingsStore } from '@/stores/chatSettings'
import { useClaudeModelsStore } from '@/stores/claudeModels'
import type { ClaudeModelProps } from '@/types/agentd.type'
import type { ChatTabState } from '@/utils/chatTab'
import { isModelAlias, pickedModelOf } from '@/utils/claudeModels'
import { effortList, isEffort, type Effort, type SessionSettings } from '@/utils/sessionSettings'
import { modelFamilyOf } from '@/utils/tabInsights'

// Model and effort of a running chat (Figma "33", "M29"): the popover above the model chip and
// the phone's "this chat" sheet. Each change goes to Claude at once. The models are the ones the
// chat's Claude Code lists, so a new release shows up without a change here; older versions sit
// under "more models", as in Claude Code's own `/model`.
const { tab, settings } = defineProps<{ tab: ChatTabState; settings: SessionSettings }>()

const { t } = useI18n()
const chatSettings = useChatSettingsStore()
const claudeModels = useClaudeModelsStore()
const isPhone = useIsPhone()
const moreId = useId()

const models = computed(() => claudeModels.modelsOf(tab.id))
const mainModels = computed(() => models.value.filter((model) => !model.is_overflow))
const moreModels = computed(() => models.value.filter((model) => model.is_overflow))
const picked = computed(() => pickedModelOf(models.value, settings.model))
const isMoreOpen = ref(false)
const effortOptions = computed(() =>
  effortList.map((value) => ({ value, label: t(`composer.efforts.${value}`) }))
)
// An alias gets the family's hint; a pinned version in the main list is the one before the alias.
const hintOf = (model: ClaudeModelProps): string | null => {
  if (model.is_overflow) return null
  if (!isModelAlias(model)) return t('composer.model_hints.previous')
  const family = modelFamilyOf(model.value)
  return family ? t(`composer.model_hints.${family}`) : null
}

// Nothing pressed while the chat runs on an effort the composer does not offer (or none known).
const effort = computed<Effort | ''>({
  get: () => (settings.effort && isEffort(settings.effort) ? settings.effort : ''),
  set: (value) => {
    if (value) void chatSettings.setEffort(tab.id, value)
  }
})
// Opens once the chat turns out to run on an older version, also when the list arrives late.
watch(
  () => moreModels.value.some((model) => model.value === picked.value),
  (isPickedHidden) => {
    if (isPickedHidden) isMoreOpen.value = true
  },
  { immediate: true }
)
</script>

<template>
  <div class="flex flex-col gap-1">
    <p class="px-2.5 pt-1.5 text-meta font-medium text-muted-foreground">
      {{ t('chat.model') }}
    </p>
    <div role="group" :aria-label="t('chat.model')" class="flex flex-col">
      <ChatModelOption
        v-for="model in mainModels"
        :key="model.value"
        :name="model.display_name"
        :hint="hintOf(model)"
        :is-picked="picked === model.value"
        @pick="chatSettings.setModel(tab.id, model.value)"
      />
    </div>
    <template v-if="moreModels.length">
      <button
        type="button"
        :aria-expanded="isMoreOpen"
        :aria-controls="moreId"
        class="flex min-h-9 touch-manipulation items-center gap-2.5 rounded-md px-2.5 text-left text-meta font-medium text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        @click="isMoreOpen = !isMoreOpen"
      >
        <ChevronRight
          class="size-3.5 transition-transform duration-150 ease-out"
          :class="{ 'rotate-90': isMoreOpen }"
          aria-hidden="true"
        />
        {{ t('composer.more_models') }}
      </button>
      <Transition name="row-grow">
        <div v-if="isMoreOpen" :id="moreId">
          <div role="group" :aria-label="t('composer.more_models')" class="flex flex-col">
            <ChatModelOption
              v-for="model in moreModels"
              :key="model.value"
              :name="model.display_name"
              :hint="null"
              :is-picked="picked === model.value"
              @pick="chatSettings.setModel(tab.id, model.value)"
            />
          </div>
        </div>
      </Transition>
    </template>
    <p class="px-2.5 pt-2 text-meta font-medium text-muted-foreground">
      {{ t('composer.effort') }}
    </p>
    <NchRangeSwitch v-model="effort" :options="effortOptions" :label="t('composer.effort')" is-full>
      <template #option="{ option }">
        <span class="flex items-center justify-center gap-1">
          <!-- Five labels with bars need about 72 px each; a phone sheet gives them 45 to 65. -->
          <ChatEffortSteps v-if="option.value && !isPhone" :effort="option.value" />
          {{ option.label }}
        </span>
      </template>
    </NchRangeSwitch>
    <p class="px-2.5 pt-1.5 pb-1 text-meta text-muted-foreground">
      {{ t('composer.applies_next') }}
    </p>
  </div>
</template>
