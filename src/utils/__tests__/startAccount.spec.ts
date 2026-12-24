import { describe, expect, it } from 'vitest'
import { startProfileOf } from '../startAccount'
import type { AccountQuotaProps, ProfileProps } from '@/types/agentd.type'

const profileOf = (label: string): ProfileProps => ({
  label,
  dir: `C:\\Users\\me\\.claude-${label}`,
  email: `${label}@example.com`
})
const quotaOf = (
  label: string,
  fiveHour: number,
  week: number,
  problem: AccountQuotaProps['problem'] = null
): AccountQuotaProps => ({
  profile: profileOf(label).dir,
  label,
  email: `${label}@example.com`,
  plan: 'max',
  windows: [
    { key: 'five_hour', used_percent: fiveHour, resets_at: null },
    { key: 'seven_day', used_percent: week, resets_at: null }
  ],
  fetched_ms: 1,
  problem
})

const gmail = profileOf('gmail')
const office = profileOf('office')
const spare = profileOf('spare')
const offered = [gmail, office, spare]

const startLabel = (
  quotas: AccountQuotaProps[],
  order: string[] = [],
  allowed: string[] | null = null
) => startProfileOf(gmail, offered, quotas, order, allowed)?.label

describe('startProfileOf', () => {
  it('should keep the default while it has any quota left', () => {
    expect(startLabel([quotaOf('gmail', 99, 80), quotaOf('office', 0, 0)])).toBe('gmail')
  })

  it('should take the next account with room when the 5-hour window or the week is used up', () => {
    expect(startLabel([quotaOf('gmail', 100, 20), quotaOf('office', 10, 10)])).toBe('office')
    expect(startLabel([quotaOf('gmail', 0, 100), quotaOf('office', 10, 10)])).toBe('office')
  })

  it('should follow the order of the limit settings', () => {
    const quotas = [quotaOf('gmail', 100, 20), quotaOf('office', 10, 10), quotaOf('spare', 10, 10)]
    expect(startLabel(quotas, ['spare', 'office'])).toBe('spare')
  })

  it('should skip accounts that are empty or logged out', () => {
    const quotas = [
      quotaOf('gmail', 100, 20),
      quotaOf('office', 10, 10, 'logged_out'),
      quotaOf('spare', 10, 10)
    ]
    expect(startLabel(quotas)).toBe('spare')
  })

  it('should keep the default when no other account has room', () => {
    expect(startLabel([quotaOf('gmail', 100, 20), quotaOf('office', 100, 10)])).toBe('gmail')
  })

  it('should never pick an account the rule of the folder leaves out', () => {
    const quotas = [quotaOf('gmail', 100, 20), quotaOf('office', 10, 10), quotaOf('spare', 10, 10)]
    expect(startLabel(quotas, [], ['gmail', 'spare'])).toBe('spare')
    expect(startLabel(quotas, [], ['gmail'])).toBe('gmail')
  })

  it('should keep the default while its quota is unknown', () => {
    expect(startLabel([quotaOf('office', 10, 10)])).toBe('gmail')
  })
})
