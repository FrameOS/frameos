import { MakeLogicType, actions, afterMount, beforeUnmount, kea, listeners, path, reducers, selectors } from 'kea'
import { loaders } from 'kea-loaders'

import { apiFetch } from '../../../utils/apiFetch'
import { confirmDialog } from '../../../utils/confirmDialogLogic'
import { showErrorMessage } from '../../../utils/workingMessage'
import { apiCall, describeHttpError, readJsonPayload } from './api'
import { dollars } from './format'

// The Usage page: the storage and frame quotas (GET /api/account/usage, the
// same accountUsage() the quota refusals read) and the AI usage with its off
// switch (GET / PUT /api/account/ai). Micro-dollar amounts arrive as decimal
// strings — JSON's number would round a bigint — and stay strings here.

export interface UsageBucket {
  bytes: number
  max_bytes: number
}

export interface AccountUsage {
  ai: {
    billable_micros: string
    daily_cap_allowance?: string
    daily_cap_micros: string
    enabled: boolean
    metering_mode: string
    month_micros: string
    monthly_cap_micros?: string
    own_key_only: boolean
    previous_month_micros: string
    today_micros: string
    turns_this_month: number
  }
  backups: UsageBucket
  frames: { count: number; max_count: number }
  cloud_rendered_frames?: { count: number; max_count: number; min_interval_seconds: number }
  frame_logs: UsageBucket
  photos: UsageBucket
  plan: { code: string; name: string; price_micros: string; subscribed: boolean }
  scenes: {
    private_bytes: number
    private_max_bytes: number
    public_bytes: number
  }
  /** Photos, private scenes, backups and frame logs against the plan's one number. */
  storage: UsageBucket
}

export interface AiUsageSurface {
  credential_source: string
  micros: string
  surface: string | null
  turns: number
}

export interface AiUsageMonth {
  micros: string
  own_key_only: boolean
  surfaces: AiUsageSurface[]
  turns: number
}

export interface AiTurn {
  credited: boolean
  micros: string
  model: string
  occurred_at: string
  own_key: boolean
  surface: string | null
}

export interface AiBalanceLine {
  amount_micros: string
  description: string
  direction: 'credit' | 'debit'
  id: string
  occurred_at: string
}

export interface AiUsage {
  cap: {
    allowance: 'shared' | 'billable'
    daily_micros: string
    month_micros: string
    month_resets_at: string
    /** "0": no monthly line. */
    monthly_micros: string
    resets_at: string
    today_micros: string
  }
  balance: { receivable_micros: string; recent_lines?: AiBalanceLine[] }
  /** Absent from a server older than paid AI use. */
  credit?: AiCredit
  enabled: boolean
  metering_mode: string
  months: { current: AiUsageMonth; previous: AiUsageMonth }
  plan: { cancel_at: string | null; code: string; name: string; next_plan_code: string | null; price_micros: string }
  turns: AiTurn[]
}

/** AI past the free allowance: on credit, or from a balance paid in advance. */
export interface AiCredit {
  balance_micros: string
  daily_limit_micros: string
  enabled: boolean
  monthly_limit_micros: string
  /** On sale to this account here. */
  offered: boolean
  owed_micros: string
  owed_today_micros: string
  plan: 'active' | 'none' | 'past_due'
  renews_at: string | null
  top_up_dollars: number[]
  unpaid_invoice: boolean
}

export type TopUpOutcome = 'active' | 'failed' | 'pending'

/** Which of the credit's buttons is at work: an amount is that top-up's. */
export type CreditBusy = 'credit' | 'return' | number

/** Whole cents of an amount, never rounded up: a balance is not overstated. */
export function wholeCents(micros: string): bigint {
  return (BigInt(micros || '0') / 10_000n) * 10_000n
}

/** How often a balance still being settled is asked for again. */
const topUpCheckMs = 5000
const topUpChecks = 24

function readTopUpOutcome(): TopUpOutcome | null {
  if (typeof window === 'undefined') {
    return null
  }
  const url = new URL(window.location.href)
  const value = url.searchParams.get('topup')
  if (value === null) {
    return null
  }
  // Read once: a reload should not thank them twice.
  url.searchParams.delete('topup')
  window.history.replaceState(window.history.state, '', url.toString())
  return value === 'active' || value === 'failed' || value === 'pending' ? value : null
}

async function describeFailure(response: Response): Promise<string> {
  const detail = (await readJsonPayload(response))?.detail
  return typeof detail === 'string' && detail ? detail : describeHttpError(response.status)
}

/** The account's books as the page shows them: what is owed and the latest lines. */
export interface AccountStatement {
  lines: AiBalanceLine[]
  /** Positive: owed. Negative: a credit in the account's favour. */
  owedMicros: string
}

