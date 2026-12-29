import {
  MakeLogicType,
  actions,
  afterMount,
  beforeUnmount,
  connect,
  kea,
  listeners,
  path,
  reducers,
  selectors,
} from 'kea'
import { loaders } from 'kea-loaders'

import { apiFetch } from '../../../utils/apiFetch'
import { confirmDialog } from '../../../utils/confirmDialogLogic'
import { showErrorMessage } from '../../../utils/workingMessage'
import { apiCall, describeHttpError, readJsonPayload } from './api'
import { formatDate } from './format'
import { usageLogic } from './usageLogic'

// The Usage page's plan: the plan the account is on and what can be done
// with it (cancel, keep, the card and billing details at Stripe, withdrawing
// from the contract in its first 14 days), its
// invoices (GET /api/account/plan/invoices), and the plan cards: Free,
// Private and Business from GET /api/account/plan (the cloud's
// plan-catalog.ts), where each card's price slider sits, and what its
// button does. A plan that can be bought goes to the payment provider's
// checkout; the others are activated by support, so their button writes to
// the support address.

export interface PlanStopLimits {
  backup_bytes: number
  cloud_rendered_frames: number
  frame_log_bytes: number
  frames: number
  people: number
  photo_bytes: number
  private_scene_bytes: number
}

export interface PlanStop {
  code: string
  current: boolean
  features: string[]
  limits: PlanStopLimits
  /** The features above that are not built yet. */
  planned_features?: string[]
  price_micros: string
  /** This account can take it at checkout. */
  purchasable?: boolean
}

export interface PlanGroup {
  available: boolean
  key: string
  name: string
  stops: PlanStop[]
}

export interface PlanCatalog {
  groups: PlanGroup[]
  /** Limit rows that count something not built yet. */
  planned_limits?: string[]
}

/** The payment provider's subscription for the account. */
export interface PlanSubscription {
  /** Set when a cancellation is scheduled: the plan ends here. */
  cancel_at: string | null
  /** The last charge failed and the provider is retrying the card. */
  past_due: boolean
  plan_code: string | null
  renews_at: string | null
  status: string
}

export interface PlanBilling {
  checkout: boolean
  /** The provider's billing page (invoices, the card) can be opened. */
  manage: boolean
  mode: 'live' | 'test' | null
  /** Prices are before tax, which checkout adds for the buyer's country. */
  prices_exclude_tax?: boolean
  subscription: PlanSubscription | null
  /** What follows a price before tax ("+ VAT"), for where the visitor seems to be. */
  tax_label?: 'VAT' | 'tax' | null
}

/** One of the account's invoices, as Stripe holds it, with what was refunded on it. */
export interface AccountInvoice {
  /** Still to pay, tax included. */
  amount_due_micros: string
  created_at: string
  currency: string
  id: string
  number: string | null
  pdf_url: string | null
  refunded_micros: string
  status: 'due' | 'not_paid' | 'paid' | 'partly_refunded' | 'refunded'
  tax_micros: string
  total_micros: string
  /** Stripe's page for the invoice, where an open one is paid. */
  url: string | null
}

/** A plan by its card's name ("Private") and price. */
export interface NamedPlan {
  code: string
  name: string
  priceMicros: string
}

/** Where the cards send someone who wants the long version. */
export interface PlanLinks {
  /** The public price list, with the reasoning behind it. */
  pricing: string
  refunds: string
  /** Absent from an older server. */
  terms?: string
}

/**
 * The right to withdraw from the contract for the paid plan, in its first 14
 * days (the cloud's plan-withdrawal.ts). Present while the withdrawal
 * function takes a statement, and afterwards once one was made.
 */
export interface PlanWithdrawal {
  /** Where the acknowledgement goes, or went. */
  email: string | null
  /** The name to confirm (the account's display name), or the one submitted. */
  name: string
  submitted_at: string | null
  until: string
}

export interface PlanResponse {
  billing: PlanBilling | null
  cancel_at: string | null
  catalog: PlanCatalog | null
  /** Given by an operator without a payment; `cancel_at` is where it ends. */
  granted: boolean
  links: PlanLinks | null
  next_plan_code: string | null
  withdrawal: PlanWithdrawal | null
}

/** A plan given without a payment, and when it ends (null: it does not). */
export interface PlanGrant {
  endsAt: string | null
}

