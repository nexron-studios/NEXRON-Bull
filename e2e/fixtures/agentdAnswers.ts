import { readFileSync } from 'node:fs'
import type { AgentdEvent, ChatMessage } from '../../src/types/agentd.type'

/**
 * What the fake bridge answers to each agentd request: one open chat with a short history, two
 * accounts, a few recent sessions and some usage. Ops missing here stay unanswered, so their part
 * of the screen keeps its loading state.
 */

const DAY_MS = 24 * 60 * 60 * 1000
const PROJECT = 'C:\\dev\\projects\\demo-app'
export const OPEN_CHAT_TITLE = 'Calendar: month view'
/** The one picture `chat_image` does not find */
export const MISSING_IMAGE = 'gone.png'
export const ANSWER_TEXT = 'I will read the week view first.'

const at = (now: number) => new Date(now - 10 * 60 * 1000).toISOString()
const dayOf = (now: number, back: number) =>
  new Date(now - back * DAY_MS).toISOString().slice(0, 10)

const historyOf = (now: number): ChatMessage[] => [
  {
    uuid: 'u1',
    role: 'user',
    at: at(now),
    blocks: [{ type: 'text', text: 'Please add a month view to the calendar.' }]
  },
  {
    uuid: 'a1',
    role: 'assistant',
    at: at(now),
    blocks: [
      { type: 'text', text: ANSWER_TEXT },
      { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'src/CalendarWeek.vue' } }
    ]
  },
  {
    uuid: 'u2',
    role: 'user',
    at: at(now),
    blocks: [
      {
        type: 'tool_result',
        tool_use_id: 'tu1',
        is_error: false,
        content: [{ type: 'text', text: '<template />' }]
      }
    ]
  },
  {
    uuid: 'a2',
    role: 'assistant',
    at: at(now),
    blocks: [
      { type: 'text', text: '## Plan\n\n1. Add `CalendarMonth.vue`\n2. Weeks start on Monday' }
    ]
  }
]

let longHistory: ChatMessage[] | null = null
/** Another transcript for the open chat; `null` brings the short one back. */
export const setHistory = (messages: ChatMessage[] | null) => {
  longHistory = messages
}

type Request = { op: string; days?: number; tab?: string; path?: string }

export const answerOf = (request: Request, id: number | null, now: number): AgentdEvent | null => {
  switch (request.op) {
    case 'hello':
      return { type: 'hello', id, version: '0.0.0-e2e', os: 'linux' }
    case 'profiles':
      return {
        type: 'profiles',
        id,
        profiles: [
          { label: 'default', dir: '/home/demo/.claude', email: 'demo@example.com' },
          { label: 'work', dir: '/home/demo/.claude-work', email: 'work@example.com' }
        ]
      }
    case 'recent':
      return {
        type: 'recent',
        id,
        sessions: ['Fix login redirect', 'Dark mode tokens', 'Usage chart'].map((title, index) => ({
          session_id: `s${index + 1}`,
          profile: 'default',
          account: 'demo@example.com',
          cwd: PROJECT,
          title,
          modified_ms: now - (index + 1) * 5 * 60 * 60 * 1000
        }))
      }
    case 'tabs':
      return {
        type: 'tabs',
        id,
        closed: [],
        tabs: [
          {
            tab: 't1',
            session_id: 's0',
            title: OPEN_CHAT_TITLE,
            cwd: PROJECT,
            profile: 'default',
            account: 'demo@example.com',
            model: 'opus',
            permission_mode: 'default',
            effort: 'high',
            is_fresh: false
          }
        ]
      }
    case 'running':
      return { type: 'running', id, tabs: ['t1'] }
    case 'start':
      return {
        type: 'started',
        id,
        tab: request.tab ?? 't1',
        session_id: 's0',
        working: false,
        profile: 'default',
        account: 'demo@example.com',
        cwd: PROJECT
      }
    case 'history':
      return { type: 'history', id, has_more: false, messages: longHistory ?? historyOf(now) }
    case 'quota':
      return {
        type: 'quota',
        id,
        accounts: [
          {
            profile: 'default',
            label: 'default',
            email: 'demo@example.com',
            plan: 'max',
            fetched_ms: now,
            problem: null,
            windows: [
              {
                key: 'five_hour',
                used_percent: 42,
                resets_at: new Date(now + DAY_MS / 12).toISOString()
              },
              {
                key: 'seven_day',
                used_percent: 18,
                resets_at: new Date(now + 4 * DAY_MS).toISOString()
              }
            ]
          },
          // Ultra has no 5-hour window, only the week and Fable's own.
          {
            profile: 'work',
            label: 'work',
            email: 'work@example.com',
            plan: 'ultra',
            fetched_ms: now,
            problem: null,
            windows: [
              {
                key: 'seven_day',
                used_percent: 10,
                resets_at: new Date(now + 2.5 * DAY_MS).toISOString()
              },
              {
                key: 'seven_day_fable',
                used_percent: 34,
                resets_at: new Date(now + 2.5 * DAY_MS).toISOString()
              }
            ]
          }
        ]
      }
    case 'usage': {
      const days = Array.from({ length: request.days ?? 14 }, (_, back) => dayOf(now, back))
      return {
        type: 'usage',
        id,
        days: days.length,
        rows: days.flatMap((day, back) => [
          {
            day,
            model: 'opus',
            project: PROJECT,
            input: 20_000 + back * 900,
            output: 8_000,
            cache_read: 400_000,
            cache_write: 30_000
          },
          {
            day,
            model: 'fable',
            project: PROJECT,
            input: 5_000,
            output: 3_000,
            cache_read: 150_000 + back * 4_000,
            cache_write: 10_000
          }
        ]),
        tools: days.map((day) => ({ day, project: PROJECT, tool: 'Read', calls: 12 })),
        sessions: days.map((day) => ({ day, project: PROJECT, sessions: 2 }))
      }
    }
    case 'chat_image':
      return request.path === MISSING_IMAGE
        ? { type: 'error', id, tab: null, message: `image ${MISSING_IMAGE} not found` }
        : {
            type: 'chat_image',
            id,
            media_type: 'image/png',
            data: readFileSync('public/icons/icon-512.png', 'base64')
          }
    case 'branch':
      return { type: 'branch', id, branch: 'main', worktree_root: null, is_submodule: false }
    case 'profile_defaults':
      return {
        type: 'profile_defaults',
        id,
        defaults: { model: 'opus', effort: null, permission_mode: null }
      }
    default:
      return null
  }
}
