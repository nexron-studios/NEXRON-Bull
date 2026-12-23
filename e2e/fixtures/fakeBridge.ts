import { test as base } from '@playwright/test'
import { SOCKET_PATH, type BridgeMessage, type ClientMessage } from '../../bridge/src/protocol'
import { answerOf } from './agentdAnswers'

/**
 * A browser tab reaches agentd only through the bridge; without one Bull shows nothing but the
 * token screen. This stands in for it on the page's WebSocket: it signs in any token and answers
 * agentd requests from `agentdAnswers.ts`, so every screen renders with data.
 */

// The key `bridge.service.ts` keeps the device token under.
const TOKEN_KEY = 'bull.bridge.token'
const CONNECTION = 1
const OFFLINE_CONNECTION = 2
export const OFFLINE_MACHINE = 'laptop'

export const test = base.extend<{ machines: string[]; fakeBridge: void }>({
  /** The bridge's other machines; all answer like its own, `OFFLINE_MACHINE` is off */
  machines: [[], { option: true }],
  fakeBridge: [
    async ({ page, machines }, use) => {
      const now = Date.now()
      await page.addInitScript((key) => localStorage.setItem(key, 'e2e'), TOKEN_KEY)
      await page.routeWebSocket(`**${SOCKET_PATH}`, (socket) => {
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
          send({ type: 'sent', seq: message.seq, connection: CONNECTION })
          const request = JSON.parse(message.line)
          const answer = answerOf(request, request.id ?? null, now)
          if (answer) send({ type: 'event', line: JSON.stringify(answer) })
        })
      })
      await use()
    },
    { auto: true }
  ]
})

export { expect } from '@playwright/test'