/** What a card's button does. */
export type PlanCardAction =
  /** The account's plan. */
  | { kind: 'current' }
  /** The account's plan, with a cancellation scheduled: take it back. */
  | { kind: 'keep'; endsAt: string | null }
  /** Go to checkout. */
  | { kind: 'checkout' }
  /** Already paying: move to this stop. */
  | { kind: 'switch'; dearer: boolean }
  /** The Free card of a paying account. */
  | { kind: 'cancel' }
  /** The Free card once a cancellation is scheduled. */
  | { kind: 'ending'; endsAt: string | null }
  /** Activated by support. */
  | { kind: 'contact' }

export interface PlanCard {
  action: PlanCardAction
  /** Where to ask for this plan; null for Free, or with no support address. */
  contactHref: string | null
  current: boolean
  /** The slider's ends. */
  fromPriceMicros: string
  toPriceMicros: string
  /** What this stop has that the group before it does not ("Everything in Private", then these). */
  features: string[]
  group: PlanGroup
  /** Features a higher stop of this group adds, with the first price that has them. */
  laterFeatures: { feature: string; priceMicros: string }[]
  /** Of everything this card lists, what is not built yet. */
  plannedFeatures: string[]
  stop: PlanStop
  stopIndex: number
}

/** "$2", "$499": every catalog price is whole dollars. */
export function wholeDollars(micros: string): string {
  return `$${(BigInt(micros || '0') / 1_000_000n).toString()}`
}

/** The catalog's plan with this code, named by its card. */
export function namedPlan(catalog: PlanCatalog | null, code: string | null | undefined): NamedPlan | null {
  for (const group of catalog?.groups ?? []) {
    const stop = group.stops.find((entry) => (code ? entry.code === code : entry.current))
    if (stop) {
      return { code: stop.code, name: group.name, priceMicros: stop.price_micros }
    }
  }
  return null
}

function cardAction(stop: PlanStop, currentPriceMicros: bigint, billing: PlanBilling | null): PlanCardAction {
  const subscription = billing?.subscription ?? null
  const price = BigInt(stop.price_micros || '0')
  if (price === 0n) {
    if (stop.current) {
      return { kind: 'current' }
    }
    return subscription?.cancel_at ? { kind: 'ending', endsAt: subscription.cancel_at } : { kind: 'cancel' }
  }
  if (stop.current) {
    return subscription?.cancel_at ? { kind: 'keep', endsAt: subscription.cancel_at } : { kind: 'current' }
  }
  if (stop.purchasable && billing?.checkout) {
    return subscription ? { kind: 'switch', dearer: price > currentPriceMicros } : { kind: 'checkout' }
  }
  return { kind: 'contact' }
}

export function planCardsFor(
  catalog: PlanCatalog | null,
  stopIndexes: Record<string, number>,
  contactEmail: string | null,
  billing: PlanBilling | null = null
): PlanCard[] {
  const groups = catalog?.groups ?? []
  const currentStop = groups.flatMap((group) => group.stops).find((stop) => stop.current)
  const currentPriceMicros = BigInt(currentStop?.price_micros || '0')
  return groups.flatMap((group, groupIndex) => {
    const first = group.stops[0]
    const last = group.stops[group.stops.length - 1]
    if (!first || !last) {
      return []
    }
    const inherited = new Set(groups[groupIndex - 1]?.stops.flatMap((earlier) => earlier.features) ?? [])
    const currentIndex = group.stops.findIndex((stop) => stop.current)
    const wanted = stopIndexes[group.key] ?? (currentIndex >= 0 ? currentIndex : 0)
    const stopIndex = Math.min(Math.max(0, wanted), group.stops.length - 1)
    const stop = group.stops[stopIndex] ?? first
    const laterFeatures: PlanCard['laterFeatures'] = []
    for (const later of group.stops.slice(stopIndex + 1)) {
      for (const feature of later.features) {
        if (!stop.features.includes(feature) && !laterFeatures.some((entry) => entry.feature === feature)) {
          laterFeatures.push({ feature, priceMicros: later.price_micros })
        }
      }
    }
    const action = cardAction(stop, currentPriceMicros, billing)
    const subject = `Activate ${group.name} at ${wholeDollars(stop.price_micros)}/month`
    return {
      action,
      contactHref:
        action.kind !== 'contact' || !contactEmail
          ? null
          : `mailto:${contactEmail}?subject=${encodeURIComponent(subject)}`,
      current: stop.current,
      features: stop.features.filter((feature) => !inherited.has(feature)),
      fromPriceMicros: first.price_micros,
      group,
      laterFeatures,
      plannedFeatures: group.stops.flatMap((entry) => entry.planned_features ?? []),
      stop,
      stopIndex,
      toPriceMicros: last.price_micros,
    }
  })
}

