import { readonly, ref } from 'vue'
import {
  CLOSE_CODE,
  SOCKET_PATH,
  type BridgeMessage,
  type ClientMessage,
  type NoticeReason,
  type PushLanguage,
  type PushSubscriptionJson
} from '@bridge/protocol'
import { AgentdDisconnectedError, type Machine } from '@/api/agentdErrors'
import type { AgentdTransport } from '@/api/agentdTransport'
import { clearLastKnown } from '@/lib/lastKnown'
import { parseBridgeMessage } from '@/utils/bridgeMessage'

/**
 * The browser's way to agentd: one WebSocket to the bridge (`bridge/`), which runs an
 * `agentd connect` per machine for this device. It stands in for Tauri's `agentd_request` and
 * `agentd` event, so the rest of the app sees the same lines and connection ids either way.
 */

export const bridgeStatusList = [
  'connecting',
  'needs_token',
  'rejected',
  'ready',
  'offline'
] as const
export type BridgeStatus = (typeof bridgeStatusList)[number]

const TOKEN_KEY = 'bull.bridge.token'
const HOST_KEY = 'bull.bridge.host'
const RETRY_FIRST_MS = 1000
const RETRY_MAX_MS = 30_000
// How long the app may wait for the bridge before it says so: a dropped socket on a woken phone is
// back well within it, a bridge that is down never is.
const UNREACHABLE_AFTER_MS = 5000
// A host that drops packets leaves the socket connecting until the browser gives up, often a minute.
const CONNECT_TIMEOUT_MS = 10_000

interface PendingSend {
  machine: Machine
  resolve: (connection: number) => void
  reject: (error: Error) => void
}

interface PendingPush {
  resolve: () => void
  reject: (error: Error) => void
}

const status = ref<BridgeStatus>('connecting')
const machines = ref<string[]>([])
/** The bridge's own machine by name, the one without `machine`; kept for a start without it */
const host = ref(localStorage.getItem(HOST_KEY) ?? '')
/** The bridge's VAPID key; `null` while unknown or when the bridge sends no push */
const pushKey = ref<string | null>(null)
/** The bridge let this device in with the stored token; a dropped socket does not change that. */
let isTokenAccepted = false
/** A token was just entered and the bridge has not said yet whether it knows it. */
const isSigningIn = ref(false)
/** A stored token has waited too long for the bridge: requests hang until it answers. */
const isUnreachable = ref(false)

let socket: WebSocket | null = null
let nextSeq = 1
const pendingSends = new Map<number, PendingSend>()
const pendingPushes = new Map<number, PendingPush>()
/** The open connections of this socket and their machine; all end with it. */
const connections = new Map<number, Machine>()
let readyWaiters: (() => void)[] = []
const lineListeners = new Set<(line: string) => void>()
const readyListeners = new Set<(machines: Machine[]) => void>()
let retryDelay = RETRY_FIRST_MS
let retryTimer: ReturnType<typeof setTimeout> | undefined
let unreachableTimer: ReturnType<typeof setTimeout> | undefined

const clearUnreachable = () => {
  clearTimeout(unreachableTimer)
  unreachableTimer = undefined
  isUnreachable.value = false
}

const socketUrl = () =>
  `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${SOCKET_PATH}`

const sendToBridge = (message: ClientMessage) => socket?.send(JSON.stringify(message))

const emitLine = (line: string) => lineListeners.forEach((listener) => listener(line))

const lost = (machine: Machine, connection: number) =>
  emitLine(JSON.stringify({ type: 'disconnected', machine, connection }))

const onMessage = (message: BridgeMessage) => {
  switch (message.type) {
    case 'ready':
      machines.value = message.machines
      host.value = message.host
      localStorage.setItem(HOST_KEY, message.host)
      pushKey.value = message.pushKey
      status.value = 'ready'
      isTokenAccepted = true
      isSigningIn.value = false
      retryDelay = RETRY_FIRST_MS
      clearUnreachable()
      readyWaiters.splice(0).forEach((wake) => wake())
      readyListeners.forEach((listener) => listener([null, ...message.machines]))
      return
    case 'sent': {
      const waiter = pendingSends.get(message.seq)
      if (!waiter) return
      pendingSends.delete(message.seq)
      connections.set(message.connection, waiter.machine)
      waiter.resolve(message.connection)
      return
    }
    case 'failed': {
      const error = new Error(message.message)
      pendingSends.get(message.seq)?.reject(error)
      pendingPushes.get(message.seq)?.reject(error)
      pendingSends.delete(message.seq)
      pendingPushes.delete(message.seq)
      return
    }
    case 'push_saved':
      pendingPushes.get(message.seq)?.resolve()
      pendingPushes.delete(message.seq)
      return
    case 'event':
      return emitLine(message.line)
    case 'disconnected':
      connections.delete(message.connection)
      return lost(message.machine, message.connection)
    default: {
      const unhandled: never = message
      throw new Error(`Unhandled bridge message: ${JSON.stringify(unhandled)}`)
    }
  }
}

