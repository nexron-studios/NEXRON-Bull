import type { PushSubscriptionJson } from '@bridge/protocol'
import {
  applicationServerKeyOf,
  isSameKey,
  pushSupportOf,
  subscriptionJsonOf,
  type PushSupport
} from '@/utils/webPush'

/**
 * The browser's side of Web Push: the notification permission and this device's subscription at
 * its push service (Apple, Google, Mozilla). The bridge sends to it; `public/sw.js` shows it.
 */

const IOS_MARKS = ['iPhone', 'iPad', 'iPod']

const isIos = (): boolean => IOS_MARKS.some((mark) => navigator.userAgent.includes(mark))

const isStandalone = (): boolean => window.matchMedia('(display-mode: standalone)').matches

export const readPushSupport = (): PushSupport =>
  pushSupportOf({
    hasPushApi: 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window,
    isIos: isIos(),
    isStandalone: isStandalone()
  })

/** `default` until the user answered; only a tap may ask (iOS refuses anything else). */
export const readPushPermission = (): NotificationPermission =>
  'Notification' in window ? Notification.permission : 'denied'

export const requestPushPermission = (): Promise<NotificationPermission> =>
  Notification.requestPermission()

/** `getRegistration`, not `ready`: that one never settles when the worker failed to register. */
const pushManager = async (): Promise<PushManager> => {
  const registration = await navigator.serviceWorker.getRegistration()
  if (!registration) throw new Error('Bull has no service worker on this device')
  return registration.pushManager
}

/**
 * This device's subscription for the bridge's key: the one it has, or a new one. A subscription
 * made for other keys (the bridge made new ones) is replaced, since pushes to it fail.
 */
export const subscribePush = async (key: string): Promise<PushSubscriptionJson> => {
  const manager = await pushManager()
  const current = await manager.getSubscription()
  const isReusable = current && isSameKey(current.options.applicationServerKey, key)
  if (current && !isReusable) await current.unsubscribe()
  const subscription = isReusable
    ? current
    : await manager.subscribe({
        // Every push shows a notification: iOS withdraws the permission after silent ones.
        userVisibleOnly: true,
        applicationServerKey: applicationServerKeyOf(key)
      })
  const json = subscriptionJsonOf(subscription.toJSON())
  if (!json) throw new Error('the push subscription has no keys')
  return json
}

/** Ends this device's subscription; resolves to its endpoint, `null` when there was none. */
export const unsubscribePush = async (): Promise<string | null> => {
  const subscription = await (await pushManager()).getSubscription()
  if (!subscription) return null
  await subscription.unsubscribe()
  return subscription.endpoint
}
