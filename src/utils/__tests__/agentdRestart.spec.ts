import { describe, expect, it } from 'vitest'
import { hasPendingWakeup, isRestartable } from '../agentdRestart'
import { newTab, type ChatTabState } from '../chatTab'

const NO_HOLDS = { hasHeld: false, hasQueued: false, isRemote: false }

const tab = (fields: Partial<ChatTabState> = {}): ChatTabState => ({
  ...newTab({
    id: 't1',
    title: 'Kalender',
    profile: null,
    account: 'default',
    cwd: 'C:\work',
    machine: null,
    sessionId: 's1',
    model: null,
    permissionMode: null,
    isFresh: false
  }),
  status: 'idle',
  ...fields
})

describe('isRestartable', () => {
  it('should allow an idle chat with nothing waiting', () => {
    expect(isRestartable(tab(), NO_HOLDS)).toBe(true)
  })

  it('should allow a chat whose Claude already ended', () => {
    expect(isRestartable(tab({ status: 'ended', pending: [] }), NO_HOLDS)).toBe(true)
  })

  it('should refuse a chat that is working or asking', () => {
    expect(isRestartable(tab({ status: 'working' }), NO_HOLDS)).toBe(false)
    expect(isRestartable(tab({ status: 'asking' }), NO_HOLDS)).toBe(false)
    expect(isRestartable(tab({ status: 'starting' }), NO_HOLDS)).toBe(false)
  })

  it('should refuse an idle chat with a background task running', () => {
    const backgroundTasks = {
      active: [{ id: 'b1', description: 'npm run dev', kind: 'shell' as const }],
      at: 0,
      agentsSince: null
    }
    expect(isRestartable(tab({ backgroundTasks }), NO_HOLDS)).toBe(false)
  })

  it('should refuse an idle chat with a prompt held or waiting for it', () => {
    expect(isRestartable(tab(), { ...NO_HOLDS, hasHeld: true })).toBe(false)
    expect(isRestartable(tab(), { ...NO_HOLDS, hasQueued: true })).toBe(false)
  })

  it('should refuse an idle chat the phone steers', () => {
    expect(isRestartable(tab(), { ...NO_HOLDS, isRemote: true })).toBe(false)
  })

  it('should refuse a chat that is moving to another account', () => {
    expect(isRestartable(tab({ statusBeforeMove: 'idle' }), NO_HOLDS)).toBe(false)
    expect(isRestartable(tab({ moveAfterTurn: '/home/.claude-work' }), NO_HOLDS)).toBe(false)
  })
})

describe('hasPendingWakeup', () => {
  const AT = '2026-12-26T20:00:00Z'
  const minutesLater = (minutes: number) => Date.parse(AT) + minutes * 60 * 1000
  const withCalls = (...inputs: Record<string, unknown>[]) =>
    tab({
      messages: inputs.map((input, n) => ({
        uuid: `m${n}`,
        role: 'assistant' as const,
        at: AT,
        blocks: [{ type: 'tool_use' as const, id: `c${n}`, name: 'ScheduleWakeup', input }]
      }))
    })

  it('should hold until the round is due and not after it', () => {
    const loop = withCalls({ delaySeconds: 1200 })
    expect(hasPendingWakeup(loop, minutesLater(19))).toBe(true)
    expect(hasPendingWakeup(loop, minutesLater(22))).toBe(false)
  })

  it('should not hold for a loop that was ended or a chat without one', () => {
    expect(
      hasPendingWakeup(withCalls({ delaySeconds: 1200 }, { stop: true }), minutesLater(1))
    ).toBe(false)
    expect(hasPendingWakeup(tab(), minutesLater(1))).toBe(false)
  })
})
