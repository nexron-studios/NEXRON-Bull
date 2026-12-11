/**
 * What the bridge and the web app say over the socket. Shared by both sides, so it imports
 * nothing from Node.
 */

/** A machine from the bridge's list; `null` is the one the bridge runs on. */
export type Machine = string | null

export const SOCKET_PATH = '/ws'

export const closeReasonList = [
  'unauthorized',
  'bad_message',
  'auth_timeout',
  'auth_unavailable'
] as const
export type CloseReason = (typeof closeReasonList)[number]
/**
 * 4000-4999 is free for applications; the browser hands the code to the app. Only `unauthorized`
 * means the token is wrong: the app forgets it then, and tries again after the others.
 */
export const CLOSE_CODE: Record<CloseReason, number> = {
  unauthorized: 4401,
  bad_message: 4400,
  auth_timeout: 4408,
  auth_unavailable: 4503
}

/** Claude needs the user (the first three), a turn ended, or it went wrong. */
export const noticeReasonList = [
  'approval',
  'question',
  'plan',
  'finished',
  'failed',
  'limit'
] as const
export type NoticeReason = (typeof noticeReasonList)[number]

/** The languages a push can come in; the device picks one when it subscribes. */
export const pushLanguageList = ['de', 'en'] as const
export type PushLanguage = (typeof pushLanguageList)[number]

/** A browser's push subscription, as `PushSubscription.toJSON()` gives it. */
export interface PushSubscriptionJson {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

/** What a push carries to the service worker; it shows exactly this. */
export interface PushPayload {
  /** The chat the notification is about; a tap opens it */
  tab: string
  title: string
  body: string
}

/**
 * From the device: its token first, then protocol lines for agentd on a machine, and whether it
 * wants pushes. The bridge answers a push message with `push_saved` or `failed` under its `seq`.
 */
export type ClientMessage =
  | { type: 'auth'; token: string }
  | { type: 'request'; seq: number; machine: Machine; line: string }
  | {
      type: 'push_subscribe'
      seq: number
      subscription: PushSubscriptionJson
      language: PushLanguage
      /** What this device wants a push for; the others it does not get */
      reasons: NoticeReason[]
    }
  | { type: 'push_unsubscribe'; seq: number; endpoint: string }

/**
 * From the bridge. Connection ids stay unique across bridge restarts, so the app may remember an
 * ended one by its id.
 */
export type BridgeMessage =
  /**
   * `host`: the name of the bridge's own machine, the one a request without `machine` reaches.
   * `pushKey`: the bridge's public VAPID key a push subscription needs; `null` without push.
   */
  | { type: 'ready'; host: string; machines: string[]; pushKey: string | null }
  | { type: 'push_saved'; seq: number }
  | { type: 'sent'; seq: number; connection: number }
  | { type: 'failed'; seq: number; message: string }
  | { type: 'event'; line: string }
  | { type: 'disconnected'; machine: Machine; connection: number }