// Every agentd connection of the socket ended with it: the app fails what went out on them and
// attaches again once the socket is back.
const onClose = (code: number) => {
  socket = null
  for (const waiter of pendingSends.values())
    waiter.reject(new AgentdDisconnectedError(waiter.machine))
  pendingSends.clear()
  for (const waiter of pendingPushes.values())
    waiter.reject(new Error('the bridge connection ended before the push setting was saved'))
  pendingPushes.clear()
  const ended = [...connections]
  connections.clear()
  ended.forEach(([connection, machine]) => lost(machine, connection))
  // Only this code means the token is wrong; the others (no token in time, the bridge cannot
  // read its token file) say nothing about it, so the app keeps it and tries again.
  if (code === CLOSE_CODE.unauthorized) {
    clearUnreachable()
    isSigningIn.value = false
    isTokenAccepted = false
    localStorage.removeItem(TOKEN_KEY)
    // Whoever was locked out must not go on reading the chats kept here.
    clearLastKnown()
    status.value = 'rejected'
    return
  }
  // A token just entered stays unconfirmed; the token screen says the bridge is out of reach.
  status.value = 'offline'
  clearTimeout(retryTimer)
  retryTimer = setTimeout(connect, retryDelay)
  retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS)
}

const connect = () => {
  clearTimeout(retryTimer)
  if (socket) return
  const token = localStorage.getItem(TOKEN_KEY)
  if (!token) {
    clearUnreachable()
    status.value = status.value === 'rejected' ? 'rejected' : 'needs_token'
    return
  }
  status.value = 'connecting'
  unreachableTimer ??= setTimeout(() => (isUnreachable.value = true), UNREACHABLE_AFTER_MS)
  const opened = new WebSocket(socketUrl())
  socket = opened
  // The token goes in the first message, never in the URL or a cookie another page could use.
  opened.onopen = () => sendToBridge({ type: 'auth', token })
  opened.onmessage = ({ data }) => {
    const message = parseBridgeMessage(String(data))
    if (message) onMessage(message)
  }
  opened.onclose = ({ code }) => onClose(code)
  // Closing fails the attempt like a refused one: onClose, then the backoff.
  setTimeout(() => {
    if (socket === opened && status.value === 'connecting') opened.close()
  }, CONNECT_TIMEOUT_MS)
}

const isReady = () => status.value === 'ready' && socket?.readyState === WebSocket.OPEN

const whenReady = (): Promise<void> =>
  isReady() ? Promise.resolve() : new Promise((resolve) => readyWaiters.push(resolve))

const retryNow = () => {
  if (status.value !== 'offline') return
  retryDelay = RETRY_FIRST_MS
  connect()
}

// A phone suspends the page; once it is back the socket should not wait out the backoff.
const reconnectNow = () => {
  if (document.visibilityState === 'visible') retryNow()
}

export const bridgeService = {
  state: readonly({ status, host, machines, isSigningIn, isUnreachable, pushKey }),

  /** Opens the socket with the stored token, or waits for one to be entered. */
  start: () => {
    document.addEventListener('visibilitychange', reconnectNow)
    window.addEventListener('online', reconnectNow)
    connect()
  },

  /** The bridge accepted the stored token in this run; one only entered so far proves nothing. */
  isSignedIn: () => isTokenAccepted,

  /** Stores the token this device was given and signs in with it. */
  signIn: (token: string) => {
    localStorage.setItem(TOKEN_KEY, token.trim())
    isTokenAccepted = false
    isSigningIn.value = true
    status.value = 'connecting'
    connect()
  },

  whenReady,

  /** Tries the bridge again at once instead of waiting out the backoff. */
  retry: retryNow,

  /** Sends one protocol line, once signed in, and resolves with the connection it went out on. */
  request: async (line: string, machine: Machine): Promise<number> => {
    await whenReady()
    const seq = nextSeq++
    const sent = new Promise<number>((resolve, reject) =>
      pendingSends.set(seq, { machine, resolve, reject })
    )
    sendToBridge({ type: 'request', seq, machine, line })
    return sent
  },

  /** Turns this device's pushes on (`language` is what they are written in) or off. */
  changePush: async (
    change:
      | { subscription: PushSubscriptionJson; language: PushLanguage; reasons: NoticeReason[] }
      | { endpoint: string }
  ): Promise<void> => {
    // A tap waits for nothing: offline, the switch has to say so instead of spinning.
    if (!isReady()) throw new Error('Bull is not connected to the bridge')
    const seq = nextSeq++
    const saved = new Promise<void>((resolve, reject) =>
      pendingPushes.set(seq, { resolve, reject })
    )
    sendToBridge(
      'endpoint' in change
        ? { type: 'push_unsubscribe', seq, endpoint: change.endpoint }
        : { type: 'push_subscribe', seq, ...change }
    )
    return saved
  },

  onLine: async (listener: (line: string) => void): Promise<() => void> => {
    lineListeners.add(listener)
    return () => lineListeners.delete(listener)
  },

  /** Each time the socket is (again) signed in, and at once when it is now; see the transport. */
  onReady: (listener: (machines: Machine[]) => void): (() => void) => {
    readyListeners.add(listener)
    if (isReady()) queueMicrotask(() => listener([null, ...machines.value]))
    return () => readyListeners.delete(listener)
  }
} satisfies AgentdTransport & Record<string, unknown>
