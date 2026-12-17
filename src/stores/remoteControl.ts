import { ref } from 'vue'
import { defineStore } from 'pinia'
import { agentdService } from '@/api/services/agentd.service'
import { useChatStore } from '@/stores/chat'
import { remoteStateOfEvent, type RemoteState } from '@/utils/remoteControl'

/**
 * Remote Control per tab, as Claude Code's `/remote-control`: the tab's Claude joins claude.ai,
 * so the Claude app on the phone lists the session and can write into it. Claude itself holds
 * the connection (control request `remote_control`); Bull only asks and follows its
 * `bridge_state` events. It ends with Claude, so a tab whose Claude exits is off again.
 */
export const useRemoteControlStore = defineStore('remoteControl', () => {
  const states = ref<Readonly<Record<string, RemoteState>>>({})

  const stateOf = (tabId: string): RemoteState => states.value[tabId] ?? 'off'

  const setState = (tabId: string, state: RemoteState) => {
    states.value = { ...states.value, [tabId]: state }
  }

  agentdService.onEvent((event) => {
    if (event.type === 'exited') return setState(event.tab, 'off')
    if (event.type !== 'claude') return
    const state = remoteStateOfEvent(event.event)
    if (state) setState(event.tab, state)
  })

  /** Turns it on (starting Claude in an ended tab) or off; rejects with Claude's refusal. */
  const toggle = async (tabId: string) => {
    const chat = useChatStore()
    const wasOn = stateOf(tabId) !== 'off'
    setState(tabId, wasOn ? 'off' : 'connecting')
    try {
      if (!wasOn) await chat.ensureStarted(tabId)
      await chat.askClaude(tabId, { subtype: 'remote_control', enabled: !wasOn })
    } catch (error) {
      setState(tabId, wasOn ? 'on' : 'off')
      throw error
    }
  }

  return { stateOf, toggle }
})