/** How the return from checkout went (the `checkout` query parameter). */
export type CheckoutOutcome = 'active' | 'failed' | 'pending'

function readCheckoutOutcome(): CheckoutOutcome | null {
  if (typeof window === 'undefined') {
    return null
  }
  const url = new URL(window.location.href)
  const value = url.searchParams.get('checkout')
  if (value === 'canceled') {
    // Back from checkout without buying: nothing to say, nothing changed.
    url.searchParams.delete('checkout')
    window.history.replaceState(window.history.state, '', url.toString())
    return null
  }
  if (value !== 'active' && value !== 'failed' && value !== 'pending') {
    return null
  }
  // Read once: a reload should not thank them twice.
  url.searchParams.delete('checkout')
  window.history.replaceState(window.history.state, '', url.toString())
  return value
}

/** The server's own words for a refusal, when it sent any. */
async function describeFailure(response: Response): Promise<string> {
  const payload = await readJsonPayload(response)
  const detail = payload?.detail
  return typeof detail === 'string' && detail ? detail : describeHttpError(response.status)
}

// A plan paid for a moment ago may not be on the account yet. Look again a
// few times before telling them to come back later.
const pendingChecks = 6
const pendingCheckMs = 3000

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface plansLogicValues {
  contactEmail: string | null // usageLogic
  billing: PlanBilling | null
  busy: string | null
  catalog: PlanCatalog | null
  catalogLoading: boolean
  checkoutOutcome: CheckoutOutcome | null
  currentPlan: NamedPlan | null
  grant: PlanGrant | null
  invoices: AccountInvoice[] | null
  invoicesError: string | null
  invoicesLoading: boolean
  links: PlanLinks | null
  nextPlan: NamedPlan | null
  pendingChecksLeft: number
  planCards: PlanCard[]
  planResponse: PlanResponse | null
  planResponseLoading: boolean
  stopIndexes: Record<string, number>
  taxSuffix: string
  withdrawal: PlanWithdrawal | null
  withdrawalLastDay: string | null
  withdrawalName: string
  withdrawalNameTyped: string | null
  withdrawalOpen: boolean
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface plansLogicActions {
  loadUsage: () => any // usageLogic
  cancelPlan: () => {
    value: true
  }
  choosePlan: (code: string) => {
    code: string
  }
  closeWithdrawal: () => {
    value: true
  }
  confirmWithdrawal: () => {
    value: true
  }
  keepPlan: (code: string) => {
    code: string
  }
  loadInvoices: () => any
  loadInvoicesFailure: (
    error: string,
    errorObject?: any
  ) => {
    error: string
    errorObject?: any
  }
  loadInvoicesSuccess: (
    invoices: AccountInvoice[],
    payload?: any
  ) => {
    invoices: AccountInvoice[]
    payload?: any
  }
  loadPlan: () => any
  loadPlanFailure: (
    error: string,
    errorObject?: any
  ) => {
    error: string
    errorObject?: any
  }
  loadPlanSuccess: (
    planResponse: {
      billing: PlanBilling | null
      cancel_at: string | null
      catalog: PlanCatalog | null
      granted: boolean
      links: PlanLinks | null
      next_plan_code: string | null
      withdrawal: PlanWithdrawal | null
    },
    payload?: any
  ) => {
    planResponse: {
      billing: PlanBilling | null
      cancel_at: string | null
      catalog: PlanCatalog | null
      granted: boolean
      links: PlanLinks | null
      next_plan_code: string | null
      withdrawal: PlanWithdrawal | null
    }
    payload?: any
  }
  openBilling: () => {
    value: true
  }
  openWithdrawal: () => {
    value: true
  }
  planActionFinished: () => {
    value: true
  }
  setCheckoutOutcome: (outcome: CheckoutOutcome | null) => {
    outcome: CheckoutOutcome | null
  }
  setStopIndex: (
    group: string,
    index: number
  ) => {
    group: string
    index: number
  }
  setWithdrawalName: (name: string) => {
    name: string
  }
  showPlans: () => {
    value: true
  }
  switchPlan: (
    code: string,
    label: string,
    dearer: boolean
  ) => {
    code: string
    dearer: boolean
    label: string
  }
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface plansLogicMeta {
  __keaTypeGenInternalSelectorTypes: {
    catalog: (planResponse: PlanResponse | null) => PlanCatalog | null
    billing: (planResponse: PlanResponse | null) => PlanBilling | null
    links: (planResponse: PlanResponse | null) => PlanLinks | null
    catalogLoading: (planResponseLoading: boolean) => boolean
    planCards: (
      catalog: PlanCatalog | null,
      stopIndexes: Record<string, number>,
      contactEmail: string | null,
      billing: PlanBilling | null
    ) => PlanCard[]
    currentPlan: (catalog: PlanCatalog | null) => NamedPlan | null
    nextPlan: (catalog: PlanCatalog | null, planResponse: PlanResponse | null) => NamedPlan | null
    grant: (planResponse: PlanResponse | null) => PlanGrant | null
    taxSuffix: (billing: PlanBilling | null) => string
    withdrawal: (planResponse: PlanResponse | null) => PlanWithdrawal | null
    withdrawalLastDay: (withdrawal: PlanWithdrawal | null) => string | null
    withdrawalName: (withdrawalNameTyped: string | null, withdrawal: PlanWithdrawal | null) => string
  }
}

export type plansLogicType = MakeLogicType<plansLogicValues, plansLogicActions, Record<string, any>> & plansLogicMeta

export const plansLogic = kea<plansLogicType>([
  path(['src', 'scenes', 'settings', 'account', 'plansLogic']),
  connect(() => ({
    values: [usageLogic, ['contactEmail']],
    actions: [usageLogic, ['loadUsage']],
  })),
  actions({
    setStopIndex: (group: string, index: number) => ({ group, index }),
    choosePlan: (code: string) => ({ code }),
    switchPlan: (code: string, label: string, dearer: boolean) => ({ code, label, dearer }),
    keepPlan: (code: string) => ({ code }),
    cancelPlan: true,
    // The online withdrawal function: "Withdraw from contract" opens the
    // statement, "Confirm withdrawal" submits it.
    openWithdrawal: true,
    closeWithdrawal: true,
    setWithdrawalName: (name: string) => ({ name }),
    confirmWithdrawal: true,
    openBilling: true,
    showPlans: true,
    planActionFinished: true,
    setCheckoutOutcome: (outcome: CheckoutOutcome | null) => ({ outcome }),
  }),
  loaders(() => ({
    planResponse: [
      null as PlanResponse | null,
      {
        loadPlan: async () => {
          const response = await apiFetch('/api/account/plan')
          if (!response.ok) {
            throw new Error('Failed to load the plans')
          }
          const payload = (await response.json()) as Partial<PlanResponse>
          return {
            billing: payload.billing ?? null,
            cancel_at: payload.cancel_at ?? null,
            catalog: payload.catalog ?? null,
            granted: payload.granted === true,
            links: payload.links ?? null,
            next_plan_code: payload.next_plan_code ?? null,
            withdrawal: payload.withdrawal ?? null,
          }
        },
      },
    ],
    invoices: [
      null as AccountInvoice[] | null,
      {
        loadInvoices: async () => {
          const response = await apiFetch('/api/account/plan/invoices')
          if (!response.ok) {
            throw new Error(await describeFailure(response))
          }
          const payload = (await response.json()) as { invoices?: AccountInvoice[] }
          return payload.invoices ?? []
        },
      },
    ],
  })),
  reducers({
    stopIndexes: [
      {} as Record<string, number>,
      {
        setStopIndex: (state, { group, index }) => ({ ...state, [group]: index }),
      },
    ],
    // The plan code (or "cancel" / "billing" / "withdrawal") whose button is working.
    busy: [
      null as string | null,
      {
        choosePlan: (_, { code }) => code,
        switchPlan: (_, { code }) => code,
        keepPlan: (_, { code }) => code,
        cancelPlan: () => 'cancel',
        confirmWithdrawal: () => 'withdrawal',
        openBilling: () => 'billing',
        planActionFinished: () => null,
      },
    ],
    withdrawalOpen: [
      false,
      {
        openWithdrawal: () => true,
        closeWithdrawal: () => false,
      },
    ],
    // The name as typed in the statement; null until it is touched, and the
    // account's own name stands.
    withdrawalNameTyped: [
      null as string | null,
      {
        setWithdrawalName: (_, { name }) => name,
        openWithdrawal: () => null,
        closeWithdrawal: () => null,
      },
    ],
    checkoutOutcome: [
      null as CheckoutOutcome | null,
      {
        setCheckoutOutcome: (_, { outcome }) => outcome,
      },
    ],
    invoicesError: [
      null as string | null,
      {
        loadInvoices: () => null,
        loadInvoicesFailure: (_, { error }) => error,
      },
    ],
    pendingChecksLeft: [
      0,
      {
        setCheckoutOutcome: (_, { outcome }) => (outcome === 'pending' ? pendingChecks : 0),
        loadPlanSuccess: (state) => Math.max(0, state - 1),
      },
    ],
  }),
  selectors({
    catalog: [
      (s) => [s.planResponse],
      (planResponse: PlanResponse | null): PlanCatalog | null => planResponse?.catalog ?? null,
    ],
    billing: [
      (s) => [s.planResponse],
      (planResponse: PlanResponse | null): PlanBilling | null => planResponse?.billing ?? null,
    ],
    links: [
      (s) => [s.planResponse],
      (planResponse: PlanResponse | null): PlanLinks | null => planResponse?.links ?? null,
    ],
    catalogLoading: [(s) => [s.planResponseLoading], (planResponseLoading: boolean): boolean => planResponseLoading],
    planCards: [
      (s) => [s.catalog, s.stopIndexes, s.contactEmail, s.billing],
      (
        catalog: PlanCatalog | null,
        stopIndexes: Record<string, number>,
        contactEmail: string | null,
        billing: PlanBilling | null
      ): PlanCard[] => planCardsFor(catalog, stopIndexes, contactEmail, billing),
    ],
    currentPlan: [(s) => [s.catalog], (catalog: PlanCatalog | null): NamedPlan | null => namedPlan(catalog, null)],
    // A downgrade waiting for the renewal.
    nextPlan: [
      (s) => [s.catalog, s.planResponse],
      (catalog: PlanCatalog | null, planResponse: PlanResponse | null): NamedPlan | null =>
        planResponse?.next_plan_code ? namedPlan(catalog, planResponse.next_plan_code) : null,
    ],
    // A plan support gave without a payment.
    grant: [
      (s) => [s.planResponse],
      (planResponse: PlanResponse | null): PlanGrant | null =>
        planResponse?.granted ? { endsAt: planResponse.cancel_at } : null,
    ],
    taxSuffix: [
      (s) => [s.billing],
      (billing: PlanBilling | null): string => (billing?.tax_label ? ` + ${billing.tax_label}` : ''),
    ],
    withdrawal: [
      (s) => [s.planResponse],
      (planResponse: PlanResponse | null): PlanWithdrawal | null => planResponse?.withdrawal ?? null,
    ],
    // The last whole day the withdrawal function is open, wherever the page
    // is read: `until` is a moment, and the day before it has not ended
    // early in any time zone.
    withdrawalLastDay: [
      (s) => [s.withdrawal],
      (withdrawal: PlanWithdrawal | null): string | null => {
        const until = withdrawal ? Date.parse(withdrawal.until) : NaN
        return Number.isNaN(until) ? null : formatDate(new Date(until - 24 * 60 * 60 * 1000))
      },
    ],
    // The name the statement shows: what was typed, else the account's.
    withdrawalName: [
      (s) => [s.withdrawalNameTyped, s.withdrawal],
      (typed: string | null, withdrawal: PlanWithdrawal | null): string => typed ?? withdrawal?.name ?? '',
    ],
  }),
  listeners(({ actions, values, cache }) => ({
    choosePlan: async ({ code }) => {
      const response = await apiCall('/api/account/plan/checkout', 'POST', { plan: code })
      const payload = response.ok ? await readJsonPayload(response) : undefined
      const url = payload?.checkout_url
      if (typeof url === 'string' && url) {
        // Stays busy: the page is leaving for checkout.
        window.location.assign(url)
        return
      }
      showErrorMessage(response.ok ? describeHttpError(502) : await describeFailure(response))
      actions.planActionFinished()
    },
    switchPlan: async ({ code, label, dearer }) => {
      try {
        const confirmed = await confirmDialog({
          title: `Switch to ${label}?`,
          message: dearer
            ? `${label} starts now. Your card is charged the difference for the rest of this billing period, and the new price from the next renewal.`
            : `You keep your current plan until the end of this billing period. ${label} and its price start at the next renewal.`,
          confirmLabel: `Switch to ${label}`,
        })
        if (!confirmed) {
          return
        }
        const response = await apiCall('/api/account/plan', 'PUT', { plan: code })
        if (response.status === 402) {
          // The bank wants the customer to confirm the charge (3-D Secure),
          // or declined it. Stripe holds the change until its invoice is
          // paid, on Stripe's own invoice page.
          const payload = await readJsonPayload(response)
          const url = payload?.url
          if (typeof url === 'string' && url) {
            const pay = await confirmDialog({
              title: 'Confirm the payment',
              message: `${
                typeof payload?.detail === 'string' ? payload.detail : 'Your bank needs to confirm this payment.'
              } Stripe opens the invoice for the change, and ${label} starts once it is paid.`,
              confirmLabel: 'Open the invoice',
            })
            if (pay) {
              window.location.assign(url)
            }
            actions.loadPlan()
            return
          }
          showErrorMessage(typeof payload?.detail === 'string' ? payload.detail : describeHttpError(402))
          return
        }
        if (!response.ok) {
          showErrorMessage(await describeFailure(response))
          return
        }
        actions.loadPlan()
        actions.loadUsage()
      } finally {
        actions.planActionFinished()
      }
    },
    keepPlan: async ({ code }) => {
      try {
        const response = await apiCall('/api/account/plan', 'PUT', { plan: code })
        if (!response.ok) {
          showErrorMessage(await describeFailure(response))
          return
        }
        actions.loadPlan()
      } finally {
        actions.planActionFinished()
      }
    },
    cancelPlan: async () => {
      try {
        const free = values.catalog?.groups.flatMap((group) => group.stops).find((stop) => stop.price_micros === '0')
        if (!free) {
          return
        }
        const renewsAt = values.billing?.subscription?.renews_at
        const name = values.currentPlan?.name ?? 'your plan'
        const confirmed = await confirmDialog({
          title: 'Cancel your plan?',
          message: renewsAt
            ? `You keep ${name} until ${formatDate(
                renewsAt
              )} and are not charged again. The time left is not refunded. After that the account is on Free: nothing is deleted, but you cannot add frames or files above the Free limits.`
            : 'The account moves to Free. Nothing is refunded. Nothing is deleted, but you cannot add frames or files above the Free limits.',
          confirmLabel: 'Cancel plan',
          cancelLabel: 'Keep plan',
          danger: true,
        })
        if (!confirmed) {
          return
        }
        const response = await apiCall('/api/account/plan', 'PUT', { plan: free.code })
        if (!response.ok) {
          showErrorMessage(await describeFailure(response))
          return
        }
        actions.loadPlan()
        actions.loadUsage()
      } finally {
        actions.planActionFinished()
      }
    },
    confirmWithdrawal: async () => {
      try {
        const name = values.withdrawalName.trim()
        if (!name) {
          showErrorMessage('Enter your name to withdraw from the contract.')
          return
        }
        const response = await apiCall('/api/account/plan/withdrawal', 'POST', { name })
        if (!response.ok) {
          showErrorMessage(await describeFailure(response))
          if (response.status === 409) {
            // The 14 days ran out, or the plan is gone: the page says so.
            actions.closeWithdrawal()
            actions.loadPlan()
          }
          return
        }
        actions.closeWithdrawal()
        actions.loadPlan()
        actions.loadUsage()
      } finally {
        actions.planActionFinished()
      }
    },
    showPlans: () => {
      document.getElementById('plans')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    },
    openBilling: async () => {
      const response = await apiCall('/api/account/plan/portal', 'POST')
      const payload = response.ok ? await readJsonPayload(response) : undefined
      const url = payload?.url
      if (typeof url === 'string' && url) {
        window.location.assign(url)
        return
      }
      showErrorMessage(response.ok ? describeHttpError(502) : await describeFailure(response))
      actions.planActionFinished()
    },
    loadPlanSuccess: () => {
      if (values.billing?.manage && !values.invoicesLoading) {
        actions.loadInvoices()
      }
      if (values.checkoutOutcome !== 'pending') {
        return
      }
      const paid = values.catalog?.groups
        .flatMap((group) => group.stops)
        .some((stop) => stop.current && stop.price_micros !== '0')
      if (paid) {
        actions.setCheckoutOutcome('active')
        actions.loadUsage()
      } else if (values.pendingChecksLeft > 0) {
        cache.pendingTimer = window.setTimeout(() => actions.loadPlan(), pendingCheckMs)
      }
    },
  })),
  afterMount(({ actions }) => {
    const outcome = readCheckoutOutcome()
    if (outcome) {
      actions.setCheckoutOutcome(outcome)
    }
    actions.loadPlan()
  }),
  beforeUnmount(({ cache }) => {
    window.clearTimeout(cache.pendingTimer)
  }),
])
