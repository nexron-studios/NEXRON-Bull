import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { HELLO_TIMEOUT_MS, agentdService, type Machine } from '@/api/services/agentd.service'
import { machineService } from '@/api/services/machine.service'
import { MACHINES_KEY, useMachineEntries } from '@/composables/useAgentdCatalog'
import { machineOsList, type MachineEntry, type MachineOs } from '@/types/machine.type'

const thisComputerOsQuery = {
  queryKey: ['agentd', 'hello', 'os', null] as const,
  queryFn: async () =>
    (await agentdService.ask<'hello'>({ op: 'hello' }, null, HELLO_TIMEOUT_MS)).os,
  staleTime: Infinity
}

const knownOsOf = (os: unknown): MachineOs =>
  machineOsList.find((known) => known === os) ?? 'windows'

const entryOsOf = (entries: readonly MachineEntry[] | undefined, machine: string) =>
  entries?.find((entry) => entry.name === machine)?.os

/**
 * The system each machine runs: this computer's from its agentd (in a browser that is the
 * bridge's machine), the others from Bull's machine list. Unknown counts as Windows, like there.
 */
export const useMachineOs = () => {
  const queryClient = useQueryClient()
  const entries = useMachineEntries()
  const thisComputer = useQuery(thisComputerOsQuery)

  const osOf = (machine: Machine): MachineOs =>
    knownOsOf(machine === null ? thisComputer.data.value : entryOsOf(entries.data.value, machine))

  /** `osOf` once the answer is there: waits for the list instead of guessing Windows meanwhile. */
  const fetchOsOf = async (machine: Machine): Promise<MachineOs> => {
    if (machine === null) return knownOsOf(await queryClient.ensureQueryData(thisComputerOsQuery))
    const list = await queryClient.ensureQueryData({
      queryKey: MACHINES_KEY,
      queryFn: machineService.list
    })
    return knownOsOf(entryOsOf(list, machine))
  }

  return { osOf, fetchOsOf }
}
