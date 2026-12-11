import { describe, expect, it } from 'vitest'
import {
  applicationServerKeyOf,
  isSameKey,
  pushReasonsOf,
  pushSupportOf,
  subscriptionJsonOf
} from '@/utils/webPush'
import { DEFAULT_NOTIFICATION_SETTINGS } from '@/utils/notifications'

describe('pushSupportOf', () => {
  it('asks an iPhone in Safari to install the app first', () => {
    expect(pushSupportOf({ hasPushApi: false, isIos: true, isStandalone: false })).toBe(
      'needs_install'
    )
  })

  it('offers push wherever the API exists', () => {
    expect(pushSupportOf({ hasPushApi: true, isIos: true, isStandalone: true })).toBe('supported')
  })

  it('has nothing to offer a browser without the API', () => {
    expect(pushSupportOf({ hasPushApi: false, isIos: false, isStandalone: false })).toBe(
      'unavailable'
    )
  })
})

describe('applicationServerKeyOf', () => {
  it('decodes unpadded base64url', () => {
    expect([...applicationServerKeyOf('-_8')]).toEqual([251, 255])
  })
})

describe('isSameKey', () => {
  it('matches the same bytes and rejects others', () => {
    const key = applicationServerKeyOf('AQID').buffer
    expect(isSameKey(key, 'AQID')).toBe(true)
    expect(isSameKey(key, 'AQIE')).toBe(false)
    expect(isSameKey(null, 'AQID')).toBe(false)
  })
})

describe('subscriptionJsonOf', () => {
  it('drops a subscription without keys', () => {
    expect(subscriptionJsonOf({ endpoint: 'https://push.example/1' })).toBeNull()
  })

  it('keeps endpoint and both keys', () => {
    const json = { endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } }
    expect(subscriptionJsonOf(json)).toEqual(json)
  })
})

describe('pushReasonsOf', () => {
  it('pushes the limit with failures and leaves out what is off', () => {
    const events = {
      approval: true,
      question: false,
      plan: false,
      finished: false,
      failed: true,
      quota_low: true
    }
    const settings = { ...DEFAULT_NOTIFICATION_SETTINGS, isOn: true, events }
    expect(pushReasonsOf(settings)).toEqual(['approval', 'failed', 'limit'])
  })

  it('pushes nothing while all notifications are off', () => {
    expect(pushReasonsOf({ ...DEFAULT_NOTIFICATION_SETTINGS, isOn: false })).toEqual([])
  })
})
