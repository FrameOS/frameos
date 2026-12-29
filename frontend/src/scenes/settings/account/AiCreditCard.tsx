import { useActions, useValues } from 'kea'
import type { JSX } from 'react'

import { Box } from '../../../components/Box'
import { Button } from '../../../components/Button'
import { AccountNotice } from './AccountPageHeader'
import { dollars, formatDate } from './format'
import { plansLogic } from './plansLogic'
import { usageLogic, wholeCents, type AiCredit } from './usageLogic'

function Amount({ label, value, note }: { label: string; value: string; note?: string }): JSX.Element {
  return (
    <div className="min-w-0">
      <dt className="frameos-muted text-sm">{label}</dt>
      <dd className="frameos-strong text-xl font-semibold tabular-nums">{value}</dd>
      {note ? <dd className="frameos-muted text-xs">{note}</dd> : null}
    </div>
  )
}

/** When what is owed is charged, in a sentence. */
function chargedWhen(credit: AiCredit, cancelAt: string | null): string {
  if (!credit.renews_at) {
    return 'It is charged with your plan.'
  }
  return cancelAt
    ? `It is charged on ${formatDate(cancelAt)}, the day your plan ends.`
    : `It is charged with your plan on ${formatDate(credit.renews_at)}.`
}

// AI past the free allowance (cloud/docs/billing.md "AI credit"): on credit,
// charged with the plan's renewal and off until the customer turns it on, and
// a balance paid in advance, which is used first and can be taken back.
export function AiCreditCard({ credit }: { credit: AiCredit }): JSX.Element | null {
  const { creditBusy, topUpOutcome } = useValues(usageLogic)
  const { setCreditEnabled, startTopUp, returnBalance } = useActions(usageLogic)
  const { billing, busy, links, taxSuffix } = useValues(plansLogic)
  const { openBilling, showPlans } = useActions(plansLogic)
  const balance = wholeCents(credit.balance_micros)
  const owed = BigInt(credit.owed_micros || '0')
  if (!credit.offered && balance === 0n && owed === 0n) {
    return null
  }
  const working = creditBusy !== null || busy !== null
  const planned = credit.plan !== 'none'
  return (
    <Box className="space-y-5 p-4" id="ai-credit" data-ai-credit>
      <div className="space-y-1">
        <h3 className="frameos-strong font-semibold">Past the free allowance</h3>
        <p className="text-sm leading-relaxed">
          {planned
            ? 'Your free allowance is always used first, then your balance, then credit if you turn it on.'
            : 'The free allowance is all the AI on the Free plan. With a paid plan you can go on past it and pay for what you use.'}
        </p>
      </div>
      {topUpOutcome === 'active' ? (
        <AccountNotice tone="success">Thank you. Your balance is ready to use.</AccountNotice>
      ) : topUpOutcome === 'pending' ? (
        <AccountNotice tone="info">
          Thank you. Your payment is being settled. The balance shows here once Stripe says what its fee was, usually
          within a few minutes.
        </AccountNotice>
      ) : topUpOutcome === 'failed' ? (
        <AccountNotice tone="error">
          That checkout could not be matched to this account. Nothing changed here.
        </AccountNotice>
      ) : null}
      {credit.unpaid_invoice ? (
        <AccountNotice tone="error">
          An invoice for AI use is unpaid, so there is no new credit until it is paid. You can pay it under Invoices.
        </AccountNotice>
      ) : null}
      {planned || balance > 0n || owed > 0n ? (
        <dl className="grid gap-4 sm:grid-cols-3">
          <Amount label="Balance" value={dollars(balance)} note="Paid in advance" />
          <Amount
            label="On credit today"
            value={dollars(credit.owed_today_micros)}
            note={`of ${dollars(credit.daily_limit_micros)} a day`}
          />
          <Amount
            label="Not paid yet"
            value={dollars(owed)}
            note={`of ${dollars(credit.monthly_limit_micros)} at most`}
          />
        </dl>
      ) : null}

      {!planned ? (
        credit.offered ? (
          <Button color="primary" onClick={() => showPlans()}>
            See the paid plans
          </Button>
        ) : null
      ) : (
        <>
          <div className="space-y-2">
            <h4 className="frameos-strong text-sm font-semibold">AI credit</h4>
            <p className="frameos-muted text-sm leading-relaxed">
              Use AI now and pay later, up to {dollars(credit.daily_limit_micros)} a day and{' '}
              {dollars(credit.monthly_limit_micros)} unpaid.{' '}
              {chargedWhen(credit, billing?.subscription?.cancel_at ?? null)}{' '}
              {credit.enabled ? '' : 'Off until you turn it on.'}
            </p>
            {credit.offered || credit.enabled ? (
              <Button
                size="small"
                color={credit.enabled ? 'secondary' : 'primary'}
                disabled={working}
                onClick={() => setCreditEnabled(!credit.enabled)}
              >
                {creditBusy === 'credit' ? 'Working…' : credit.enabled ? 'Turn AI credit off' : 'Turn AI credit on'}
              </Button>
            ) : null}
          </div>
          {credit.offered ? (
            <div className="space-y-2">
              <h4 className="frameos-strong text-sm font-semibold">Pay in advance</h4>
              <p className="frameos-muted text-sm leading-relaxed">
                A balance has no daily limit. What you pay{taxSuffix ? `, before ${billing?.tax_label ?? 'tax'},` : ''}{' '}
                goes on it less Stripe's fee. What is left pays towards your next renewal.
              </p>
              <div className="flex flex-wrap gap-2">
                {credit.top_up_dollars.map((amount) => (
                  <Button
                    key={amount}
                    size="small"
                    color="secondary"
                    disabled={working}
                    onClick={() => startTopUp(amount)}
                  >
                    {creditBusy === amount ? 'Opening…' : `Add $${amount}`}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
        </>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {balance > 0n ? (
          <Button size="small" color="secondary" disabled={working} onClick={() => returnBalance()}>
            {creditBusy === 'return' ? 'Working…' : 'Return my balance'}
          </Button>
        ) : null}
        {credit.plan === 'past_due' ? (
          <Button size="small" color="primary" disabled={working} onClick={() => openBilling()}>
            Update your card
          </Button>
        ) : null}
        {links?.terms ? (
          <p className="frameos-muted text-sm">
            The{' '}
            <a className="frameos-link hover:underline" href={links.terms} target="_blank" rel="noreferrer">
              terms
            </a>{' '}
            and the{' '}
            <a className="frameos-link hover:underline" href={links.refunds} target="_blank" rel="noreferrer">
              refund policy
            </a>{' '}
            say how this is charged.
          </p>
        ) : null}
      </div>
    </Box>
  )
}
