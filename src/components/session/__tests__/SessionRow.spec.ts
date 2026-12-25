import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SessionRow from '../SessionRow.vue'
import i18n from '@/i18n'
import { newTab, type ChatTabState } from '@/utils/chatTab'
import type { SessionGroup } from '@/utils/sessionList'

vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: {
    send: vi.fn(),
    ask: vi.fn(),
    waitFor: vi.fn(),
    onEvent: () => () => {},
    onReady: () => () => {}
  }
}))

const mountRow = (group: SessionGroup, changes: Partial<ChatTabState>) => {
  const tab: ChatTabState = {
    ...newTab({
      id: 't1',
      title: 'Kalender',
      profile: null,
      account: 'work',
      cwd: 'C:\\work\\app',
      machine: null,
      sessionId: null,
      model: null,
      permissionMode: null,
      isFresh: false
    }),
    ...changes
  }
  const { title, account, status } = tab
  return mount(SessionRow, {
    props: {
      row: { key: 't1', tab, title, folder: 'app', account, status, group, since: null },
      isActive: false,
      isSortable: true,
      now: 0
    },
    global: {
      plugins: [i18n, createPinia()],
      stubs: {
        SessionContextMenu: { template: '<div><slot /></div>' },
        SessionActionsMenu: true,
        SessionRowBadges: true
      }
    }
  })
}

const textOf = (group: SessionGroup, changes: Partial<ChatTabState>) =>
  mountRow(group, changes).text()

describe('SessionRow', () => {
  const locale = i18n.global.locale.value
  beforeEach(() => {
    i18n.global.locale.value = 'de'
  })
  afterEach(() => {
    i18n.global.locale.value = locale
  })

  it('should call a finished chat done', () => {
    expect(textOf('done', { status: 'idle' })).toContain('fertig')
  })

  it('should not call a chat that failed done', () => {
    const text = textOf('done', { status: 'idle', notice: 'API error' as never })
    expect(text).toContain('mit Fehler beendet')
    expect(text).not.toContain('fertig')
  })

  it('should say that an empty chat waits for its first prompt', () => {
    expect(textOf('empty', { status: 'starting' })).toContain('wartet auf die erste Anfrage')
  })

  it('should open the chat on a click where the drag handle covers the tile', async () => {
    const row = mountRow('running', { status: 'working' })
    await row.get('[data-drag-handle]').trigger('click')
    expect(row.emitted('open')).toHaveLength(1)
  })
})
