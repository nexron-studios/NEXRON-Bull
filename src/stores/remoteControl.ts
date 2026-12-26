import { ref } from 'vue'
import { defineStore } from 'pinia'
import { promiseTimeout } from '@vueuse/core'
import { toast } from 'vue-sonner'
import { agentdService } from '@/api/services/agentd.service'
import i18n from '@/i18n'
import { useChatStore } from '@/stores/chat'
import { remoteStateOfEvent, type RemoteState } from '@/utils/remoteControl'

/** How long turning it on waits for an ended tab's Claude to start. */
const START_TIMEOUT_MS = 60 * 1000

/**
 * Remote Control per tab, as Claude Code's `/remote-control`: the tab's Claude joins claude.ai,
 * so the Claude app on the phone lists the session and can write into it. Claude itself holds
 * the connection (control request `remote_control`); Bull asks and follows its `bridge_state`
 * events, which agentd replays to an app that attaches and ends with `off` when it is turned off.
 * A tab keeps wanting it while this app runs: a Claude that Bull restarts joins again.
 */
export const useRemoteControlStore = defineStore('remoteControl', () => {
  const states = ref<Readonly<Record<string, RemoteState>>>({})
  /** Tabs with a request on its way; a second click waits for it. */
  const pending = ref<ReadonlySet<string>>(new Set())
  /** Tabs the user turned it on for; their next Claude joins again. */
  const wanted = new Set<string>()
  /** Tabs whose Claude reported its bridge since the last request went out. */
  const reported = new Set<string>()

  const stateOf = (tabId: string): RemoteState => states.value[tabId] ?? 'off'
  const isPending = (tabId: string) => pending.value.has(tabId)

  const setState = (tabId: string, state: RemoteState) => {
    states.value = { ...states.value, [tabId]: state }
  }

  const setPending = (tabId: string, isNowPending: boolean) => {
    const next = new Set(pending.value)
    if (isNowPending) next.add(tabId)
    else next.delete(tabId)
    pending.value = next
  }

  const startedWithin = (tabId: string) =>
    Promise.race([
      useChatStore().ensureStarted(tabId),
      promiseTimeout(START_TIMEOUT_MS).then(() => {
        throw new Error(i18n.global.t('remote_control.start_timeout'))
      })
    ])

  /** `isRunning`: Claude has just started, so there is nothing to wait for. */
  const ask = async (tabId: string, isOn: boolean, isRunning = false) => {
    const before = stateOf(tabId)
    setPending(tabId, true)
    setState(tabId, isOn ? 'connecting' : 'off')
    reported.delete(tabId)
    try {
      if (isOn && !isRunning) await startedWithin(tabId)
      await useChatStore().askClaude(tabId, { subtype: 'remote_control', enabled: isOn })
      // A session exists once Claude answers; an older Claude may never report its bridge.
      if (isOn && !reported.has(tabId)) setState(tabId, 'on')
    } catch (error) {
      setState(tabId, before)
      throw error
    } finally {
      setPending(tabId, false)
    }
  }

  /** Turns it on (starting Claude in an ended tab) or off; rejects with Claude's refusal. */
  const toggle = async (tabId: string) => {
    if (isPending(tabId)) return
    const isOn = stateOf(tabId) === 'off'
    if (isOn) wanted.add(tabId)
    else wanted.delete(tabId)
    try {
      await ask(tabId, isOn)
    } catch (error) {
      if (isOn) wanted.delete(tabId)
      throw error
    }
  }

  const rejoin = (tabId: string) =>
    ask(tabId, true, true).catch((error: unknown) => {
      wanted.delete(tabId)
      toast.error(i18n.global.t('remote_control.rejoin_failed'), {
        description: error instanceof Error ? error.message : String(error)
      })
    })

  /**
   * Turns it on again for a tab whose Claude Bull stopped and started. `started` does that by
   * itself as long as the tab still wants it; a Claude that reports its bridge as gone on its way
   * out takes that wish along. One that is not back yet joins when it starts.
   */
  const restore = (tabId: string) => {
    if (stateOf(tabId) !== 'off' || isPending(tabId)) return
    wanted.add(tabId)
    const tab = useChatStore().tabs.find((t) => t.id === tabId)
    if (tab && tab.status !== 'ended') void rejoin(tabId)
  }

  agentdService.onEvent((event) => {
    if (event.type === 'exited') return setState(event.tab, 'off')
    if (event.type === 'started') {
      const isRestarted = wanted.has(event.tab) && stateOf(event.tab) === 'off'
      if (isRestarted && !isPending(event.tab)) void rejoin(event.tab)
      return
    }
    if (event.type !== 'claude') return
    const state = remoteStateOfEvent(event.event)
    // A late report of Claude's while it is being turned off must not light the switch again.
    if (!state || (isPending(event.tab) && state !== 'off' && stateOf(event.tab) === 'off')) return
    reported.add(event.tab)
    if (state === 'off') wanted.delete(event.tab)
    else wanted.add(event.tab)
    setState(event.tab, state)
  })

  return { stateOf, isPending, toggle, restore }
})
