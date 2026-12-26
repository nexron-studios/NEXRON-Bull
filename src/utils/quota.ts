import type {
  AccountQuotaProps,
  QuotaProblem,
  QuotaSource,
  QuotaWindow,
  QuotaWindowKey
} from '@/types/agentd.type'
import { fnv1aOf } from '@/utils/hash'
import { leftPercentOf } from '@/utils/percent'

/** An account's quota and the machine that answered for it; `null` is this computer. */
export interface MachineQuota extends AccountQuotaProps {
  machine: string | null
}

export const meterLevelList = ['normal', 'high', 'full'] as const
export type MeterLevel = (typeof meterLevelList)[number]

export const sidebarWindowKeyList = [
  'five_hour',
  'seven_day',
  'seven_day_fable'
] as const satisfies readonly QuotaWindowKey[]
export type SidebarWindowKey = (typeof sidebarWindowKeyList)[number]

const HIGH_PERCENT = 80
const FULL_PERCENT = 95
const MS_PER_MINUTE = 60_000
const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24
/**
 * TokenScope asks Anthropic every 60 s and now and then gets a 429. Its numbers stay good for a
 * few minutes; only when they are this old is its last failure worth a warning.
 */
const SCOPE_PROBLEM_GRACE_MS = 5 * MS_PER_MINUTE
/** Failures TokenScope gets past on its own; a login problem is shown at once. */
const PASSING_SCOPE_PROBLEMS: readonly QuotaProblem[] = ['rate_limited', 'unreachable', 'stale']

export interface ResetIn {
  days: number
  hours: number
  minutes: number
}

const hasNumbers = (account: AccountQuotaProps): boolean => account.windows.length > 0

/**
 * Only the profiles Bull offers. Filtered before `mergeQuotas`, so a login shared by a removed
 * and an offered profile stays listed under the offered one.
 */
export const offeredAnswersOf = (
  answers: { machine: string | null; accounts: AccountQuotaProps[] }[],
  isOffered: (machine: string | null, dir: string) => boolean
): { machine: string | null; accounts: AccountQuotaProps[] }[] =>
  answers.map(({ machine, accounts }) => ({
    machine,
    accounts: accounts.filter((account) => isOffered(machine, account.profile))
  }))

const profileKeyOf = (account: AccountQuotaProps, machine: string | null): string =>
  `${machine ?? ''}\u0000${account.profile}`

/** Two profiles (or two machines) logged into the same email share one quota. */
const loginKeyOf = (account: AccountQuotaProps, machine: string | null): string =>
  account.email ?? profileKeyOf(account, machine)

/**
 * One entry per Claude account across machines. Two profiles (or two machines) logged into the
 * same email share one quota; the first with numbers wins, this computer first.
 */
export const mergeQuotas = (
  answers: { machine: string | null; accounts: AccountQuotaProps[] }[]
): MachineQuota[] => {
  const byKey = new Map<string, MachineQuota>()
  for (const { machine, accounts } of answers) {
    for (const account of accounts) {
      const key = loginKeyOf(account, machine)
      const known = byKey.get(key)
      if (known && (hasNumbers(known) || !hasNumbers(account))) continue
      byKey.set(key, { ...account, machine })
    }
  }
  return [...byKey.values()]
}

/** A profile on one machine, as a chat names its account. */
export interface QuotaMember {
  machine: string | null
  label: string
}

/** One Claude account with every profile logged into it, on any machine. */
export interface LoginQuota extends MachineQuota {
  members: QuotaMember[]
  /** The members' profile names, each once: `default · work` */
  names: string
}

const NAME_SEPARATOR = ' · '

/**
 * `mergeQuotas`, plus the profiles each account stands for. Two profiles on one login are one
 * account with one quota, so they share a line that names both instead of two identical lines.
 */
export const loginQuotasOf = (
  answers: { machine: string | null; accounts: AccountQuotaProps[] }[]
): LoginQuota[] =>
  mergeQuotas(answers).map((quota) => {
    const key = loginKeyOf(quota, quota.machine)
    const members = answers.flatMap(({ machine, accounts }) =>
      accounts
        .filter((account) => loginKeyOf(account, machine) === key)
        .map((account) => ({ machine, label: account.label }))
    )
    const names = [...new Set(members.map((member) => member.label))].join(NAME_SEPARATOR)
    return { ...quota, members, names }
  })

/** The quota of the profile a tab runs on; `null` profile is the default `~/.claude`. */
export const quotaOfProfile = (
  quotas: MachineQuota[],
  machine: string | null,
  profile: string | null
): MachineQuota | null =>
  quotas.find(
    (quota) =>
      quota.machine === machine &&
      (profile === null ? quota.label === 'default' : quota.profile === profile)
  ) ?? null

export const windowOf = (account: AccountQuotaProps, key: QuotaWindowKey): QuotaWindow | null =>
  account.windows.find((window) => window.key === key) ?? null

/**
 * The plan has no 5-hour limit (Ultra): agentd passes the week alone only when Anthropic sent
 * `five_hour: null`, and drops any other answer without both windows.
 */
