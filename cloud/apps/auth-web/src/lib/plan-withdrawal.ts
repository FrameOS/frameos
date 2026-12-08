import { and, asc, eq } from "drizzle-orm";
import {
  accounts,
  planWithdrawals,
  providerPayments,
  type createDb,
} from "@frameos-cloud/db";
import { readPlan } from "@frameos-cloud/ledger";
import { recordAuditEvent } from "./audit";
import { cancelAtPeriodEnd, liveProviderSubscription } from "./billing-provider";
import {
  planWithdrawalAcknowledgementEmail,
  planWithdrawalOperatorEmail,
  sendEmail,
} from "./email";
import { getSupportEmail } from "./legal";
import { reportError } from "./log";
import { customerStatementUrl, notifyPlanEvent, planLabel } from "./plan-notifications";
import { stripeProvider, type StripeConfig, type StripeFetch, type StripeMode } from "./stripe";

// The online withdrawal function (cloud/docs/billing.md "Withdrawing within
// 14 days"). A consumer who bought a plan here may withdraw from that
// contract for 14 days, and since 19 June 2026 the Consumer Rights Directive
// (art. 11a, added by Directive (EU) 2023/2673) asks that a contract
// concluded on a website can be withdrawn from on that website too: a
// function labelled "withdraw from contract", a statement the consumer
// confirms (their name, the contract, where the confirmation goes), a
// "confirm withdrawal" button, and an acknowledgement on a durable medium
// with the statement and its date and time.
//
// This is that statement and nothing else. It moves no money: an operator
// refunds the payment and ends the subscription in Stripe's dashboard, and
// the webhooks book both as they do for any refund and any ended
// subscription (billing-provider.ts applyRefund, applySubscription). What it
// does do is keep the statement, acknowledge it, tell the operator, and stop
// the plan from renewing in the meantime.

type Database = ReturnType<typeof createDb>;

/** The right itself: 14 days, and the refund is due 14 days from the statement. */
export const withdrawalDays = 14;

/**
 * How long after the day of the first payment the function takes a
 * statement. Longer than the 14 days on purpose, because the period's last
 * hour is not known here and the function must be there throughout it:
 *
 * - the day of the contract does not count, and the period runs to the end
 *   of the fourteenth day after it (Regulation 1182/71, which the directive's
 *   recital 41 applies): 15 days;
 * - a period whose last day is a Saturday, a Sunday or a public holiday ends
 *   with the next working day instead, and the longest run of such days is
 *   five (Maundy Thursday to Easter Monday; a Christmas Eve into a weekend);
 * - the days are the buyer's own, whose date at the payment was the UTC
 *   date, the one before or the one after: one more.
 *
 * Twenty-one days from the start of the payment's UTC day is past the end of
 * the period for every buyer. A statement made in the days over is taken and
 * refunded like any other: the price of never closing early.
 */
export const withdrawalOpenDays = 21;

const dayMs = 24 * 60 * 60 * 1000;

/**
 * The moment the function stops taking a statement, for a contract whose
 * first payment was at `firstPaidAt`.
 */
export function withdrawalDeadline(firstPaidAt: Date): Date {
  const dayStart = Date.UTC(
    firstPaidAt.getUTCFullYear(),
    firstPaidAt.getUTCMonth(),
    firstPaidAt.getUTCDate(),
  );
  return new Date(dayStart + withdrawalOpenDays * dayMs);
}

interface Contract {
  mode: StripeMode;
  planCode: string;
  /** The payment provider's subscription: the contract the statement names. */
  subscriptionRef: string;
  until: Date;
}

export type PlanWithdrawalState =
  /** Nothing was paid for here: Free, a plan an operator gave, no provider. */
  | { kind: "none" }
  /** A paid plan whose 14 days are over, with no statement made in them. */
  | { kind: "closed"; until: Date }
  | ({ kind: "open" } & Contract)
  | ({ kind: "submitted"; email: string | null; name: string; submittedAt: Date } & Contract);

/**
 * Where the account stands with its right to withdraw. The contract is the
 * subscription the payment provider holds for the account while it runs, and
 * it was concluded at that subscription's first payment: the earliest
 * `provider_payments` row of kind `payment` under its `subscription_id`.
 */
