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
    case 'seven_day_fable':
      return model.includes('fable')
    default:
      // A window from an agentd newer than this app says nothing about this chat.
      key satisfies never
      return false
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
  const problemOf = (profile: ProfileProps) =>
    context.quotas.find((quota) => quota.profile === profile.dir)?.problem
  // Two profiles on one login share its quota, but only one of them may have fresh numbers.
  const quotaOf = (profile: ProfileProps) =>
    context.quotas
      .filter(
        ({ profile: dir, email }) =>
          dir === profile.dir || (email !== null && email === profile.email)
      )
      .sort((a, b) => b.fetched_ms - a.fetched_ms)[0]
  const preferredQuota = preferred && quotaOf(preferred)
  if (!preferredQuota || !isEmpty(preferredQuota, context)) return preferred

  const withRoom = orderedAccountsOf(offered, context.order).filter((profile) => {
    const quota = quotaOf(profile)
    // The same login shares the empty quota, whatever its older numbers say.
    const isSameLogin = profile.email !== null && profile.email === preferred.email
    const isAllowed = context.allowed?.includes(profile.label) ?? true
    if (!quota?.windows.length || isSameLogin || !isAllowed) return false
    const problem = problemOf(profile)
    return problem !== 'no_login' && problem !== 'logged_out' && !isEmpty(quota, context)
  })
  return withRoom.find((profile) => problemOf(profile) !== 'expired') ?? withRoom[0] ?? preferred
}
