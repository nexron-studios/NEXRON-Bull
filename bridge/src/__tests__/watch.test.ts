import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { describe, it } from 'node:test'
import type { Notice } from '../notice.ts'
import type { AgentdProcess } from '../relay.ts'
import { NOTICE_REPEAT_MS, noticeFilter, watchMachine, type TabNotice } from '../watch.ts'

/**
 * Stands in for `agentd connect`: answers `tabs` with the titles in `FAKE_TITLES`, then prints the
 * lines in `FAKE_LINES` and exits.
 */
const FAKE_AGENTD = `
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, op } = JSON.parse(line)
    if (op !== 'tabs') return
    console.log(JSON.stringify({ type: 'tabs', id, tabs: JSON.parse(process.env.FAKE_TITLES) }))
    for (const event of JSON.parse(process.env.FAKE_LINES)) console.log(JSON.stringify(event))
    process.exit(0)
  })
`

const spawnFake = (titles: object[], lines: object[]): AgentdProcess =>
  spawn(process.execPath, ['-e', FAKE_AGENTD], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, FAKE_TITLES: JSON.stringify(titles), FAKE_LINES: JSON.stringify(lines) }
  })

const ask = (requestId: string, extra: object = {}) => ({
  type: 'claude',
  tab: 'a',
  event: {
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: 'Bash' },
    ...extra
  }
})
const finished = { type: 'claude', tab: 'a', event: { type: 'result', is_error: false } }
const waiting = {
  type: 'limit',
  tab: 'a',
  state: { kind: 'waiting', account: { label: 'office', resets_at_ms: 5 }, reason: 'policy' }
}

const notice = (fields: Partial<Notice>): Notice => ({
  tab: 'a',
  reason: 'finished',
  detail: null,
  key: null,
  ...fields
})

describe('noticeFilter', () => {
  it('should tell a keyed notice once, however often it comes', () => {
    let at = 0
    const isNews = noticeFilter(() => (at += NOTICE_REPEAT_MS))
    const limit = notice({ reason: 'limit', key: 'a:limit:office:5:policy' })

    assert.deepEqual([isNews(limit), isNews(limit), isNews(limit)], [true, false, false])
  })

  it('should tell one notice per tab and reason within a burst', () => {
    let at = 0
    const isNews = noticeFilter(() => at)
    const results = [isNews(notice({})), isNews(notice({ tab: 'b' })), isNews(notice({}))]
    at += NOTICE_REPEAT_MS

    assert.deepEqual([...results, isNews(notice({}))], [true, true, false, true])
  })

  it('should tell two different asks of a tab right after each other', () => {
    const isNews = noticeFilter(() => 0)
    const first = notice({ reason: 'approval', key: 'a:ask:r1' })
    const second = notice({ reason: 'approval', key: 'a:ask:r2' })

    assert.deepEqual([isNews(first), isNews(second)], [true, true])
  })
})

describe('watchMachine', () => {
  it('should hand on news with its title and not tell it again after a reconnect', async () => {
    const connections = [
      { titles: [{ tab: 'a', title: 'Fix the login' }], lines: [ask('r1'), waiting] },
      // The same ask and card again (an app attached), the replay of the ask, then new news.
      { titles: [], lines: [ask('r1'), ask('r1', { replay: true }), waiting, finished] }
    ]
    const told: TabNotice[] = []
    let at = 0
    let spawned = 0
    const isDone = new Promise<void>((resolve) => {
      const stop = watchMachine({
        machine: 'box',
        spawnAgentd: () => {
          const { titles, lines } = connections[Math.min(spawned++, connections.length - 1)]
          return spawnFake(titles, lines)
        },
        onNotice: (news) => {
          told.push(news)
          if (news.reason !== 'finished') return
          stop()
          resolve()
        },
        retryFirstMs: 10,
        now: () => (at += NOTICE_REPEAT_MS)
      })
    })
    await isDone

    assert.deepEqual(
      told.map(({ reason, title, machine }) => ({ reason, title, machine })),
      [
        { reason: 'approval', title: 'Fix the login', machine: 'box' },
        { reason: 'limit', title: 'Fix the login', machine: 'box' },
        { reason: 'finished', title: 'Fix the login', machine: 'box' }
      ]
    )
  })

  it('should try a machine it cannot start again', async () => {
    let tries = 0
    await new Promise<void>((resolve) => {
      const stop = watchMachine({
        machine: 'offline-box',
        spawnAgentd: () => {
          tries += 1
          if (tries < 3) throw new Error('unknown machine')
          stop()
          resolve()
          return spawnFake([], [])
        },
        onNotice: () => undefined,
        retryFirstMs: 1
      })
    })

    assert.equal(tries, 3)
  })
})