export async function readPlanWithdrawal(
  db: Database,
  config: StripeConfig | null,
  accountId: string,
  now: Date = new Date(),
): Promise<PlanWithdrawalState> {
  if (!config) {
    return { kind: "none" };
  }
  const live = await liveProviderSubscription(db, config.mode, accountId);
  if (!live) {
    return { kind: "none" };
  }
  const [first] = await db
    .select({ occurredAt: providerPayments.occurredAt, planCode: providerPayments.planCode })
    .from(providerPayments)
    .where(
      and(
        eq(providerPayments.provider, stripeProvider),
        eq(providerPayments.mode, config.mode),
        eq(providerPayments.kind, "payment"),
        eq(providerPayments.accountId, accountId),
        eq(providerPayments.subscriptionId, live.subscriptionId),
      ),
    )
    .orderBy(asc(providerPayments.occurredAt))
    .limit(1);
  if (!first) {
    return { kind: "none" };
  }
  const until = withdrawalDeadline(first.occurredAt);
  const [made] = await db
    .select()
    .from(planWithdrawals)
    .where(
      and(
        eq(planWithdrawals.accountId, accountId),
        eq(planWithdrawals.subscriptionRef, live.subscriptionId),
      ),
    )
    .limit(1);
  if (made) {
    return {
      email: made.email,
      kind: "submitted",
      mode: config.mode,
      name: made.name,
      planCode: made.planCode,
      subscriptionRef: live.subscriptionId,
      submittedAt: made.submittedAt,
      until,
    };
  }
  if (now.getTime() >= until.getTime()) {
    return { kind: "closed", until };
  }
  return {
    kind: "open",
    mode: config.mode,
    planCode: live.planCode ?? first.planCode ?? "",
    subscriptionRef: live.subscriptionId,
    until,
  };
}

/** What the usage page is told: `withdrawal` of `GET /api/account/plan`. */
export interface PlanWithdrawalView {
  /** Where the acknowledgement goes, or went. */
  email: string | null;
  /** The name to confirm (the account's display name), or the one submitted. */
  name: string;
  submitted_at: string | null;
  /** The function takes a statement until here. */
  until: string;
}

async function accountContact(db: Database, accountId: string) {
  const [account] = await db
    .select({ displayName: accounts.displayName, email: accounts.primaryEmail })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1);
  return { email: account?.email ?? null, name: account?.displayName?.trim() ?? "" };
}

async function viewOf(
  db: Database,
  accountId: string,
  state: PlanWithdrawalState,
): Promise<PlanWithdrawalView | null> {
  if (state.kind === "submitted") {
    return {
      email: state.email,
      name: state.name,
      submitted_at: state.submittedAt.toISOString(),
      until: state.until.toISOString(),
    };
  }
  if (state.kind === "open") {
    const contact = await accountContact(db, accountId);
    return { ...contact, submitted_at: null, until: state.until.toISOString() };
  }
  return null;
}

/** Null when there is nothing to withdraw from, or the 14 days are over. */
export async function planWithdrawalView(
  db: Database,
  config: StripeConfig | null,
  accountId: string,
  now: Date = new Date(),
): Promise<PlanWithdrawalView | null> {
  return viewOf(db, accountId, await readPlanWithdrawal(db, config, accountId, now));
}

export class PlanWithdrawalError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "PlanWithdrawalError";
    this.code = code;
    this.status = status;
  }
}

export const maxWithdrawalNameLength = 200;

/** The operator's address for a withdrawal: support, else the legal contact. */
function operatorAddress(): string {
  return getSupportEmail() || (process.env.FRAMEOS_LEGAL_CONTACT_EMAIL?.trim() ?? "");
}

/**
 * Take the consumer's statement. Once per subscription: a second one answers
 * with the first and does nothing else. After the row is written nothing here
 * can lose it: a failed cancellation, email or notice is reported and the
 * statement stands.
 */
