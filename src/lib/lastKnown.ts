import type { Block, ChatMessage } from '@/types/agentd.type'
import type { SavedTab } from '@/utils/chatTab'

/**
 * What a phone shows while it cannot reach the bridge: the chats as they were when the app was last
 * put away, the most recent ones with their last messages. In localStorage, because the store needs
 * it before the first paint. Tool output is cut and images are left out to keep it small; the
 * transcript replaces it all once a machine answers.
 */
export interface LastKnownChat {
  tab: SavedTab
  messages: ChatMessage[]
}

const STORAGE_KEY = 'bull.bridge.lastKnown'
const MAX_MESSAGES = 40
const MAX_TEXT_CHARS = 4_000
/** iOS gives a page about 5 MB of localStorage, two bytes per character. */
const MAX_TOTAL_CHARS = 1_000_000

const cutText = (_key: string, value: unknown) =>
  typeof value === 'string' && value.length > MAX_TEXT_CHARS
    ? `${value.slice(0, MAX_TEXT_CHARS)} …`
    : value

const isImage = (block: Block | { type: string }) => block.type === 'image'

const slimOf = (message: ChatMessage): ChatMessage => ({
  ...message,
  blocks: message.blocks
    .filter((block) => !isImage(block))
    .map((block) =>
      block.type === 'tool_result'
        ? { ...block, content: block.content.filter((part) => !isImage(part)) }
        : block
    )
})

/** The newest message decides which chats keep theirs once the space runs out. */
const newestAt = ({ messages }: LastKnownChat) => messages.at(-1)?.at ?? ''

/** The chats as they are stored: every tab, and as many of its last messages as still fit. */
export const lastKnownOf = (chats: LastKnownChat[]): LastKnownChat[] => {
  let room = MAX_TOTAL_CHARS
  const kept = new Map<string, ChatMessage[]>()
  for (const { tab, messages } of [...chats].sort((a, b) =>
    newestAt(b).localeCompare(newestAt(a))
  )) {
    let last = messages.slice(-MAX_MESSAGES).map(slimOf)
    let json = JSON.stringify(last, cutText)
    while (json.length > room && last.length) {
      last = last.slice(Math.ceil(last.length / 2))
      json = JSON.stringify(last, cutText)
    }
    room -= json.length
    kept.set(tab.id, JSON.parse(json))
  }
  return chats.map(({ tab }) => ({ tab, messages: kept.get(tab.id) ?? [] }))
}

export const saveLastKnown = (chats: LastKnownChat[]) => {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ version: __APP_VERSION__, chats: lastKnownOf(chats) })
    )
  } catch (error) {
    // Storage full or blocked: without a copy the app only has nothing to show offline.
    console.warn('last_known.save_failed', { message: String(error) })
    clearLastKnown()
  }
}

/** Written by another version it may have another shape, so it counts as none. */
export const readLastKnown = (): LastKnownChat[] => {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')
    return saved?.version === __APP_VERSION__ ? saved.chats : []
  } catch {
    // Not readable, so there is no last known state; the next save replaces it.
    return []
  }
}

export const clearLastKnown = () => localStorage.removeItem(STORAGE_KEY)
