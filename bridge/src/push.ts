import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import webpush from 'web-push'
import {
  noticeReasonList,
  pushLanguageList,
  type NoticeReason,
  type PushLanguage,
  type PushPayload,
  type PushSubscriptionJson
} from './protocol.ts'

/**
 * Web Push for the devices that asked for it: the bridge's VAPID keys, the subscriptions, and
 * sending to them. Both files sit next to the token file and never in the repo; only the bridge
 * user can read them.
 */

export interface VapidKeys {
  publicKey: string
  privateKey: string
}

/** A subscription and whose it is: the hash of the device token it was made with. */
export interface StoredSubscription extends PushSubscriptionJson {
  language: PushLanguage
  reasons: NoticeReason[]
  tokenHash: string
}

/** Sends one push; a refusal throws with the push service's `statusCode`. */
export type SendPush = (subscription: PushSubscriptionJson, payload: string) => Promise<void>

export interface PushStore {
  /** Adds or replaces the subscription (one per endpoint, so one per browser). */
  subscribe: (
    tokenHash: string,
    subscription: PushSubscriptionJson,
    language: PushLanguage,
    reasons: NoticeReason[]
  ) => Promise<void>
  /** Removes it, only when it is the asking device's own. */
  unsubscribe: (tokenHash: string, endpoint: string) => Promise<void>
  /**
   * Sends to every subscription that wants `reason`, of a device whose token is still in
   * `knownHashes`; the others, and those the push service no longer knows, are dropped.
   */
  send: (
    reason: NoticeReason,
    payloadOf: (language: PushLanguage) => PushPayload,
    knownHashes: ReadonlySet<string>
  ) => Promise<void>
}

/** A phone that lies in a drawer for longer gets nothing older than this when it wakes. */
const PUSH_TTL_SECONDS = 60 * 60
/** Every push is something the user waits for; a phone saving power holds back the others. */
const PUSH_URGENCY = 'high'
/** The push service has forgotten the subscription: the browser dropped it or it expired. */
const GONE_STATUSES = new Set([404, 410])
/** Old subscriptions of a device (a reinstalled PWA, a new browser) go once it has this many. */
const MAX_PER_DEVICE = 10
const FILE_MODE = 0o600

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const isLanguage = (value: unknown): value is PushLanguage =>
  pushLanguageList.some((language) => language === value)

const isStoredSubscription = (value: unknown): value is StoredSubscription =>
  isRecord(value) &&
  typeof value.endpoint === 'string' &&
  typeof value.tokenHash === 'string' &&
  isLanguage(value.language) &&
  Array.isArray(value.reasons) &&
  value.reasons.every((reason) => noticeReasonList.some((known) => known === reason)) &&
  isRecord(value.keys) &&
  typeof value.keys.p256dh === 'string' &&
  typeof value.keys.auth === 'string'

const isMissingFile = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT'

const statusOf = (error: unknown): number | null =>
  isRecord(error) && typeof error.statusCode === 'number' ? error.statusCode : null

/** Written beside and renamed over, so a crash mid-write never leaves half a file. */
const writeJson = async (file: string, value: unknown) => {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: FILE_MODE })
  await rename(temporary, file)
}

/** The bridge's keys; made once on the first start. New keys would end every subscription. */
export const loadVapidKeys = async (file: string): Promise<VapidKeys> => {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (!isMissingFile(error)) throw error
    const keys = webpush.generateVAPIDKeys()
    await writeJson(file, keys)
    return keys
  }
  const keys: unknown = JSON.parse(text)
  if (!isRecord(keys) || typeof keys.publicKey !== 'string' || typeof keys.privateKey !== 'string')
    throw new Error(`${file}: expected {"publicKey", "privateKey"}`)
  return { publicKey: keys.publicKey, privateKey: keys.privateKey }
}

/** `subject` is a `mailto:` or `https:` contact the push services may use. */
export const webPushSender =
  (keys: VapidKeys, subject: string): SendPush =>
  async (subscription, payload) => {
    await webpush.sendNotification(subscription, payload, {
      vapidDetails: { subject, ...keys },
      TTL: PUSH_TTL_SECONDS,
      urgency: PUSH_URGENCY
    })
  }

/** A file that is not ours fails the start, like the token file, instead of being overwritten. */
const loadSubscriptions = async (file: string): Promise<StoredSubscription[]> => {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (isMissingFile(error)) return []
    throw error
  }
  const entries: unknown = JSON.parse(text)
  if (!Array.isArray(entries) || !entries.every(isStoredSubscription))
    throw new Error(`${file}: expected a list of push subscriptions`)
  return entries
}

export const openPushStore = async (file: string, sendPush: SendPush): Promise<PushStore> => {
  let subscriptions = await loadSubscriptions(file)
  // One write after the other, each with the list as it is by then; a failed one stops none after it.
  let saving = Promise.resolve()
  const save = () => {
    const written = saving.then(() => writeJson(file, subscriptions))
    saving = written.catch(() => undefined)
    return written
  }

  const drop = (isGone: (subscription: StoredSubscription) => boolean) => {
    const kept = subscriptions.filter((subscription) => !isGone(subscription))
    if (kept.length === subscriptions.length) return Promise.resolve()
    subscriptions = kept
    return save()
  }

  const subscribe: PushStore['subscribe'] = (tokenHash, { endpoint, keys }, language, reasons) => {
    const others = subscriptions.filter((subscription) => subscription.endpoint !== endpoint)
    const own = others.filter((subscription) => subscription.tokenHash === tokenHash)
    const surplus = new Set(own.slice(0, Math.max(0, own.length - MAX_PER_DEVICE + 1)))
    subscriptions = [
      ...others.filter((subscription) => !surplus.has(subscription)),
      { endpoint, keys, language, reasons, tokenHash }
    ]
    return save()
  }

  const unsubscribe: PushStore['unsubscribe'] = (tokenHash, endpoint) =>
    drop(
      (subscription) => subscription.endpoint === endpoint && subscription.tokenHash === tokenHash
    )

  /** False when the push service no longer knows the subscription. */
  const sendOne = async (subscription: StoredSubscription, payload: PushPayload) => {
    try {
      await sendPush(subscription, JSON.stringify(payload))
      return true
    } catch (error) {
      const status = statusOf(error)
      if (status !== null && GONE_STATUSES.has(status)) return false
      // The host only: the rest of the endpoint is the device's address at the push service.
      const host = URL.parse(subscription.endpoint)?.host ?? 'unknown host'
      console.warn(`bull-bridge: push to ${host} failed:`, status ?? error)
      return true
    }
  }

  const send: PushStore['send'] = async (reason, payloadOf, knownHashes) => {
    await drop((subscription) => !knownHashes.has(subscription.tokenHash))
    const targets = subscriptions.filter((subscription) => subscription.reasons.includes(reason))
    const results = await Promise.all(
      targets.map((subscription) => sendOne(subscription, payloadOf(subscription.language)))
    )
    const gone = new Set(targets.filter((_subscription, index) => !results[index]))
    await drop((subscription) => gone.has(subscription))
  }

  return { subscribe, unsubscribe, send }
}
