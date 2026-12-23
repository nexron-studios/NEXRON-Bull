import type { Machine } from '@/api/agentdErrors'
import type { ChatTabState } from '@/utils/chatTab'
import { machineStateOf, type MachineActivity } from '@/utils/sessionList'

export interface MachineSegment {
  key: string
  machine: Machine
  label: string
}

/** One tab of the sidebar's machine switch */
export interface MachineTab {
  key: string
  label: string
  /** `null` also for the shown machine: its chats are in the list below */
  state: MachineActivity | null
  isUnreachable: boolean
}

export const machineTabsOf = (
  segments: MachineSegment[],
  shownKey: string,
  tabsByMachine: ReadonlyMap<Machine, ChatTabState[]>,
  unreachable: ReadonlySet<Machine>,
  now: number
): MachineTab[] =>
  segments.map(({ key, machine, label }) => ({
    key,
    label,
    state: key === shownKey ? null : machineStateOf(tabsByMachine.get(machine) ?? [], now),
    isUnreachable: unreachable.has(machine)
  }))

/** The hidden machines where Claude waits for the user. One out of reach can not be answered. */
export const waitingElsewhereOf = (tabs: MachineTab[]): MachineTab[] =>
  tabs.filter((tab) => tab.state === 'needs' && !tab.isUnreachable)
