import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { noticeOf, titlesOfTabs, titleUpdateOf } from '../notice.ts'
import { payloadOf } from '../pushText.ts'

const TAB = 'tab-1'

const ask = (toolName: string, extra: Record<string, unknown> = {}) => ({
  type: 'claude',
  tab: TAB,
  event: {
    type: 'control_request',
    request_id: 'r1',
    request: { subtype: 'can_use_tool', tool_name: toolName, input: {} },
    ...extra
  }
})

const result = (fields: Record<string, unknown>) => ({
  type: 'claude',
  tab: TAB,
  event: { type: 'result', subtype: 'success', ...fields }
})

const waiting = (label: string, resetsAt: number) => ({
  type: 'limit',
  tab: TAB,
  state: {
    kind: 'waiting',
    account: { profile: '/p', label, used_percent: 100, resets_at_ms: resetsAt },
    window: 'five_hour',
    reason: 'policy',
    candidates: [],
    queue: []
  }
})

describe('noticeOf: Claude needs the user', () => {
  it('should tell a tool approval', () => {
    assert.deepEqual(noticeOf(ask('Bash')), {
      tab: TAB,
      reason: 'approval',
      detail: null,
      key: 'tab-1:ask:r1'
    })
  })

  it('should tell a question', () => {
    assert.equal(noticeOf(ask('AskUserQuestion'))?.reason, 'question')
  })

  it('should tell a plan waiting for approval', () => {
    assert.equal(noticeOf(ask('ExitPlanMode'))?.reason, 'plan')
  })

  it('should not tell an ask agentd replays to an attaching app', () => {
    assert.equal(noticeOf(ask('Bash', { replay: true })), null)
  })

  it('should not tell a control request that asks no permission', () => {
    const event = { type: 'claude', tab: TAB, event: { type: 'control_request', request: {} } }
    assert.equal(noticeOf(event), null)
  })
})

describe('noticeOf: a turn ended', () => {
  it('should tell a finished turn', () => {
    assert.deepEqual(noticeOf(result({ is_error: false, result: 'Done.' })), {
      tab: TAB,
      reason: 'finished',
      detail: null,
      key: null
    })
  })

  it('should not tell a turn the user interrupted', () => {
    assert.equal(noticeOf(result({ is_error: true, result: '' })), null)
  })
})

describe('noticeOf: something went wrong', () => {
  it('should tell an error result with its message', () => {
    const notice = noticeOf(result({ is_error: true, result: 'API Error: 529 overloaded' }))
    assert.deepEqual(notice, {
      tab: TAB,
      reason: 'failed',
      detail: 'API Error: 529 overloaded',
      key: null
    })
  })

  it('should tell a Claude that crashed', () => {
    assert.equal(noticeOf({ type: 'exited', tab: TAB, code: 1 })?.reason, 'failed')
  })

  it('should not tell a Claude that was stopped or killed for a move', () => {
    assert.equal(noticeOf({ type: 'exited', tab: TAB, code: 0 }), null)
    assert.equal(noticeOf({ type: 'exited', tab: TAB, code: null }), null)
  })

  it('should tell an error agentd raised on its own about a tab', () => {
    const message = 'The login of office no longer works.'
    const notice = noticeOf({ type: 'error', id: null, tab: TAB, message })
    assert.equal(notice?.reason, 'failed')
    assert.equal(notice?.detail, message)
  })

  it('should not tell an error that answers a request', () => {
    assert.equal(noticeOf({ type: 'error', id: 4, tab: TAB, message: 'nope' }), null)
  })

  it('should not tell a request for a tab that runs no Claude', () => {
    const event = { type: 'error', id: null, tab: TAB, message: `no running tab ${TAB}` }
    assert.equal(noticeOf(event), null)
  })

  it('should tell an account that hit its limit, keyed by account and reset', () => {
    assert.deepEqual(noticeOf(waiting('office', 1000)), {
      tab: TAB,
      reason: 'limit',
      detail: null,
      key: 'tab-1:limit:office:1000:policy'
    })
  })

  it('should not tell a limit warning, a move or a cleared card', () => {
    const states = [{ kind: 'none' }, { kind: 'warning' }, { kind: 'moved' }]
    for (const state of states) assert.equal(noticeOf({ type: 'limit', tab: TAB, state }), null)
  })
})

describe('noticeOf: everything else', () => {
  const unrelated = {
    'a streamed delta': { type: 'claude', tab: TAB, event: { type: 'stream_event', event: {} } },
    'a message': { type: 'message', tab: TAB, message: { role: 'assistant', blocks: [] } },
    'a started tab': { type: 'started', id: null, tab: TAB, session_id: 's', working: true },
    'a stream replay': { type: 'stream_replay', tab: TAB, chars: 3, block: { kind: 'none' } },
    'a resolved ask': { type: 'permission_resolved', tab: TAB, request_id: 'r1' },
    'an answer without a tab': { type: 'hello', id: 1, version: '1' },
    'an error without a tab': { type: 'error', id: null, tab: null, message: 'bad request' }
  }
  for (const [name, event] of Object.entries(unrelated))
    it(`should not tell ${name}`, () => assert.equal(noticeOf(event), null))
})

describe('titles', () => {
  it('should read a title event', () => {
    const event = { type: 'title', tab: TAB, session_id: 's', title: 'Fix the login' }
    assert.deepEqual(titleUpdateOf(event), { tab: TAB, title: 'Fix the login' })
  })

  it('should read the titles of the tabs answer and skip tabs without one', () => {
    const event = {
      type: 'tabs',
      id: 1,
      tabs: [
        { tab: 'a', title: 'One' },
        { tab: 'b', title: null }
      ]
    }
    assert.deepEqual(titlesOfTabs(event), [{ tab: 'a', title: 'One' }])
  })
})

describe('payloadOf', () => {
  it('should say what happened in the device language under the chat title', () => {
    const text = { tab: TAB, reason: 'approval' as const, detail: null, title: 'Fix the login' }

    assert.deepEqual(payloadOf(text, 'de'), {
      tab: TAB,
      title: 'Fix the login',
      body: 'Wartet auf deine Freigabe'
    })
    assert.equal(payloadOf(text, 'en').body, 'Waiting for your approval')
  })

  it('should name an untitled chat and shorten a long error to one line', () => {
    const detail = `Error:\n${'x'.repeat(300)}`
    const payload = payloadOf({ tab: TAB, reason: 'failed', detail, title: null }, 'en')

    assert.equal(payload.title, 'New chat')
    assert.equal(payload.body.length, 140)
    assert.ok(payload.body.startsWith('Error: xxx'))
    assert.ok(payload.body.endsWith('…'))
  })
})
