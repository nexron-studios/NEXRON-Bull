<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AccountDot from '@/components/account/AccountDot.vue'
import { Skeleton } from '@/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import SessionQueuePopover from '@/components/session/SessionQueuePopover.vue'
import UsageQuotaBar from '@/components/usage/UsageQuotaBar.vue'
import { useMinuteClock } from '@/composables/useClock'
import { useQuota } from '@/composables/useQuota'
import { useResetText } from '@/composables/useResetText'
import { useUsageFormat } from '@/composables/useUsageFormat'
import { useChatStore } from '@/stores/chat'
import { waitingTabsOf } from '@/utils/limits'
import { leftPercentOf } from '@/utils/percent'
import {
  METER_LEVEL_CLASS,
  accountKeyOf,
  meterLevelOf,
  problemKeyOf,
  sidebarWindowKeysOf,
  windowOf,
  type LoginQuota,
  type SidebarWindowKey
} from '@/utils/quota'

// Bottom of the sidebar (Figma "10 · Fassung 5"): per account a line with its name, below it the
// 5 hours and the week side by side, each with its reset underneath. A plan without a 5-hour limit
// (Ultra) leaves that one out, and Fable's own week takes the place (Jonas, 26.12.2026).
// Two profiles on one email are one account with one quota: one line naming both
// ("default · work"), not two identical lines.
// Switching happens per chat, so there is no account switch here.

const { t } = useI18n()
const format = useUsageFormat()
const now = useMinuteClock()
const resetTextOf = useResetText()
const { accounts, isPending } = useQuota()
const chat = useChatStore()

/** Per window its short label and the full name for screen readers. */
const METER_TEXT_KEYS: Record<SidebarWindowKey, { label: string; name: string }> = {
  five_hour: { label: 'sidebar.quota_five_hour', name: 'sidebar.quota_line' },
  seven_day: { label: 'sidebar.quota_week', name: 'sidebar.quota_week_line' },
  seven_day_fable: { label: 'sidebar.quota_fable', name: 'sidebar.quota_fable_line' }
}

const meterOf = (account: LoginQuota, key: SidebarWindowKey, at: number) => {
  const window = windowOf(account, key)
  const used = window?.used_percent ?? null
  const level = meterLevelOf(used ?? 0)
  // Fable stands out a little, by stronger text only: the bar keeps the colours of the level.
  const isFable = key === 'seven_day_fable'
  return {
    key,
    label: t(METER_TEXT_KEYS[key].label),
    name: t(METER_TEXT_KEYS[key].name, { account: account.names }),
    reset: window && resetTextOf(window.resets_at, at),
    used,
    text: used === null ? t('sidebar.quota_none') : format.value.usedPercent(leftPercentOf(used)),
    labelClass: isFable ? 'text-foreground' : 'text-muted-foreground',
    textClass: isFable && level === 'normal' ? 'text-foreground' : METER_LEVEL_CLASS[level].text
  }
}

// An account without numbers (rate limited, logged out) keeps its line; the tooltip says why.
const rows = computed(() =>
  accounts.value.map((account) => {
    const at = now.value.getTime()
    return {
      key: `${account.machine ?? ''}:${account.profile}`,
      label: account.names,
      accountKey: accountKeyOf(account),
      waiting: account.members.flatMap((member) =>
        waitingTabsOf(chat.tabs, member.machine, member.label)
      ),
      details: account.windows.length
        ? null
        : account.problem && t(problemKeyOf(account.problem, account.source)),
      meters: sidebarWindowKeysOf(account).map((key) => meterOf(account, key, at))
    }
  })
)
</script>

<template>
  <section
    v-if="rows.length || isPending"
    class="shrink-0 border-t border-border px-4 py-3"
    :aria-label="t('sidebar.quota_label')"
  >
    <ul v-if="rows.length" class="flex flex-col gap-2.5">
      <li v-for="row in rows" :key="row.key">
        <Tooltip>
          <TooltipTrigger as-child>
            <div
              :tabindex="row.details ? 0 : undefined"
              class="flex flex-col gap-1 rounded-sm text-meta outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span class="flex items-center gap-2">
                <AccountDot :account-key="row.accountKey" />
                <span class="min-w-0 flex-1 truncate text-subtle">{{ row.label }}</span>
                <SessionQueuePopover
                  v-if="row.waiting.length"
                  :tabs="row.waiting"
                  :account="row.label"
                />
              </span>
              <span class="grid grid-cols-2 items-start gap-x-3 gap-y-1">
                <span
                  v-for="meter in row.meters"
                  :key="meter.key"
                  class="flex min-w-0 flex-col gap-0.5 last:odd:col-span-2"
                >
                  <span class="flex min-w-0 items-center gap-1.5">
                    <span class="shrink-0" :class="meter.labelClass">{{ meter.label }}</span>
                    <UsageQuotaBar
                      v-if="meter.used !== null"
                      :label="meter.name"
                      :used-percent="meter.used"
                      class="min-w-4 flex-1"
                    />
                    <span
                      v-else
                      class="h-1.5 min-w-4 flex-1 rounded-full bg-muted"
                      aria-hidden="true"
                    />
                    <span class="w-8 shrink-0 text-right tabular-nums" :class="meter.textClass">
                      {{ meter.text }}
                    </span>
                  </span>
                  <span v-if="meter.reset" class="truncate text-muted-foreground tabular-nums">
                    {{ meter.reset }}
                  </span>
                </span>
              </span>
            </div>
          </TooltipTrigger>
          <TooltipContent v-if="row.details" side="right">{{ row.details }}</TooltipContent>
        </Tooltip>
      </li>
    </ul>
    <div v-else class="flex flex-col gap-2" aria-busy="true">
      <Skeleton v-for="n in 2" :key="n" class="h-9 w-full" />
      <span class="sr-only">{{ t('sidebar.quota_loading') }}</span>
    </div>
  </section>
</template>
