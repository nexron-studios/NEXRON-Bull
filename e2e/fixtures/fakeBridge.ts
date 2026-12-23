import { test as base, type WebSocketRoute } from '@playwright/test'
import { SOCKET_PATH, type BridgeMessage, type ClientMessage } from '../../bridge/src/protocol'
import { answerOf } from './agentdAnswers'

/**
 * A browser tab reaches agentd only through the bridge; without one Bull shows nothing but the
 * token screen. This stands in for it on the page's WebSocket: it signs in any token and answers
 * agentd requests from `agentdAnswers.ts`, so every screen renders with data.
 */

// The key `bridge.service.ts` keeps the device token under.
const TOKEN_KEY = 'bull.bridge.token'

interface FakeBridge {
  /** Ends the socket like a bridge that went away; the app opens the next one by itself. */
  drop: () => Promise<void>
  /** `false` refuses every new socket. */
  isUp: boolean
}

export const test = base.extend<{ fakeBridge: FakeBridge }>({
  fakeBridge: [
    async ({ page }, use) => {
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
            return send({ type: 'ready', host: 'e2e', machines: [], pushKey: null })
          if (message.type !== 'request') return
          send({ type: 'sent', seq: message.seq, connection: mine })
          const request = JSON.parse(message.line)
          const answer = answerOf(request, request.id ?? null, now)
          if (answer) send({ type: 'event', line: JSON.stringify(answer) })
        })
      })
      await use(bridge)
    },
    { auto: true }
  ]
})

export { expect } from '@playwright/test'
