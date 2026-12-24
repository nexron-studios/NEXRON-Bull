import { computed, ref, toValue, type MaybeRefOrGetter } from 'vue'
import { useTimeoutFn } from '@vueuse/core'
import type { Machine } from '@/api/services/agentd.service'
import { useMinuteClock } from '@/composables/useClock'
import { useQuota } from '@/composables/useQuota'
import { useAccountSettingsStore } from '@/stores/accountSettings'
import { useLimitPolicyStore } from '@/stores/limitPolicy'
import type { ProfileProps } from '@/types/agentd.type'
import { allowedLabelsOf } from '@/utils/limitPolicy'
import { startProfileOf } from '@/utils/startAccount'

/** A quick start waits this long for the first quota answer; an offline machine never sends one. */
const QUOTA_WAIT_MS = 3 * 1000

/**
 * The account choice of the new-session dialog. Until the user picks one it follows the quota,
 * which may answer after the dialog opened: the default account, or one with room while the
 * default is empty. A picked account stays, whatever the quota says. `isSettled`: the quota has
 * answered or had its time, so a quick start does not land on an empty account.
 */
export const useStartAccount = (
  machine: MaybeRefOrGetter<Machine>,
  profiles: MaybeRefOrGetter<ProfileProps[]>,
  cwd: MaybeRefOrGetter<string>,
  model: MaybeRefOrGetter<string>,
  isEnabled: MaybeRefOrGetter<boolean>
) => {
  const picked = ref<string | null>(null)

  const accountSettings = useAccountSettingsStore()
  const limits = useLimitPolicyStore()
  const quota = useQuota(isEnabled)
  const now = useMinuteClock()
  const { isPending: isWaiting, start: startWaiting } = useTimeoutFn(() => {}, QUOTA_WAIT_MS, {
    immediate: false
  })

  // Only the accounts switched on in the settings, in agentd's order.
  const offeredProfiles = computed(() =>
    accountSettings.offeredOf(toValue(machine), toValue(profiles))
  )
  const defaultProfile = computed(() =>
    accountSettings.defaultOf(toValue(machine), toValue(profiles))
  )
  const quotas = computed(() =>
    quota.profiles.value.filter((answer) => answer.machine === toValue(machine))
  )
  const suggested = computed(() =>
    startProfileOf(defaultProfile.value, offeredProfiles.value, {
      quotas: quotas.value,
      order: limits.policy.order,
      allowed: allowedLabelsOf(limits.policy.rules, toValue(cwd)),
      model: toValue(model),
      now: now.value.getTime()
    })
  )
  // The dialog stays mounted: an account switched off in the settings meanwhile is no choice.
  const pickedProfile = computed(() =>
    offeredProfiles.value.find((profile) => profile.dir === picked.value)
  )
  const profileDir = computed({
    get: () => (pickedProfile.value ?? suggested.value)?.dir ?? '',
    set: (dir: string) => {
      picked.value = dir
    }
  })
  /** The empty default account that was skipped; `null` when nothing was chosen for the user */
  const skippedDefault = computed(() =>
    !pickedProfile.value && suggested.value?.dir !== defaultProfile.value?.dir
      ? defaultProfile.value
      : null
  )
  const isSettled = computed(
    () =>
      !isWaiting.value ||
      !!pickedProfile.value ||
      offeredProfiles.value.length < 2 ||
      quotas.value.length > 0
  )
  const reset = () => {
    picked.value = null
    startWaiting()
  }

  return { offeredProfiles, profileDir, skippedDefault, isSettled, reset }
}
