import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runningTabsOn } from '../runningTabs'

const { ask } = vi.hoisted(() => ({ ask: vi.fn() }))
vi.mock('@/api/services/agentd.service', () => ({ agentdService: { ask } }))

const TAB_INFO = {
  tab: 't1',
  title: 'Moodboard',
  profile: String.raw`C:\Users\me\.claude`,
  account: 'default',
  cwd: String.raw`C:\me`,
  session_id: 's1',
  model: 'opus',
  permission_mode: 'auto',
  effort: 'high',
  is_fresh: false
}

describe('runningTabsOn', () => {
  beforeEach(() => {
    ask.mockReset()
  })

  it('should fall back to running on an agentd from before tabs', async () => {
    ask.mockImplementation(async ({ op }: { op: string }) => {
      if (op === 'tabs') throw new Error('bad request: unknown variant `tabs`, expected one of …')
      return { type: 'running', id: 2, tabs: ['t1'] }
    })

    await expect(runningTabsOn('old-box', new Set())).resolves.toEqual({
      running: ['t1'],
      adopted: [],
      closed: []
    })
  })

  it('should pass on the tabs another app removed', async () => {
    ask.mockResolvedValue({ type: 'tabs', id: 1, tabs: [], closed: ['gone'] })

    const { closed } = await runningTabsOn(null, new Set())

    expect(closed).toEqual(['gone'])
  })

  it('should pass on any other failure', async () => {
    ask.mockRejectedValue(new Error('agentd crashed'))

    await expect(runningTabsOn(null, new Set())).rejects.toThrow('agentd crashed')
  })

  it.each([null, 'nexron-server'])(
    'should adopt the tabs another app started on machine %s',
    async (machine) => {
      ask.mockResolvedValue({ type: 'tabs', id: 1, tabs: [TAB_INFO] })

      const { running, adopted } = await runningTabsOn(machine, new Set())

      expect(running).toEqual(['t1'])
      expect(adopted.map((tab) => [tab.id, tab.title, tab.machine])).toEqual([
        ['t1', 'Moodboard', machine]
      ])
    }
  )

  it('should not adopt a tab this app already has', async () => {
    ask.mockResolvedValue({ type: 'tabs', id: 1, tabs: [TAB_INFO] })

    const { adopted } = await runningTabsOn('nexron-server', new Set(['t1']))

    expect(adopted).toEqual([])
  })
})
