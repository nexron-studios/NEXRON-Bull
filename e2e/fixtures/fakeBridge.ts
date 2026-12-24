import { test as base, type WebSocketRoute } from '@playwright/test'
import { SOCKET_PATH, type BridgeMessage, type ClientMessage } from '../../bridge/src/protocol'
import type { AgentdEvent } from '../../src/types/agentd.type'
import { answerOf } from './agentdAnswers'

/**
 * A browser tab reaches agentd only through the bridge; without one Bull shows nothing but the
 * token screen. This stands in for it on the page's WebSocket: it signs in any token and answers
 * agentd requests from `agentdAnswers.ts`, so every screen renders with data.
 */

// The key `bridge.service.ts` keeps the device token under.
const TOKEN_KEY = 'bull.bridge.token'
/** Its connection never lives, so it only has to differ from the sockets' own numbers. */
const OFFLINE_CONNECTION = 1000
export const OFFLINE_MACHINE = 'laptop'

interface FakeBridge {
  /** Ends the socket like a bridge that went away; the app opens the next one by itself. */
  drop: () => Promise<void>
  /** `false` refuses every new socket. */
  isUp: boolean
}

/** The one open chat runs on the bridge's own machine; another one has none, or its own tab ids. */
const onMachine = (answer: AgentdEvent, machine: string, hasChats: boolean): AgentdEvent =>
  answer.type === 'tabs'
    ? {
        ...answer,
        tabs: hasChats ? answer.tabs.map((tab) => ({ ...tab, tab: `${machine}-${tab.tab}` })) : []
      }
    : answer

export const test = base.extend<{
  machines: string[]
  machinesWithChats: string[]
  fakeBridge: FakeBridge
}>({
  /** The bridge's other machines; all answer like its own but without a chat, `OFFLINE_MACHINE` is off */
  machines: [[], { option: true }],
  /** Those of them with a running chat of their own */
  machinesWithChats: [[], { option: true }],
  fakeBridge: [
    async ({ page, machines, machinesWithChats }, use) => {
      const now = Date.now()
      let current: WebSocketRoute | null = null
      let connection = 0
      const bridge: FakeBridge = {
        isUp: true,
        drop: async () => current?.close({ code: 1011, reason: 'gone' })
      }
      await page.addInitScript((key) => localStorage.setItem(key, 'e2e'), TOKEN_KEY)
      await page.routeWebSocket(`**${SOCKET_PATH}`, (socket) => {
        if (!bridge.isUp) return void socket.close({ code: 1011, reason: 'down' })
        current = socket
        // The app ignores a connection it knows as ended, so every socket needs its own.
        const mine = ++connection
        const send = (message: BridgeMessage) => socket.send(JSON.stringify(message))
        socket.onMessage((raw) => {
          const message = JSON.parse(String(raw)) as ClientMessage
          if (message.type === 'auth')
            return send({ type: 'ready', host: 'e2e', machines, pushKey: null })
          if (message.type !== 'request') return
          if (message.machine === OFFLINE_MACHINE) {
            send({ type: 'sent', seq: message.seq, connection: OFFLINE_CONNECTION })
            return send({
              type: 'disconnected',
              machine: OFFLINE_MACHINE,
              connection: OFFLINE_CONNECTION
            })
          }
          send({ type: 'sent', seq: message.seq, connection: mine })
          const request = JSON.parse(message.line)
          const answer = answerOf(request, request.id ?? null, now)
          if (!answer) return
          const { machine } = message
          const sent = machine
            ? onMachine(answer, machine, machinesWithChats.includes(machine))
            : answer
          send({ type: 'event', line: JSON.stringify(sent) })
        })
      })
      await use(bridge)
    },
    { auto: true }
  ]
})

export { expect } from '@playwright/test'
