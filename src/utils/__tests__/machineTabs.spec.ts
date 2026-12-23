import { describe, expect, it } from 'vitest'
import { newTab, type ChatTabState } from '../chatTab'
import { machineTabsOf, waitingElsewhereOf } from '../machineTabs'

const askingTab = (machine: string | null): ChatTabState => ({
  ...newTab({
    id: 't1',
    title: 'Chat',
    profile: null,
    account: 'work',
    cwd: '/work/app',
    machine,
    sessionId: 's1',
    model: null,
    permissionMode: null,
    isFresh: false
  }),
  status: 'asking'
})

const SEGMENTS = [
  { key: 'this', machine: null, label: 'server' },
  { key: 'pc', machine: 'pc', label: 'Studio PC' }
]

const tabsWith = (shownKey: string, unreachable: string[] = []) =>
  machineTabsOf(SEGMENTS, shownKey, new Map([['pc', [askingTab('pc')]]]), new Set(unreachable), 0)

describe('machineTabs', () => {
  it('should mark a hidden machine that waits for the user', () => {
    expect(tabsWith('this')).toEqual([
      { key: 'this', label: 'server', state: null, isUnreachable: false },
      { key: 'pc', label: 'Studio PC', state: 'needs', isUnreachable: false }
    ])
    expect(waitingElsewhereOf(tabsWith('this')).map((tab) => tab.key)).toEqual(['pc'])
  })

  it('should not mark the shown machine', () => {
    expect(waitingElsewhereOf(tabsWith('pc'))).toEqual([])
  })

  it('should not send the user to a machine out of reach', () => {
    expect(tabsWith('this', ['pc'])[1]?.isUnreachable).toBe(true)
    expect(waitingElsewhereOf(tabsWith('this', ['pc']))).toEqual([])
  })
})
