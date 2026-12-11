import { computed, ref, watch } from 'vue'
import { createGlobalState, useStorage } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import { bridgeService } from '@/api/services/bridge.service'
import { useNotificationSetting } from '@/composables/useNotificationSetting'
import { handleError } from '@/lib/error'
import { toast } from '@/lib/toast'
import {
  readPushPermission,
  readPushSupport,
  requestPushPermission,
  subscribePush,
  unsubscribePush
} from '@/lib/webPush'
import { pushLanguageOf, pushReasonsOf } from '@/utils/webPush'

/** Whether this device asked for pushes; the subscription itself lives in the browser. */
const WANTED_KEY = 'bull.push.wanted'

/** What the push switch can say about this device. */
export const pushStateList = [
  'on',
  'off',
  'blocked',
  'needs_install',
  'unavailable',
  'no_bridge_push'
] as const
export type PushState = (typeof pushStateList)[number]

const usePushState = createGlobalState(() => {
  const { locale } = useI18n()
  const { settings, update } = useNotificationSetting()
  const isWanted = useStorage(WANTED_KEY, false)
  const permission = ref(readPushPermission())
  const support = readPushSupport()
  const isBusy = ref(false)
  // Switch taps and syncs run one after the other, so a sync never resubscribes a device the user
  // just turned off.
  let queue = Promise.resolve()
  const enqueue = (task: () => Promise<void>): Promise<void> => {
    const run = queue.then(task)
    queue = run.catch(() => undefined)
    return run
  }

  const state = computed<PushState>(() => {
    if (support !== 'supported') return support
    if (!bridgeService.state.pushKey) return 'no_bridge_push'
    if (permission.value === 'denied') return 'blocked'
    return isWanted.value ? 'on' : 'off'
  })

  /**
   * Hands this device's subscription to the bridge, in the language the app is in now and for the
   * events the notification settings below the switch ask for (none while they are all off).
   */
  const register = async (key: string) => {
    const subscription = await subscribePush(key)
    await bridgeService.changePush({
      subscription,
      language: pushLanguageOf(locale.value),
      reasons: pushReasonsOf(settings.value)
    })
  }

  /**
   * Again at every sign-in, language and event change: the bridge may have lost it (a deleted
   * token, a new key), and the pushes should speak the app's language. Without permission there
   * is no push to keep, and the switch goes off.
   */
  const sync = async () => {
    permission.value = readPushPermission()
    const key = bridgeService.state.pushKey
    // Offline the next sign-in syncs anyway.
    if (bridgeService.state.status !== 'ready') return
    if (!isWanted.value || support !== 'supported' || !key) return
    if (permission.value !== 'granted') {
      isWanted.value = false
      return
    }
    await register(key)
  }
  const queueSync = () => void enqueue(sync).catch(handleError)

  bridgeService.onReady(queueSync)
  watch([locale, () => settings.value.isOn, () => settings.value.events], queueSync, {
    deep: true
  })

  return { isWanted, permission, isBusy, state, register, enqueue, update }
})

/** Keeps the bridge's copy of this device's subscription up to date; once, at app start. */
export const usePushSync = (): void => void usePushState()

/** The push switch of this device (browser and PWA only; the app window has system toasts). */
export const usePushSetting = () => {
  const { t } = useI18n()
  const { isWanted, permission, isBusy, state, register, enqueue, update } = usePushState()

  /** Asked before anything else in the tap: iOS asks only from a user gesture, not after an await. */
  const turnOn = async (answer: Promise<NotificationPermission>) => {
    permission.value = await answer
    if (permission.value !== 'granted') {
      toast.warning(t('notifications.push.denied'))
      return
    }
    const key = bridgeService.state.pushKey
    if (!key) return
    // Push follows "all notifications" and its events, so asking for push turns them on.
    update({ isOn: true })
    await register(key)
    isWanted.value = true
  }

  const turnOff = async () => {
    isWanted.value = false
    const endpoint = await unsubscribePush()
    if (endpoint) await bridgeService.changePush({ endpoint })
  }

  const setOn = async (isOn: boolean) => {
    if (isBusy.value) return
    isBusy.value = true
    try {
      // The permission prompt starts in the tap itself, before the queue may wait.
      const answer = isOn ? requestPushPermission() : null
      await enqueue(() => (answer ? turnOn(answer) : turnOff()))
    } catch (error) {
      handleError(error)
    } finally {
      isBusy.value = false
    }
  }

  return { state, isBusy, setOn }
}
