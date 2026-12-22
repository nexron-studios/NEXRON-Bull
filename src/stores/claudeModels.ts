import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { useStorage } from '@vueuse/core'
import { agentdService } from '@/api/services/agentd.service'
import type { AgentdEvent, ClaudeModelProps } from '@/types/agentd.type'
import { FALLBACK_MODELS } from '@/utils/claudeModels'

const LATEST_STORAGE_KEY = 'bull.models.latest'

/**
 * The models each tab's Claude offers (agentd's `models` event), and the last list any Claude
 * sent, kept across restarts for the "new session" dialog, where no Claude runs yet.
 */
export const useClaudeModelsStore = defineStore('claudeModels', () => {
  const byTab = ref<Record<string, ClaudeModelProps[]>>({})
  const latest = useStorage<ClaudeModelProps[]>(LATEST_STORAGE_KEY, [])

  const offered = computed(() => (latest.value.length ? latest.value : FALLBACK_MODELS))

  const modelsOf = (tabId: string): readonly ClaudeModelProps[] =>
    byTab.value[tabId] ?? offered.value

  const forget = (tabId: string) => {
    const { [tabId]: _forgotten, ...rest } = byTab.value
    byTab.value = rest
  }

  const onEvent = (event: AgentdEvent) => {
    if (event.type !== 'models' || !event.models.length) return
    byTab.value = { ...byTab.value, [event.tab]: event.models }
    latest.value = event.models
  }

  agentdService.onEvent(onEvent)

  return { byTab, latest, offered, modelsOf, forget }
})
