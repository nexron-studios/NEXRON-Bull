import type { AccountQuotaProps, ProfileProps, QuotaWindow } from '@/types/agentd.type'
import { orderedAccountsOf } from '@/utils/limitPolicy'
import { leftPercentOf } from '@/utils/percent'

/** What the choice of the start account depends on besides the accounts themselves. */
export interface StartContext {
  /** The answers of the machine the chat starts on */
  quotas: AccountQuotaProps[]
  /** Labels in the order a full chat moves (settings › Limits) */
  order: string[]
  /** The labels the folder's rule names; `null` without a rule */
  allowed: string[] | null
  /** The model picked for the chat, an alias or a full name: its own week counts as well */
  model: string
  now: number
}

/** Shown as "0 % left", and not reset since: old numbers stay while an account does not answer. */
const isUsedUp = (window: QuotaWindow, now: number): boolean =>
  Math.round(leftPercentOf(window.used_percent)) === 0 &&
  !(window.resets_at && Date.parse(window.resets_at) <= now)

const stopsModel = ({ key }: QuotaWindow, model: string): boolean => {
  switch (key) {
    case 'five_hour':
    case 'seven_day':
      return true
    case 'seven_day_opus':
      return model.includes('opus')
    case 'seven_day_sonnet':
      return model.includes('sonnet')
    default: {
      // A window newer than Bull says nothing about this chat.
      const unhandled: never = key
      return unhandled
    }
  }
}

/** An account without numbers is not empty, only unknown. */
const isEmpty = (quota: AccountQuotaProps, { model, now }: StartContext): boolean =>
  quota.windows.some((window) => stopsModel(window, model) && isUsedUp(window, now))

/**
 * The account a new chat starts on: the machine's default, or while that one is empty the first
 * other login with room. An expired login renews when Claude starts, so it comes after the ones
 * that answer. With no room anywhere the default stays.
 */
export const startProfileOf = (
  preferred: ProfileProps | null,
  offered: ProfileProps[],
  context: StartContext
): ProfileProps | null => {
  const quotaOf = (profile: ProfileProps) =>
    context.quotas.find((quota) => quota.profile === profile.dir)
  const preferredQuota = preferred && quotaOf(preferred)
  if (!preferredQuota || !isEmpty(preferredQuota, context)) return preferred

  const withRoom = orderedAccountsOf(offered, context.order).filter((profile) => {
    const quota = quotaOf(profile)
    // The same login shares the empty quota, whatever its older numbers say.
    const isSameLogin = profile.email !== null && profile.email === preferred.email
    const isAllowed = context.allowed?.includes(profile.label) ?? true
    if (!quota?.windows.length || isSameLogin || !isAllowed) return false
    const isLoggedOut = quota.problem === 'no_login' || quota.problem === 'logged_out'
    return !isLoggedOut && !isEmpty(quota, context)
  })
  return (
    withRoom.find((profile) => quotaOf(profile)?.problem !== 'expired') ?? withRoom[0] ?? preferred
  )
}
