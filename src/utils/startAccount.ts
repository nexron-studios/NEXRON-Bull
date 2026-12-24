import type { AccountQuotaProps, ProfileProps } from '@/types/agentd.type'
import { orderedAccountsOf } from '@/utils/limitPolicy'
import { leftPercentOf } from '@/utils/percent'
import { windowOf } from '@/utils/quota'

/** The windows that stop every chat; a model's own week leaves the other models running. */
const MAIN_WINDOWS = ['five_hour', 'seven_day'] as const

/** Shown as "0 % left" in one of the main windows; an account without numbers is not empty. */
const isEmpty = (quota: AccountQuotaProps): boolean =>
  MAIN_WINDOWS.some((key) => {
    const window = windowOf(quota, key)
    return window !== null && Math.round(leftPercentOf(window.used_percent)) === 0
  })

const LOGIN_PROBLEMS: readonly AccountQuotaProps['problem'][] = [
  'no_login',
  'logged_out',
  'expired'
]

/** Known numbers with room left, on a login that works: only then is switching there a gain. */
const hasRoom = (quota: AccountQuotaProps): boolean =>
  quota.windows.length > 0 && !LOGIN_PROBLEMS.includes(quota.problem) && !isEmpty(quota)

/**
 * The account a new chat starts on: the machine's default, or while that one is empty the first
 * with room, in the order a full chat moves (settings › Limits). With no room anywhere the
 * default stays. `quotas` are the answers of the same machine; `allowed` are the labels the
 * folder's rule names, `null` without a rule.
 */
export const startProfileOf = (
  preferred: ProfileProps | null,
  offered: ProfileProps[],
  quotas: AccountQuotaProps[],
  order: string[],
  allowed: string[] | null
): ProfileProps | null => {
  const quotaOf = (profile: ProfileProps) => quotas.find((quota) => quota.profile === profile.dir)
  const preferredQuota = preferred && quotaOf(preferred)
  if (!preferredQuota || !isEmpty(preferredQuota)) return preferred

  const withRoom = orderedAccountsOf(offered, order).find((profile) => {
    const quota = quotaOf(profile)
    return quota && hasRoom(quota) && (allowed?.includes(profile.label) ?? true)
  })
  return withRoom ?? preferred
}