export const hasNoFiveHourLimit = (account: AccountQuotaProps): boolean =>
  windowOf(account, 'seven_day') !== null && windowOf(account, 'five_hour') === null

/**
 * The windows the sidebar shows per account: the 5 hours unless the plan has no such limit, the
 * week, and Fable's own week where the plan has one.
 */
export const sidebarWindowKeysOf = (account: AccountQuotaProps): SidebarWindowKey[] =>
  sidebarWindowKeyList.filter((key) => {
    switch (key) {
      case 'five_hour':
        return !hasNoFiveHourLimit(account)
      case 'seven_day':
        return true
      case 'seven_day_fable':
        return windowOf(account, key) !== null
      default:
        throw new Error(`Unhandled sidebar window: ${key satisfies never}`)
    }
  })

/** How a meter looks at each level: brand while there is room, then warning, then critical. */
export const METER_LEVEL_CLASS: Record<MeterLevel, { fill: string; stroke: string; text: string }> =
  {
    normal: { fill: 'bg-brand', stroke: 'stroke-brand', text: 'text-muted-foreground' },
    high: { fill: 'bg-warning', stroke: 'stroke-warning', text: 'text-warning' },
    full: { fill: 'bg-critical', stroke: 'stroke-critical', text: 'text-critical' }
  }

export const meterLevelOf = (percent: number): MeterLevel => {
  if (percent >= FULL_PERCENT) return 'full'
  if (percent >= HIGH_PERCENT) return 'high'
  return 'normal'
}

/** Time left until `resetsAt`; `null` without a time or once it has passed. */
export const resetInOf = (resetsAt: string | null, now: number): ResetIn | null => {
  if (!resetsAt) return null
  const left = Date.parse(resetsAt) - now
  if (!Number.isFinite(left) || left <= 0) return null
  const totalMinutes = Math.ceil(left / MS_PER_MINUTE)
  return {
    days: Math.floor(totalMinutes / (MINUTES_PER_HOUR * HOURS_PER_DAY)),
    hours: Math.floor(totalMinutes / MINUTES_PER_HOUR) % HOURS_PER_DAY,
    minutes: totalMinutes % MINUTES_PER_HOUR
  }
}

/** The problem worth showing: a passing TokenScope failure over fresh numbers is none. */
export const shownProblemOf = (account: AccountQuotaProps, now: number): QuotaProblem | null => {
  const { problem, source, fetched_ms } = account
  if (!problem) return null
  const isPassing = source === 'tokenscope' && PASSING_SCOPE_PROBLEMS.includes(problem)
  return isPassing && now - fetched_ms < SCOPE_PROBLEM_GRACE_MS ? null : problem
}

/**
 * The i18n key of a quota problem. From TokenScope it is TokenScope's report, not agentd's own
 * request, so the text says so and promises no retry time.
 */
export const problemKeyOf = (problem: QuotaProblem, source?: QuotaSource): string =>
  source === 'tokenscope' ? `usage.scope_problems.${problem}` : `usage.problems.${problem}`

/** `max` → `Max`; the plan names are product names and stay untranslated. */
export const planLabelOf = (plan: string | null): string | null =>
  plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : null

/**
 * Pill tones of the plans (`--plan-*` in tokens.css). A plan without its own, like free or one
 * newer than Bull, is neutral and still shows its name.
 */
export const planToneList = ['pro', 'max', 'ultra', 'neutral'] as const
export type PlanTone = (typeof planToneList)[number]

const TIERED_PLANS: readonly PlanTone[] = ['pro', 'max', 'ultra']

export const planToneOf = (plan: string): PlanTone =>
  TIERED_PLANS.find((tone) => tone === plan.toLowerCase()) ?? 'neutral'

/** Dot colours of the accounts (`--account-*` in tokens.css); more accounts share them in turn. */
export const accountToneList = ['a', 'b', 'c', 'd'] as const
export type AccountTone = (typeof accountToneList)[number]

export const ACCOUNT_TONE_CLASS: Record<AccountTone, string> = {
  a: 'bg-account-a',
  b: 'bg-account-b',
  c: 'bg-account-c',
  d: 'bg-account-d'
}

/**
 * Who an account is: its login email when known, so two profiles or machines on one login are one
 * account; else the profile on its machine, so `default` here and `default` on a server differ.
 */
export const accountKeyOf = (account: {
  email: string | null
  machine: string | null
  profile: string
}): string => account.email ?? `${account.machine ?? ''}:${account.profile}`

/**
 * The colour of an account's dot, from its key alone: the same in every view, on every machine and
 * whichever quota answers have arrived. Five or more accounts share colours.
 */
export const accountToneOf = (accountKey: string): AccountTone =>
  accountToneList[fnv1aOf(accountKey) % accountToneList.length]

/**
 * What is left of the 5-hour window, 0…100, or of the week for a plan without a 5-hour limit;
 * `null` without numbers for it.
 */
export const freePercentOf = (account: AccountQuotaProps): number | null => {
  const window = windowOf(account, hasNoFiveHourLimit(account) ? 'seven_day' : 'five_hour')
  return window ? Math.round(leftPercentOf(window.used_percent)) : null
}
