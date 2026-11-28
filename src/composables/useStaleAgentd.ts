import { computed } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { agentdService } from '@/api/services/agentd.service'
import { machineService } from '@/api/services/machine.service'

/** An agentd from before `hello` carried its request id never answers it; give up early. */
const HELLO_TIMEOUT_MS = 15 * 1000
/** The server only changes when it restarts, which an idle minute or a new app start brings. */
const HELLO_REFETCH_MS = 5 * 60 * 1000

/**
 * Whether this computer's agentd server runs an older build than the one the app ships. An app
 * update cannot replace a running server: it keeps serving every open chat until it is idle, and
 * fixes in agentd stay out until then (Jonas, 28.11.2026). A server from before `build` existed
 * is older by definition. Desktop app only: a browser has no bundled agentd to compare with.
 */
export const useStaleAgentd = () => {
  const running = useQuery({
    queryKey: ['agentd', 'hello', 'build', null],
    queryFn: async () =>
      (await agentdService.ask<'hello'>({ op: 'hello' }, null, HELLO_TIMEOUT_MS)).build ?? null,
    refetchInterval: HELLO_REFETCH_MS
  })
  const bundled = useQuery({
    queryKey: ['agentd', 'bundled-build'],
    queryFn: () => machineService.bundledAgentdBuild(),
    staleTime: Infinity
  })

  const isStale = computed(() => {
    // Not asked yet or no answer: nothing is known, so nothing is claimed.
    if (running.data.value === undefined || !bundled.data.value) return false
    return running.data.value !== bundled.data.value
  })

  return { isStale }
}
