import { computed } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { AgentdTimeoutError, HELLO_TIMEOUT_MS, agentdService } from '@/api/services/agentd.service'
import { machineService } from '@/api/services/machine.service'
import { isOlderAgentd } from '@/utils/agentdBuild'

/** The server only changes when it restarts, which an idle half minute or a new app start brings. */
const HELLO_REFETCH_MS = 5 * 60 * 1000

/**
 * This computer's server build, `null` for one too old to report it. A server from before
 * `hello` carried its request id never answers it, so a timeout counts as that.
 */
const fetchRunningBuild = async (): Promise<string | null> => {
  try {
    const hello = await agentdService.ask<'hello'>({ op: 'hello' }, null, HELLO_TIMEOUT_MS)
    return hello.build ?? null
  } catch (error) {
    if (error instanceof AgentdTimeoutError) return null
    throw error
  }
}

/**
 * Whether this computer's agentd server runs an older build than the one the app ships. An app
 * update cannot replace a running server: it keeps serving every open chat until it is idle, and
 * fixes in agentd stay out until then (Jonas, 28.11.2026). Desktop app only: a browser has no
 * bundled agentd to compare with.
 */
export const useStaleAgentd = () => {
  const running = useQuery({
    queryKey: ['agentd', 'hello', 'build', null],
    queryFn: fetchRunningBuild,
    refetchInterval: HELLO_REFETCH_MS,
    // A timeout already is the answer; asking again would only delay it by a minute.
    retry: false
  })
  const bundled = useQuery({
    queryKey: ['agentd', 'bundled-build'],
    queryFn: () => machineService.bundledAgentdBuild(),
    staleTime: Infinity
  })

  const isStale = computed(() => {
    // Not answered yet: nothing is known, so nothing is claimed.
    if (running.data.value === undefined || bundled.data.value === undefined) return false
    return isOlderAgentd(running.data.value, bundled.data.value)
  })

  return { isStale }
}
