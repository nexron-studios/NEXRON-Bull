import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import UsageQuotaSection from '../UsageQuotaSection.vue'
import i18n from '@/i18n'

const mountFailed = (isFetching: boolean) =>
  mount(UsageQuotaSection, {
    props: { accounts: [], isPending: false, isError: true, isFetching, now: 0 },
    global: { plugins: [i18n] }
  })

describe('UsageQuotaSection', () => {
  it('should show that a retry runs', () => {
    expect(mountFailed(false).get('button').attributes('disabled')).toBeUndefined()
    expect(mountFailed(true).get('button').attributes('disabled')).toBe('')
  })
})
