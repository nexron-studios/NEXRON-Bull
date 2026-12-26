import { AgentdDisconnectedError, AgentdTimeoutError, type Machine } from '@/api/agentdErrors'
import type { AgentdTransport } from '@/api/agentdTransport'
import { bridgeService } from '@/api/services/bridge.service'
import { tauriTransport } from '@/api/services/tauriTransport'
import { isDesktopApp } from '@/lib/platform'
import type { AgentdEvent, AgentdRequest } from '@/types/agentd.type'

export { AgentdDisconnectedError, AgentdTimeoutError, type Machine }

/** An agentd from before `hello` carried its request id never answers it; give up early. */
export const HELLO_TIMEOUT_MS = 15 * 1000

/**
 * Requests that change files or run a command: agentd ending halfway would leave them half done.
 * `control` carries a rewind, `clear` moves the chat to a new session.
 */
const CHANGING_OPS: ReadonlySet<AgentdRequest['op']> = new Set([
  'run_shell',
  'control',
  'clear',
  'configure',
  'move_session',
  'delete_session',
  'create_profile',
  'merge_into_preview',
  'remove_worktree',
  'tidy_worktree'
])

type Listener = (event: AgentdEvent) => void

/** Chosen once: a page never moves between the app window and a browser. */
const transport: AgentdTransport = isDesktopApp() ? tauriTransport : bridgeService

const listeners = new Set<Listener>()
interface Waiter {
  op: AgentdRequest['op']
  machine: Machine
  /** The connection the request went out on, once `agentd_request` said which */
  connection?: number
  resolve: (event: AgentdEvent) => void
  reject: (error: Error) => void
  /** Rejects the request when no answer comes in time; cleared once one does */
  timer?: ReturnType<typeof setTimeout>
}

const pending = new Map<number, Waiter>()
// A request can learn its connection only after that connection's `disconnected` arrived. One id
// per lost connection, so this stays small.
const endedConnections = new Set<number>()
let nextId = 1
/** Set while this computer's server is swapped; changes wait for it. */
let localSwap: Promise<void> | null = null
let unlisten: Promise<() => void> | null = null

const fail = (id: number, error: Error) => {
  const waiter = pending.get(id)
  if (!waiter) return
  pending.delete(id)
  clearTimeout(waiter.timer)
  waiter.reject(error)
}

// Its agentd will never answer what it was asked there. Matched by connection, not by machine:
// a request sent meanwhile may already be on the machine's next connection.
const failRequestsOn = (connection: number, machine: Machine) => {
  endedConnections.add(connection)
  for (const [id, waiter] of pending)
    if (waiter.connection === connection) fail(id, new AgentdDisconnectedError(machine))
}

const markSentOn = (id: number, connection: number) => {
  const waiter = pending.get(id)
  if (!waiter) return
  if (endedConnections.has(connection)) fail(id, new AgentdDisconnectedError(waiter.machine))
  else waiter.connection = connection
}

const dispatch = (event: AgentdEvent) => {
  if (event.type === 'disconnected') failRequestsOn(event.connection, event.machine)
  const id = 'id' in event ? event.id : null
  const waiter = id === null ? undefined : pending.get(id)
  if (waiter) {
    pending.delete(id as number)
    clearTimeout(waiter.timer)
    if (event.type === 'error') waiter.reject(new Error(event.message))
    else waiter.resolve(event)
  }
  listeners.forEach((listener) => listener(event))
}

const dispatchLine = (line: string) => dispatch(JSON.parse(line))

// One listener for the whole app; components subscribe through `onEvent`. Local and remote
// agentd share it: tab and request ids are unique app-wide.
const ensureListening = () => (unlisten ??= transport.onLine(dispatchLine))

/** Resolves with the id of the connection the line went out on. */
const request = (line: string, machine: Machine): Promise<number> =>
  transport.request(line, machine)

export const agentdService = {
  send: async (message: AgentdRequest, machine: Machine = null): Promise<void> => {
    await ensureListening()
    await request(JSON.stringify(message), machine)
  },

  /**
   * Sends a request with an id and resolves with the event that answers it. It rejects when the
   * machine's connection ends first (an unreachable host), and with `timeoutMs` also when an
   * open connection gives no answer in time (an agentd that does not know the op).
   */
  ask: async <T extends AgentdEvent['type']>(
    message: AgentdRequest,
    machine: Machine = null,
    timeoutMs?: number
  ): Promise<Extract<AgentdEvent, { type: T }>> => {
    await ensureListening()
    if (machine === null && localSwap && CHANGING_OPS.has(message.op)) await localSwap
    const id = nextId++
    const answer = new Promise<AgentdEvent>((resolve, reject) => {
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => fail(id, new AgentdTimeoutError(machine)), timeoutMs)
      pending.set(id, { op: message.op, machine, resolve, reject, timer })
    })
    const sent = request(JSON.stringify({ ...message, id }), machine).then(
      (connection) => markSentOn(id, connection),
      (error: unknown) => {
        // No reply will come for a request that never left.
        clearTimeout(pending.get(id)?.timer)
        pending.delete(id)
        throw error
      }
    )
    // Awaited together, so an answer that fails while the request is still on its way (an error
    // event, a timeout) is never an unhandled rejection.
    const [event] = await Promise.all([answer, sent])
    return event as Extract<AgentdEvent, { type: T }>
  },

  /** Resolves with the next event that matches; for replies that carry no request id. */
  waitFor: (match: (event: AgentdEvent) => boolean): Promise<AgentdEvent> =>
    new Promise((resolve) => {
      const unsubscribe = agentdService.onEvent((event) => {
        if (!match(event)) return
        unsubscribe()
        resolve(event)
      })
    }),

  /**
   * Holds back this window's changes on this computer until the returned function is called;
   * `null` while one still runs there.
   */
  holdLocalChanges: (): (() => void) | null => {
    if ([...pending.values()].some((w) => w.machine === null && CHANGING_OPS.has(w.op))) return null
    let release = () => {}
    localSwap = new Promise((resolve) => {
      release = () => {
        localSwap = null
        resolve()
      }
    })
    return release
  },

  onEvent: (listener: Listener): (() => void) => {
    void ensureListening()
    listeners.add(listener)
    return () => listeners.delete(listener)
  },

  /** When the app may attach to its tabs, with the other machines it reaches; see the transport. */
  onReady: (listener: (machines: Machine[]) => void): (() => void) => transport.onReady(listener)
}