export interface UsageAccount {
  created_at: string
  email: string
  id: string
  is_superadmin: boolean
  name: string | null
}

export interface UsageResponse {
  /** The signed-in account (the home page's greeting). */
  account?: UsageAccount | undefined
  /** Where to ask for more; null when the deployment has no support address. */
  support_email: string | null
  usage: AccountUsage
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface usageLogicValues {
  ai: AiUsage | null
  aiLoading: boolean
  contactEmail: string | null
  creditBusy: CreditBusy | null
  statement: AccountStatement | null
  togglingAi: boolean
  topUpChecksLeft: number
  topUpOutcome: TopUpOutcome | null
  usage: AccountUsage | null
  usageLoading: boolean
  usageResponse: UsageResponse | null
  usageResponseLoading: boolean
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface usageLogicActions {
  creditActionFinished: () => {
    value: true
  }
  loadAi: () => any
  loadAiFailure: (
    error: string,
    errorObject?: any
  ) => {
    error: string
    errorObject?: any
  }
  loadAiSuccess: (
    ai: AiUsage,
    payload?: any
  ) => {
    ai: AiUsage
    payload?: any
  }
  loadUsage: () => any
  loadUsageFailure: (
    error: string,
    errorObject?: any
  ) => {
    error: string
    errorObject?: any
  }
  loadUsageSuccess: (
    usageResponse: {
      account: UsageAccount | undefined
      support_email: string | null
      usage: AccountUsage
    } | null,
    payload?: any
  ) => {
    usageResponse: {
      account: UsageAccount | undefined
      support_email: string | null
      usage: AccountUsage
    } | null
    payload?: any
  }
  returnBalance: () => {
    value: true
  }
  setAiEnabled: (enabled: boolean) => {
    enabled: boolean
  }
  setCreditEnabled: (enabled: boolean) => {
    enabled: boolean
  }
  setTopUpOutcome: (outcome: TopUpOutcome) => {
    outcome: TopUpOutcome
  }
  startTopUp: (amount: number) => {
    amount: number
  }
  toggleAiFinished: () => {
    value: true
  }
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface usageLogicMeta {
  __keaTypeGenInternalSelectorTypes: {
    usage: (usageResponse: UsageResponse | null) => AccountUsage | null
    contactEmail: (usageResponse: UsageResponse | null) => string | null
    usageLoading: (usageResponseLoading: boolean) => boolean
    statement: (ai: AiUsage | null) => AccountStatement | null
  }
}

export type usageLogicType = MakeLogicType<usageLogicValues, usageLogicActions, Record<string, any>> & usageLogicMeta

export const usageLogic = kea<usageLogicType>([
  path(['src', 'scenes', 'settings', 'account', 'usageLogic']),
  actions({
    setAiEnabled: (enabled: boolean) => ({ enabled }),
    toggleAiFinished: true,
    setCreditEnabled: (enabled: boolean) => ({ enabled }),
    startTopUp: (amount: number) => ({ amount }),
    returnBalance: true,
    creditActionFinished: true,
    setTopUpOutcome: (outcome: TopUpOutcome) => ({ outcome }),
  }),
  loaders(() => ({
    usageResponse: [
      null as UsageResponse | null,
      {
        loadUsage: async () => {
          const response = await apiFetch('/api/account/usage')
          if (!response.ok) {
            throw new Error('Failed to load the account usage')
          }
          const payload = (await response.json()) as {
            account?: UsageAccount
            usage?: AccountUsage
            support_email?: string | null
          }
          if (!payload.usage) {
            return null
          }
          return { account: payload.account, support_email: payload.support_email ?? null, usage: payload.usage }
        },
      },
    ],
    ai: [
      null as AiUsage | null,
      {
        loadAi: async () => {
          const response = await apiFetch('/api/account/ai')
          if (!response.ok) {
            throw new Error('Failed to load the AI usage')
          }
          return (await response.json()) as AiUsage
        },
      },
    ],
  })),
  reducers({
    togglingAi: [
      false,
      {
        setAiEnabled: () => true,
        toggleAiFinished: () => false,
      },
    ],
    creditBusy: [
      null as CreditBusy | null,
      {
        setCreditEnabled: () => 'credit',
        startTopUp: (_, { amount }) => amount,
        returnBalance: () => 'return',
        creditActionFinished: () => null,
      },
    ],
    topUpOutcome: [
      null as TopUpOutcome | null,
      {
        setTopUpOutcome: (_, { outcome }) => outcome,
      },
    ],
    topUpChecksLeft: [
      0,
      {
        setTopUpOutcome: (_, { outcome }) => (outcome === 'pending' ? topUpChecks : 0),
        loadAiSuccess: (state) => Math.max(0, state - 1),
      },
    ],
  }),
  selectors({
    usage: [
      (s) => [s.usageResponse],
      (usageResponse: UsageResponse | null): AccountUsage | null => usageResponse?.usage ?? null,
    ],
    contactEmail: [
      (s) => [s.usageResponse],
      (usageResponse: UsageResponse | null): string | null => usageResponse?.support_email ?? null,
    ],
    usageLoading: [(s) => [s.usageResponseLoading], (usageResponseLoading: boolean): boolean => usageResponseLoading],
    // Shown only when there is something on the books: an account that
    // never bought anything and owes nothing has no statement to read.
    statement: [
      (s) => [s.ai],
      (ai: AiUsage | null): AccountStatement | null => {
        const lines = ai?.balance.recent_lines ?? []
        const owedMicros = ai?.balance.receivable_micros || '0'
        return lines.length > 0 || BigInt(owedMicros) !== 0n ? { lines, owedMicros } : null
      },
    ],
  }),
  listeners(({ actions, values, cache }) => ({
    setCreditEnabled: async ({ enabled }) => {
      try {
        const credit = values.ai?.credit
        const confirmed = await confirmDialog(
          enabled
            ? {
                title: 'Turn AI credit on?',
                message: `AI past your free allowance and your balance is then charged to your card: with each renewal of your plan, or the day the plan ends if you cancel it. It stops at ${dollars(
                  credit?.daily_limit_micros ?? '0'
                )} a day and ${dollars(credit?.monthly_limit_micros ?? '0')} unpaid. You can turn it off at any time.`,
                confirmLabel: 'Turn on and pay as I go',
              }
            : {
                title: 'Turn AI credit off?',
                message:
                  'AI then stops at your free allowance and your balance. What you have used on credit is still charged with your plan.',
                confirmLabel: 'Turn AI credit off',
              }
        )
        if (!confirmed) {
          return
        }
        const response = await apiCall('/api/account/ai/credit', 'PUT', { enabled })
        if (!response.ok) {
          showErrorMessage(await describeFailure(response))
          return
        }
        actions.loadAi()
      } finally {
        actions.creditActionFinished()
      }
    },
    startTopUp: async ({ amount }) => {
      const response = await apiCall('/api/account/ai/credit/checkout', 'POST', { dollars: amount })
      const url = response.ok ? (await readJsonPayload(response))?.checkout_url : undefined
      if (typeof url === 'string' && url) {
        // Stays busy: the page is leaving for checkout.
        window.location.assign(url)
        return
      }
      showErrorMessage(response.ok ? describeHttpError(502) : await describeFailure(response))
      actions.creditActionFinished()
    },
    returnBalance: async () => {
      try {
        const confirmed = await confirmDialog({
          title: 'Return your balance?',
          message: `${dollars(
            wholeCents(values.ai?.credit?.balance_micros ?? '0')
          )} and the VAT paid on it go back to the card you paid with. Stripe's fee goes back too within 14 days of a payment, and is kept after that.`,
          confirmLabel: 'Return my balance',
        })
        if (!confirmed) {
          return
        }
        const response = await apiCall('/api/account/ai/credit/refund', 'POST')
        if (!response.ok) {
          showErrorMessage(await describeFailure(response))
        }
        actions.loadAi()
      } finally {
        actions.creditActionFinished()
      }
    },
    loadAiSuccess: () => {
      if (values.topUpOutcome !== 'pending') {
        return
      }
      if (BigInt(values.ai?.credit?.balance_micros || '0') > 0n) {
        actions.setTopUpOutcome('active')
      } else if (values.topUpChecksLeft > 0) {
        cache.topUpTimer = window.setTimeout(() => actions.loadAi(), topUpCheckMs)
      }
    },
    setAiEnabled: async ({ enabled }) => {
      try {
        if (!enabled) {
          const confirmed = await confirmDialog({
            title: 'Turn AI features off?',
            message:
              'Scene chat and the app-code assistant will stop working for this account, and nothing you do can incur AI cost. You can turn them back on at any time.',
            confirmLabel: 'Turn AI off',
            danger: true,
          })
          if (!confirmed) {
            return
          }
        }
        const response = await apiCall('/api/account/ai', 'PUT', { enabled })
        if (!response.ok) {
          showErrorMessage("That didn't work. Try again in a moment.")
          return
        }
        actions.loadAi()
        actions.loadUsage()
      } finally {
        actions.toggleAiFinished()
      }
    },
  })),
  afterMount(({ actions }) => {
    const outcome = readTopUpOutcome()
    if (outcome) {
      actions.setTopUpOutcome(outcome)
    }
    actions.loadUsage()
    actions.loadAi()
  }),
  beforeUnmount(({ cache }) => {
    window.clearTimeout(cache.topUpTimer)
  }),
])