export async function submitPlanWithdrawal(
  db: Database,
  config: StripeConfig | null,
  input: {
    accountId: string;
    fetchImpl?: StripeFetch | undefined;
    name: string;
    now?: Date | undefined;
  },
): Promise<{ created: boolean; withdrawal: PlanWithdrawalView }> {
  const { accountId } = input;
  const now = input.now ?? new Date();
  const state = await readPlanWithdrawal(db, config, accountId, now);
  if (state.kind === "none" || !config) {
    throw new PlanWithdrawalError(
      "no_paid_plan",
      409,
      "There is no plan paid for on this account to withdraw from.",
    );
  }
  if (state.kind === "closed") {
    throw new PlanWithdrawalError(
      "withdrawal_window_closed",
      409,
      "The 14 days to withdraw from this plan are over. You can still cancel it, and write to us if something went wrong.",
    );
  }
  if (state.kind === "submitted") {
    return { created: false, withdrawal: (await viewOf(db, accountId, state))! };
  }

  const contact = await accountContact(db, accountId);
  const [row] = await db
    .insert(planWithdrawals)
    .values({
      accountId,
      email: contact.email,
      name: input.name,
      planCode: state.planCode,
      submittedAt: now,
      subscriptionRef: state.subscriptionRef,
    })
    .onConflictDoNothing({ target: planWithdrawals.subscriptionRef })
    .returning();
  if (!row) {
    // Two submits at once: the other one's statement is the statement.
    const again = await readPlanWithdrawal(db, config, accountId, now);
    const view = await viewOf(db, accountId, again);
    if (!view) {
      throw new PlanWithdrawalError("no_paid_plan", 409, "There is no plan paid for on this account to withdraw from.");
    }
    return { created: false, withdrawal: view };
  }
  const submittedAt = row.submittedAt;

  try {
    await recordAuditEvent(db, {
      accountId,
      actor: { accountId, kind: "account" },
      eventType: "plan.withdrawal_submitted",
      metadata: { plan: state.planCode },
      target: { accountId, kind: "account" },
    });
  } catch (error) {
    reportError("billing.withdrawal_audit_failed", error, { accountId });
  }

  // The plan must not renew while the refund is on its way. The same path as
  // "Cancel plan": it runs to the end of the period paid for, and the
  // operator ends it at Stripe with the refund.
  let renewalStopped = false;
  try {
    renewalStopped = await cancelAtPeriodEnd(db, config, accountId, input.fetchImpl);
  } catch (error) {
    reportError("billing.withdrawal_cancel_failed", error, { accountId, plan: state.planCode });
  }

  const plan = (await readPlan(db, state.planCode).catch(() => undefined)) ?? null;
  const label = plan ? planLabel(plan) : state.planCode;

  if (contact.email) {
    try {
      await sendEmail(
        planWithdrawalAcknowledgementEmail({
          email: contact.email,
          name: input.name,
          plan: label,
          submittedAt,
        }),
      );
    } catch (error) {
      reportError("billing.withdrawal_acknowledgement_failed", error, { accountId });
    }
  } else {
    reportError(
      "billing.withdrawal_acknowledgement_failed",
      new Error("The account has no email address to acknowledge the withdrawal at"),
      { accountId },
    );
  }

  const operator = operatorAddress();
  if (operator) {
    try {
      await sendEmail(
        planWithdrawalOperatorEmail(operator, {
          accountId,
          adminUrl: customerStatementUrl(accountId),
          mode: config.mode,
          plan: label,
          renewalStopped,
          submittedAt,
        }),
      );
    } catch (error) {
      reportError("billing.withdrawal_operator_notice_failed", error, { accountId });
    }
  } else {
    reportError(
      "billing.withdrawal_operator_notice_failed",
      new Error("No FRAMEOS_SUPPORT_EMAIL or FRAMEOS_LEGAL_CONTACT_EMAIL to send the withdrawal to"),
      { accountId },
    );
  }

  await notifyPlanEvent({
    accountId,
    kind: "withdrawal_submitted",
    mode: config.mode,
    plan,
    refundBy: new Date(submittedAt.getTime() + withdrawalDays * dayMs),
    renewalStopped,
    submittedAt,
    subscriptionId: state.subscriptionRef,
  });

  return {
    created: true,
    withdrawal: {
      email: contact.email,
      name: input.name,
      submitted_at: submittedAt.toISOString(),
      until: state.until.toISOString(),
    },
  };
}
