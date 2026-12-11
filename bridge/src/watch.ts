import { createInterface } from 'node:readline'
import { eventOf, noticeOf, titlesOfTabs, titleUpdateOf, type Notice } from './notice.ts'
import type { AgentdProcess, Machine } from './relay.ts'

/**
 * The bridge's own connection to agentd on one machine, open for as long as the bridge runs: it
 * sees every tab's events there (agentd sends events to every app) and hands on what is worth a
 * push. While it is connected, `agentd serve` there does not end for being idle.
 */

export interface TabNotice extends Notice {
  machine: Machine
  /** The chat's title as agentd last named it; `null` while it has none */
  title: string | null
}

export interface WatchOptions {
  machine: Machine
  /** Starts `agentd connect` for the machine, as for a device */
  spawnAgentd: (machine: Machine) => AgentdProcess
  onNotice: (notice: TabNotice) => void
  retryFirstMs?: number
  retryMaxMs?: number
  now?: () => number
}

/** The titles of the tabs already running when the watch (re)connects. */
const TABS_REQUEST = JSON.stringify({ op: 'tabs', id: 1 })
/** A burst of events within this window gives one push per tab and reason (as in the app). */
export const NOTICE_REPEAT_MS = 5_000
/** Keys of asks and limit cards already told; the oldest go first past this many. */
const MAX_KEYS = 2_000
/**
 * Long enough for "Install agentd again", which stops agentd and replaces its file: a watch back
 * sooner would start the old one again. Nothing runs there meanwhile anyway, agentd only stops
 * while idle.
 */
const RETRY_FIRST_MS = 30_000
const RETRY_MAX_MS = 5 * 60_000

/**
 * Whether a notice is news. Kept across reconnects: agentd sends the open asks and limit cards
 * again whenever an app attaches, and the watch's own reconnect must not tell them twice.
 */
export const noticeFilter = (now: () => number) => {
  const toldKeys = new Set<string>()
  const lastAt = new Map<string, number>()

  const isRepeatKey = (key: string): boolean => {
    if (toldKeys.has(key)) return true
    toldKeys.add(key)
    const [oldest] = toldKeys
    if (toldKeys.size > MAX_KEYS) toldKeys.delete(oldest)
    return false
  }

  const isBurst = ({ tab, reason }: Notice, at: number): boolean => {
    const id = `${tab}:${reason}`
    const last = lastAt.get(id)
    lastAt.set(id, at)
    if (lastAt.size > MAX_KEYS)
      for (const [old, time] of lastAt) if (at - time >= NOTICE_REPEAT_MS) lastAt.delete(old)
    return last !== undefined && at - last < NOTICE_REPEAT_MS
  }

  // A keyed notice is one thing by its key; two different asks in a row are both news.
  return (notice: Notice): boolean =>
    notice.key === null ? !isBurst(notice, now()) : !isRepeatKey(notice.key)
}

const nameOf = (machine: Machine) => machine ?? 'this machine'

/** Watches the machine until the returned function is called; reconnects with a growing pause. */
export const watchMachine = ({
  machine,
  spawnAgentd,
  onNotice,
  retryFirstMs = RETRY_FIRST_MS,
  retryMaxMs = RETRY_MAX_MS,
  now = Date.now
}: WatchOptions): (() => void) => {
  const isNews = noticeFilter(now)
  const titles = new Map<string, string>()
  let child: AgentdProcess | null = null
  let delay = retryFirstMs
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let isStopped = false
  // Said once when the machine goes and once when it is back, not at every try in between.
  let isDown = false

  const onLine = (line: string) => {
    const event = eventOf(line)
    if (!event) return
    for (const { tab, title } of titlesOfTabs(event) ?? []) titles.set(tab, title)
    const update = titleUpdateOf(event)
    if (update) titles.set(update.tab, update.title)
    const notice = noticeOf(event)
    if (notice && isNews(notice))
      onNotice({ ...notice, machine, title: titles.get(notice.tab) ?? null })
  }

  const retryLater = (reason: string) => {
    if (isStopped) return
    if (!isDown) console.warn(`bull-bridge: no push from ${nameOf(machine)} (${reason}); retrying`)
    isDown = true
    retryTimer = setTimeout(connect, delay)
    delay = Math.min(delay * 2, retryMaxMs)
  }

  const onAnswer = () => {
    delay = retryFirstMs
    if (isDown) console.log(`bull-bridge: push from ${nameOf(machine)} again`)
    isDown = false
  }

  const connect = () => {
    let own: AgentdProcess
    try {
      own = spawnAgentd(machine)
    } catch (error) {
      return retryLater(error instanceof Error ? error.message : String(error))
    }
    child = own
    let hasAnswered = false
    createInterface({ input: own.stdout }).on('line', (line) => {
      if (!hasAnswered) onAnswer()
      hasAnswered = true
      onLine(line)
    })
    // A dead child reports itself through `close`, as in the relay.
    own.stdin.on('error', () => own.kill())
    own.on('error', () => own.kill())
    own.on('close', (code) => {
      if (child === own) child = null
      retryLater(hasAnswered ? 'connection ended' : `exit ${code}`)
    })
    own.stdin.write(`${TABS_REQUEST}\n`)
  }

  connect()
  return () => {
    isStopped = true
    clearTimeout(retryTimer)
    child?.kill()
  }
}
