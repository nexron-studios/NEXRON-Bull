import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@/types/agentd.type'
import type { SavedTab } from '@/utils/chatTab'
import { clearLastKnown, lastKnownOf, readLastKnown, saveLastKnown } from '../lastKnown'

const tab = (id: string): SavedTab => ({
  id,
  title: id,
  profile: null,
  account: 'work',
  cwd: '/work',
  machine: null,
  sessionId: `s-${id}`,
  model: null,
  permissionMode: null,
  isFresh: false
})

const said = (uuid: string, text = uuid, at = '2026-12-01T10:00:00Z'): ChatMessage => ({
  uuid,
  role: 'assistant',
  at,
  blocks: [{ type: 'text', text }]
})

describe('lastKnown', () => {
  beforeEach(() => localStorage.clear())

  it('should give back the chats it saved', () => {
    saveLastKnown([{ tab: tab('t1'), messages: [said('m1', 'Hello')] }])

    expect(readLastKnown()).toEqual([{ tab: tab('t1'), messages: [said('m1', 'Hello')] }])
  })

  it('should keep the last 40 messages of a chat', () => {
    const messages = Array.from({ length: 50 }, (_, index) => said(`m${index}`))

    const [chat] = lastKnownOf([{ tab: tab('t1'), messages }])

    expect([chat.messages.length, chat.messages[0].uuid]).toEqual([40, 'm10'])
  })

  it('should cut long text and leave images out', () => {
    const message: ChatMessage = {
      ...said('m1', 'x'.repeat(5000)),
      blocks: [
        { type: 'text', text: 'x'.repeat(5000) },
        { type: 'image', media_type: 'image/png', data: 'AAAA' }
      ]
    }

    const [chat] = lastKnownOf([{ tab: tab('t1'), messages: [message] }])

    expect(chat.messages[0].blocks).toEqual([{ type: 'text', text: `${'x'.repeat(4000)} …` }])
  })

  it('should keep fewer messages of the older chats once the space is used up', () => {
    const full = (day: string) =>
      Array.from({ length: 40 }, (_, index) =>
        said(`${day}-${index}`, 'x'.repeat(4000), `2026-12-${day}T10:00:00Z`)
      )
    const days = ['01', '02', '03', '04', '05', '06', '07', '08']

    const kept = lastKnownOf(days.map((day) => ({ tab: tab(day), messages: full(day) })))

    expect(kept.map((chat) => [chat.tab.id, chat.messages.length])).toEqual([
      ['01', 1],
      ['02', 2],
      ['03', 40],
      ['04', 40],
      ['05', 40],
      ['06', 40],
      ['07', 40],
      ['08', 40]
    ])
  })

  it('should cut down one chat that is too large and still keep the others', () => {
    const huge: ChatMessage = {
      ...said('h', '', '2026-12-02T10:00:00Z'),
      blocks: Array.from({ length: 10 }, () => ({ type: 'text', text: 'x'.repeat(4000) }))
    }

    const kept = lastKnownOf([
      { tab: tab('huge'), messages: Array.from({ length: 40 }, () => huge) },
      { tab: tab('small'), messages: [said('m1')] }
    ])

    expect(kept.map((chat) => chat.messages.length)).toEqual([20, 1])
  })

  it('should not read what another version saved', () => {
    localStorage.setItem('bull.bridge.lastKnown', '{"version":"0.0.1","chats":[{}]}')

    expect(readLastKnown()).toEqual([])
  })

  it('should delete the old copy when the storage is full', () => {
    saveLastKnown([{ tab: tab('t1'), messages: [said('m1')] }])
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })

    saveLastKnown([{ tab: tab('t1'), messages: [said('m2')] }])
    setItem.mockRestore()

    expect(readLastKnown()).toEqual([])
  })

  it('should have nothing after clearing', () => {
    saveLastKnown([{ tab: tab('t1'), messages: [said('m1')] }])

    clearLastKnown()

    expect(readLastKnown()).toEqual([])
  })
})
