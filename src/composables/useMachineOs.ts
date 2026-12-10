import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { HELLO_TIMEOUT_MS, agentdService, type Machine } from '@/api/services/agentd.service'
import { machineService } from '@/api/services/machine.service'
import {
  MACHINES_KEY,
  MACHINES_STALE_TIME_MS,
  useMachineEntries
} from '@/composables/useAgentdCatalog'
import { handleError } from '@/lib/error'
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

  /**
   * `osOf` once the answer is there: waits for the list (or its refresh after a check) instead of
   * guessing Windows meanwhile. A list that cannot be read counts as unknown, like a missing `os`.
   */
  const fetchOsOf = async (machine: Machine): Promise<MachineOs> => {
    if (machine === null) return knownOsOf(await queryClient.ensureQueryData(thisComputerOsQuery))
    try {
      const list = await queryClient.fetchQuery({
        queryKey: MACHINES_KEY,
        queryFn: machineService.list,
        staleTime: MACHINES_STALE_TIME_MS
      })
      return knownOsOf(entryOsOf(list, machine))
    } catch (error: unknown) {
      handleError(error)
      return knownOsOf(undefined)
    }
  }

  return { osOf, fetchOsOf }
}
