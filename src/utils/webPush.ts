import type { NoticeReason, PushLanguage, PushSubscriptionJson } from '@bridge/protocol'
import type { NotificationSettings } from '@/utils/notifications'

/**
 * Whether this browser can get pushes. An iPhone gets them only in the app installed on its home
 * screen (iOS 16.4+): Safari itself has no `PushManager`.
 */
export const pushSupportList = ['supported', 'needs_install', 'unavailable'] as const
export type PushSupport = (typeof pushSupportList)[number]

export interface PushEnvironment {
  hasPushApi: boolean
  isIos: boolean
  isStandalone: boolean
}

export const pushSupportOf = ({
  hasPushApi,
  isIos,
  isStandalone
}: PushEnvironment): PushSupport => {
  if (hasPushApi) return 'supported'
  return isIos && !isStandalone ? 'needs_install' : 'unavailable'
}

/** The VAPID key as `pushManager.subscribe` wants it: the bytes behind its base64url text. */
export const applicationServerKeyOf = (base64url: string): Uint8Array<ArrayBuffer> => {
  const base64 = base64url.replaceAll('-', '+').replaceAll('_', '/')
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0))
}

/** Whether a subscription was made with this key; one made for older keys gets no pushes. */
export const isSameKey = (key: ArrayBuffer | null, base64url: string): boolean => {
  if (!key) return false
  const expected = applicationServerKeyOf(base64url)
  const actual = new Uint8Array(key)
  return (
    actual.length === expected.length && actual.every((byte, index) => byte === expected[index])
  )
}

/** What `PushSubscription.toJSON()` gives, as the bridge takes it; `null` without its keys. */
export const subscriptionJsonOf = (json: PushSubscriptionJSON): PushSubscriptionJson | null => {
  const { endpoint, keys } = json
  if (!endpoint || !keys?.p256dh || !keys.auth) return null
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }
}

/** The bridge writes German or English; every other locale gets English. */
export const pushLanguageOf = (locale: string): PushLanguage =>
  locale.startsWith('de') ? 'de' : 'en'

/**
 * The bridge's push reasons this device's notification settings ask for: none while "all
 * notifications" is off. The app's "fails" covers an empty quota too, so it also brings the
 * bridge's `limit`; `quota_low` has no push.
 */
export const pushReasonsOf = ({ isOn, events }: NotificationSettings): NoticeReason[] => {
  if (!isOn) return []
  const { approval, question, plan, finished, failed } = events
  const wanted: [NoticeReason, boolean][] = [
    ['approval', approval],
    ['question', question],
    ['plan', plan],
    ['finished', finished],
    ['failed', failed],
    ['limit', failed]
  ]
  return wanted.filter(([, isWanted]) => isWanted).map(([reason]) => reason)
}
