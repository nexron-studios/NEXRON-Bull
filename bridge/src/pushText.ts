import type { NoticeReason } from './notice.ts'
import type { PushLanguage, PushPayload } from './protocol.ts'

/**
 * What a push says, in the language the device subscribed with. The app's own notification lines
 * (`notifications.reason` in its locales) read the same; the bridge has no vue-i18n.
 */
const REASON_TEXT: Record<PushLanguage, Record<NoticeReason, string>> = {
  de: {
    approval: 'Wartet auf deine Freigabe',
    question: 'Claude hat eine Frage',
    plan: 'Plan wartet auf dich',
    finished: 'Claude ist fertig',
    failed: 'Fehler oder unerwartet beendet',
    limit: 'Limit erreicht, der Chat wartet'
  },
  en: {
    approval: 'Waiting for your approval',
    question: 'Claude has a question',
    plan: 'Plan is waiting for you',
    finished: 'Claude is done',
    failed: 'Error or ended unexpectedly',
    limit: 'Limit reached, the chat is waiting'
  }
}

/** A chat agentd has no title for yet, as the app names it. */
const UNTITLED: Record<PushLanguage, string> = { de: 'Neuer Chat', en: 'New chat' }

/** A lock screen shows two or three lines; an error message can be pages long. */
const MAX_DETAIL_CHARS = 140

const shortened = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > MAX_DETAIL_CHARS ? `${line.slice(0, MAX_DETAIL_CHARS - 1)}…` : line
}

export interface PushText {
  tab: string
  reason: NoticeReason
  detail: string | null
  /** The chat's title, `null` while agentd knows none */
  title: string | null
}

export const payloadOf = (
  { tab, reason, detail, title }: PushText,
  language: PushLanguage
): PushPayload => ({
  tab,
  title: title ?? UNTITLED[language],
  body: detail ? shortened(detail) : REASON_TEXT[language][reason]
})
