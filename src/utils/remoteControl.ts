import type { ClaudeEvent } from '@/types/agentd.type'

/** Whether a tab's Claude can be steered from claude.ai and the Claude app (Remote Control). */
export const remoteStateList = ['off', 'connecting', 'on'] as const
export type RemoteState = (typeof remoteStateList)[number]

/** Claude's `bridge_state` values while it is still on its way to claude.ai. */
const ON_THE_WAY_LIST: readonly unknown[] = ['ready', 'connecting', 'reconnecting']

/**
 * What a `system/bridge_state` event of the tab's Claude means for the switch; `null` for any
 * other event. A state Claude Code may add later counts as off, so the switch never claims a
 * connection nobody confirmed.
 */
export const remoteStateOfEvent = (event: ClaudeEvent): RemoteState | null => {
  if (event.type !== 'system' || event.subtype !== 'bridge_state') return null
  if (event.state === 'connected') return 'on'
  if (ON_THE_WAY_LIST.includes(event.state)) return 'connecting'
  return 'off'
}
