import { computed, onScopeDispose } from 'vue'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { useI18n } from 'vue-i18n'
import { agentdService } from '@/api/services/agentd.service'
import { handleError } from '@/lib/error'
import { isDesktopApp } from '@/lib/platform'
import { toast } from '@/lib/toast'
import type { AgentdRequest, PowerState } from '@/types/agentd.type'

const POWER_KEY = ['agentd', 'power', null] as const

/** agentd's answer when macOS keeps it from System Events (`set_shutdown` in `power.rs`). */
const isShutdownRefused = (error: unknown) =>
  error instanceof Error && error.message.includes('shutdown not allowed')

/**
 * Whether this computer stays awake for Claude and shuts down once everything is finished. agentd holds
 * both and does the work, so they also count with the window closed. App window only: a phone would
 * reach the bridge's server, not the computer in front of the user.
 */
export const usePower = () => {
  const { t } = useI18n()
  const queryClient = useQueryClient()

  const { data } = useQuery({
    queryKey: POWER_KEY,
    queryFn: (): Promise<PowerState> => agentdService.ask<'power'>({ op: 'power' }),
    enabled: isDesktopApp(),
    // Every change arrives as an event; an agentd from before the op refuses it each time.
    staleTime: Infinity,
    retry: false
  })
  const patch = (change: Partial<PowerState>) =>
    queryClient.setQueryData<PowerState>(POWER_KEY, (state) => state && { ...state, ...change })
  onScopeDispose(
    agentdService.onEvent((event) => {
      // A change says not whose it is: another machine over SSH reports on the same line. So ask this one.
      const isChange = event.type === 'power' && event.id === null
      // The next server may be another build, and it never knows of the last one's shutdown.
      const isGone = event.type === 'disconnected' && event.machine === null
      if (isChange || isGone) void queryClient.invalidateQueries({ queryKey: POWER_KEY })
    })
  )

  /** Shown at once; a refusal puts the switch back. */
  const change = async (
    shown: Partial<PowerState>,
    before: Partial<PowerState>,
    request: AgentdRequest
  ) => {
    patch(shown)
    try {
      await agentdService.ask<'power'>(request)
    } catch (error) {
      // Only its own switch: the other one may have changed during macOS' prompt.
      patch(before)
      if (isShutdownRefused(error)) toast.error(t('power.refused'))
      else handleError(error)
    }
  }

  const keepAwake = computed({
    get: () => data.value?.keep_awake ?? false,
    set: (keep_awake) =>
      void change({ keep_awake }, { keep_awake: !keep_awake }, { op: 'set_keep_awake', keep_awake })
  })
  const isShutdownArmed = computed({
    get: () => data.value?.is_shutdown_armed ?? false,
    set: (is_shutdown_armed) => {
      const texts = is_shutdown_armed
        ? {
            message: t('power.countdown.message'),
            cancel: t('global.cancel'),
            now: t('power.countdown.now')
          }
        : null
      void change(
        { is_shutdown_armed },
        { is_shutdown_armed: !is_shutdown_armed },
        { op: 'set_shutdown', texts }
      )
    }
  })

  return {
    isSupported: computed(() => data.value?.is_supported ?? false),
    keepAwake,
    isShutdownArmed
  }
}
