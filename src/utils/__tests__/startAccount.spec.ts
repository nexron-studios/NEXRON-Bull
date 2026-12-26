import { describe, expect, it } from 'vitest'
import { startProfileOf, type StartContext } from '../startAccount'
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

const NOW = Date.parse('2026-12-24T12:00:00Z')

const startLabel = (quotas: AccountQuotaProps[], context: Partial<StartContext> = {}) =>
  startProfileOf(gmail, offered, {
    quotas,
    order: [],
    allowed: null,
    model: 'opus',
    now: NOW,
    ...context
  })?.label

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
    expect(startLabel(quotas, { order: ['spare', 'office'] })).toBe('spare')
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
    expect(startLabel(quotas, { allowed: ['gmail', 'spare'] })).toBe('spare')
    expect(startLabel(quotas, { allowed: ['gmail'] })).toBe('gmail')
  })

  it('should keep the default while its quota is unknown', () => {
    expect(startLabel([quotaOf('office', 10, 10)])).toBe('gmail')
  })

  it('should keep the default when its used-up window has reset since', () => {
    const old = quotaOf('gmail', 100, 20, 'expired')
    const windows = old.windows.map((window) => ({ ...window, resets_at: '2026-12-24T11:00:00Z' }))
    expect(startLabel([{ ...old, windows }, quotaOf('office', 10, 10)])).toBe('gmail')
  })

  it('should take an expired login only when no other account answers', () => {
    const quotas = [quotaOf('gmail', 100, 20), quotaOf('office', 10, 10, 'expired')]
    expect(startLabel(quotas)).toBe('office')
    expect(startLabel([...quotas, quotaOf('spare', 10, 10)])).toBe('spare')
  })

  it('should never switch to a second profile on the same login', () => {
    const twin = { ...office, email: gmail.email }
    const context = {
      quotas: [quotaOf('gmail', 100, 20), quotaOf('office', 40, 20)],
      order: [],
      allowed: null,
      model: 'opus',
      now: NOW
    }
    expect(startProfileOf(gmail, [gmail, twin], context)?.label).toBe('gmail')
  })

  it("should count a model's own week only for a chat on that model", () => {
    const full = quotaOf('gmail', 10, 10)
    const windows = [
      ...full.windows,
      { key: 'seven_day_opus' as const, used_percent: 100, resets_at: null }
    ]
    const quotas = [{ ...full, windows }, quotaOf('office', 10, 10)]
    expect(startLabel(quotas)).toBe('office')
    expect(startLabel(quotas, { model: 'sonnet' })).toBe('gmail')
  })

  it('should leave an account whose Fable week is used up only for a Fable chat', () => {
    const full = quotaOf('gmail', 10, 10)
    const windows = [
      ...full.windows,
      { key: 'seven_day_fable' as const, used_percent: 100, resets_at: null }
    ]
    const quotas = [{ ...full, windows }, quotaOf('office', 10, 10)]
    expect(startLabel(quotas, { model: 'claude-fable-5-2' })).toBe('office')
    expect(startLabel(quotas, { model: 'opus' })).toBe('gmail')
  })

  it('should judge a login by the newest numbers of its profiles', () => {
    const twin = { ...spare, email: office.email }
    const quotas = [
      quotaOf('gmail', 100, 20),
      quotaOf('office', 40, 20, 'expired'),
      { ...quotaOf('spare', 100, 20), email: office.email, fetched_ms: 2 }
    ]
    const context = { quotas, order: [], allowed: null, model: 'opus', now: NOW }
    expect(startProfileOf(gmail, [gmail, office, twin], context)?.label).toBe('gmail')
  })
})
