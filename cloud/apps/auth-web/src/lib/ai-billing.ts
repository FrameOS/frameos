import { and, eq, gte, sql } from "drizzle-orm";
import { aiUsageRecords, providerPayments, type createDb } from "@frameos-cloud/db";
import {
  accountsOwingAi,
  applyAiPayment,
  applyAiPurchase,
  applyProviderFee,
  closeAiSettlement,
  findAiSettlement,
  minimumChargeMicros,
  noteAiSettlement,
  openAiSettlement,
  openAiSettlements,
  planAiReturn,
  readAiCredit,
  type AiSettlement,
} from "@frameos-cloud/ledger";
import {
  applyRefund,
  BillingError,
  completePaymentDetails,
  feeMicrosIn,
  latestProviderSubscription,
  postsToLedger,
} from "./billing-provider";
import {
  addAiInvoiceLine,
  aiPurposes,
  centsToMicros,
  chargeInvoice,
  createAiInvoice,
  createTopUpSession,
  invoiceCharge,
  refundCharge,
  retrieveInvoice,
  retrieveSubscription,
  stripeProvider,
  type StripeCheckoutFacts,
  type StripeConfig,
  type StripeFetch,
  type StripeInvoiceFacts,
} from "./stripe";

// AI money at Stripe (cloud/docs/billing.md "AI credit"). The ledger decides
// how much (packages/ledger ai-credit.ts); this puts it on invoices, takes
// payments into the balance and gives the balance back.
//
//   a renewal      Stripe makes the invoice as a draft and says so; one line is
//                  added before it is charged: the AI use owed, or balance that
//                  pays part of the plan.
//   a plan's end   an invoice of its own for what is still owed, charged at
//                  once. The same for use a renewal went by without.
//   a top-up       a checkout for one payment, into the balance less Stripe's
//                  fee once Stripe says what that was.
//   a return       refunds of the top-ups, the newest first.
//
// Every step is keyed by our own settlement row, so a webhook that comes twice
// or a process that died between two calls ends with one line on one invoice.

type Database = ReturnType<typeof createDb>;

/** What a payment into the balance may be, in dollars. */
export const topUpDollars = [5, 10, 25, 50, 100] as const;

/** AI use is software as a service, like the plans (Stripe Tax's code). */
const aiTaxCode = "txcd_10103000";

const cents = (micros: bigint) => Number(micros / 10_000n);
const scopeOf = (config: StripeConfig) => ({ mode: config.mode, provider: stripeProvider });

function customerOf(row: { customerId: string | null } | undefined): string | null {
  return row?.customerId ?? null;
}

// ---- A renewal's invoice ----

/**
 * Put AI use, or balance, on a renewal's invoice while it is a draft. Stripe
 * holds the draft about an hour, and longer while this has not answered.
 */
export async function settleOnRenewal(
  db: Database,
  config: StripeConfig,
  invoice: StripeInvoiceFacts,
  accountId: string,
  fetchImpl?: StripeFetch,
): Promise<void> {
  if (
    !postsToLedger(config.mode) ||
    invoice.status !== "draft" ||
    invoice.billingReason !== "subscription_cycle" ||
    !invoice.customerId
  ) {
    return;
  }
  const settlement = await openAiSettlement(db, {
    ...scopeOf(config),
    accountId,
    invoiceId: invoice.id,
    kind: "renewal",
    roomMicros: centsToMicros(Math.max(0, invoice.untaxedCents)),
    subscriptionId: invoice.subscriptionId,
  });
  if (!settlement || settlement.itemId || settlement.status !== "open") {
    return;
  }
  try {
    const itemId = await addAiInvoiceLine(
      config,
      {
        amountCents: cents(settlement.amountMicros),
        customerId: invoice.customerId,
        description: settlement.amountMicros > 0n ? "AI use past the free allowance" : "Paid from your AI balance",
        idempotencyKey: `frameos-ai-line:${settlement.id}`,
        invoiceId: invoice.id,
        taxCode: aiTaxCode,
      },
      fetchImpl,
    );
    await noteAiSettlement(db, settlement.id, { itemId });
  } catch (error) {
    // Charged without the line: it goes on the next one. Whether it is there
    // is asked of the invoice, since the answer to the call may be what failed.
    const now = await retrieveInvoice(config, invoice.id, fetchImpl);
    if (now.status !== "draft" && now.ai.paidCents === 0 && now.ai.balanceCents === 0) {
      await closeAiSettlement(db, settlement, "void");
      return;
    }
    throw error;
  }
}

/**
 * The AI use on a paid invoice, booked; and its settlement closed whatever
 * became of the invoice. `invoice` is one a subscription made, or our own.
 */
export async function applyInvoiceAi(
  db: Database,
  config: StripeConfig,
  invoice: StripeInvoiceFacts,
  input: { accountId: string; planCode?: string | null; subscriptionId: string | null },
): Promise<void> {
  const own = invoice.purpose === aiPurposes.usage;
  if (invoice.paid && invoice.ai.paidCents > 0) {
    await applyAiPayment(db, {
      ...scopeOf(config),
      accountId: input.accountId,
      amountMicros: centsToMicros(invoice.ai.paidCents - invoice.ai.taxCents),
      currency: invoice.currency,
      details: {
        billing_reason: invoice.billingReason,
        ...(invoice.number ? { invoice_number: invoice.number } : {}),
      },
      occurredAt: invoice.paidAt ?? undefined,
      planCode: input.planCode ?? null,
      post: postsToLedger(config.mode),
      subscriptionId: input.subscriptionId,
      taxMicros: centsToMicros(invoice.ai.taxCents),
      transactionId: own ? invoice.id : aiPaymentId(invoice.id),
    });
  }
  const status =
    invoice.status === "paid" || invoice.status === "void" || invoice.status === "uncollectible"
      ? invoice.status
      : null;
  if (!status) {
    return;
  }
  const settlement = await findAiSettlement(db, { ...scopeOf(config), invoiceId: invoice.id });
  if (settlement) {
    await closeAiSettlement(db, settlement, status);
  }
}

/** The payment row of the AI use on a plan's invoice. */
export function aiPaymentId(invoiceId: string): string {
  return `${invoiceId}:ai`;
}

// ---- An invoice of its own ----

async function finishFinal(
  db: Database,
  config: StripeConfig,
  settlement: AiSettlement,
  fetchImpl?: StripeFetch,
): Promise<StripeInvoiceFacts | null> {
  const subscription = await latestProviderSubscription(db, config.mode, settlement.accountId);
  const customerId = customerOf(subscription);
  if (!subscription || !customerId) {
    return null;
  }
  let { invoiceId } = settlement;
  if (!invoiceId) {
    // The card the plan was paid with stays with the customer after it ends.
    const { defaultPaymentMethodId } = await retrieveSubscription(config, subscription.subscriptionId, fetchImpl);
    invoiceId = await createAiInvoice(
      config,
      {
        accountId: settlement.accountId,
        customerId,
        idempotencyKey: `frameos-ai-invoice:${settlement.id}`,
        paymentMethodId: defaultPaymentMethodId,
      },
      fetchImpl,
    );
    await noteAiSettlement(db, settlement.id, { invoiceId });
  }
  if (!settlement.itemId) {
    const itemId = await addAiInvoiceLine(
      config,
      {
        amountCents: cents(settlement.amountMicros),
        customerId,
        description: "AI use past the free allowance",
        idempotencyKey: `frameos-ai-line:${settlement.id}`,
        invoiceId,
        taxCode: aiTaxCode,
      },
      fetchImpl,
    );
    await noteAiSettlement(db, settlement.id, { itemId });
  }
  const invoice = await chargeInvoice(config, invoiceId, fetchImpl);
  await applyOwnInvoice(db, config, invoice, settlement.accountId, fetchImpl);
  return invoice;
}

/** An invoice made here for AI use alone, as it stands at Stripe now. */
export async function applyOwnInvoice(
  db: Database,
  config: StripeConfig,
  invoice: StripeInvoiceFacts,
  accountId: string,
  fetchImpl?: StripeFetch,
): Promise<void> {
  await applyInvoiceAi(db, config, invoice, { accountId, subscriptionId: null });
  if (!invoice.paid) {
    return;
  }
  const [payment] = await db
    .select()
    .from(providerPayments)
    .where(
      and(
        eq(providerPayments.provider, stripeProvider),
        eq(providerPayments.mode, config.mode),
        eq(providerPayments.kind, "payment"),
        eq(providerPayments.transactionId, invoice.id),
      ),
    )
    .limit(1);
  if (payment && !payment.paymentRef) {
    // The payment stands without its fee, which the nightly job books.
    await completePaymentDetails(db, config, payment, fetchImpl).catch(() => false);
  }
}

/**
 * Charge now what the account owes for AI and no invoice is collecting: its
 * plan has ended, or is about to with the account. Null when nothing is owed.
 */
export async function chargeOwedAi(
  db: Database,
  config: StripeConfig,
  accountId: string,
  fetchImpl?: StripeFetch,
): Promise<StripeInvoiceFacts | null> {
  if (!postsToLedger(config.mode)) {
    return null;
  }
  const subscription = await latestProviderSubscription(db, config.mode, accountId);
  if (!customerOf(subscription)) {
    return null;
  }
  const settlement = await openAiSettlement(db, {
    ...scopeOf(config),
    accountId,
    invoiceId: null,
    kind: "final",
    subscriptionId: subscription?.subscriptionId ?? null,
  });
  return settlement ? finishFinal(db, config, settlement, fetchImpl) : null;
}

const dayMs = 24 * 60 * 60 * 1000;

/**
 * Owed since before the running period, a day into it: the renewal's draft was
 * gone before its line could be added. What was used since waits for the next.
 */
async function missedARenewal(
  db: Database,
  row: { accountId: string; currentPeriodStart: Date | null },
  now: Date,
): Promise<boolean> {
  const start = row.currentPeriodStart;
  if (!start || now.getTime() - start.getTime() < dayMs) {
    return false;
  }
  const [since] = await db
    .select({ micros: sql<string>`coalesce(sum(${aiUsageRecords.priceMicros}), 0)::text` })
    .from(aiUsageRecords)
    .where(
      and(
        eq(aiUsageRecords.accountId, row.accountId),
        eq(aiUsageRecords.credentialSource, "platform"),
        gte(aiUsageRecords.occurredAt, start),
      ),
    );
  const { owedMicros } = await readAiCredit(db, row.accountId);
  return owedMicros - BigInt(since?.micros ?? "0") >= minimumChargeMicros;
}

const running = new Set(["active", "trialing", "past_due", "unpaid", "scheduled_cancel"]);

/**
 * The nightly safety net: finish invoices a crash left half made, note what
 * became of the open ones, and charge what an ended plan or a missed renewal
 * left owed.
 */
export async function reconcileAiBilling(
  db: Database,
  config: StripeConfig,
  options: { fetchImpl?: StripeFetch | undefined; now?: Date | undefined } = {},
): Promise<{ charged: number; failures: { accountId: string; error: unknown }[] }> {
  const failures: { accountId: string; error: unknown }[] = [];
  let charged = 0;
  if (!postsToLedger(config.mode)) {
    return { charged, failures };
  }
  const { fetchImpl, now = new Date() } = options;
  for (const settlement of await openAiSettlements(db, scopeOf(config))) {
    const { accountId } = settlement;
    try {
      const invoice = settlement.invoiceId
        ? await retrieveInvoice(config, settlement.invoiceId, fetchImpl)
        : null;
      if (settlement.kind === "final" && (!invoice || invoice.status === "draft")) {
        await finishFinal(db, config, settlement, fetchImpl);
      } else if (invoice?.status === "draft") {
        await settleOnRenewal(db, config, invoice, accountId, fetchImpl);
      } else if (invoice) {
        await (invoice.subscriptionId
          ? applyInvoiceAi(db, config, invoice, { accountId, subscriptionId: invoice.subscriptionId })
          : applyOwnInvoice(db, config, invoice, accountId, fetchImpl));
      }
    } catch (error) {
      failures.push({ accountId, error });
    }
  }
  for (const accountId of await accountsOwingAi(db)) {
    try {
      const subscription = await latestProviderSubscription(db, config.mode, accountId);
      if (!subscription) {
        continue;
      }
      if (!running.has(subscription.status) || (await missedARenewal(db, subscription, now))) {
        charged += (await chargeOwedAi(db, config, accountId, fetchImpl)) ? 1 : 0;
      }
    } catch (error) {
      failures.push({ accountId, error });
    }
  }
  return { charged, failures };
}

// ---- Paying in advance ----

export async function startTopUp(
  db: Database,
  config: StripeConfig,
  input: { accountId: string; cancelUrl: string; dollars: number; idempotencyKey: string; returnUrl: string },
  fetchImpl?: StripeFetch,
): Promise<{ url: string }> {
  if (!(topUpDollars as readonly number[]).includes(input.dollars)) {
    throw new BillingError("invalid_amount", 400, "Pick one of the amounts offered.");
  }
  if (!postsToLedger(config.mode)) {
    throw new BillingError("ai_credit_not_available", 503, "Paid AI use is not available here.");
  }
  const customerId = customerOf(await latestProviderSubscription(db, config.mode, input.accountId));
  if (!customerId) {
    throw new BillingError("plan_required", 409, "Take a paid plan first. The balance is paid with the same card.");
  }
  const separator = input.returnUrl.includes("?") ? "&" : "?";
  return createTopUpSession(
    config,
    {
      accountId: input.accountId,
      amountCents: input.dollars * 100,
      cancelUrl: input.cancelUrl,
      customerId,
      idempotencyKey: input.idempotencyKey,
      productName: "AI balance, FrameOS Cloud",
      successUrl: `${input.returnUrl}${separator}session_id={CHECKOUT_SESSION_ID}`,
      taxCode: aiTaxCode,
    },
    fetchImpl,
  );
}

/**
 * A paid top-up, into the balance less what Stripe kept. Refuses to guess
 * that: until Stripe has settled the charge this fails, and the webhook that
 * asked comes again.
 */
export async function applyTopUp(
  db: Database,
  config: StripeConfig,
  session: StripeCheckoutFacts,
  fetchImpl?: StripeFetch,
): Promise<{ accountId: string; paid: boolean }> {
  const accountId = session.accountId?.toLowerCase();
  if (!accountId) {
    throw new BillingError("not_ours", 422, `Checkout ${session.id} was not started from this service`);
  }
  if (session.paymentStatus !== "paid") {
    return { accountId, paid: false };
  }
  // Whose customer it is was fixed by the plan's checkout; metadata is not
  // proof enough to put money on an account.
  const subscription = await latestProviderSubscription(db, config.mode, accountId);
  if (!subscription?.customerId || subscription.customerId !== session.customerId) {
    throw new BillingError("unknown_account", 422, `Checkout ${session.id} names no customer of ours`);
  }
  if (session.currency !== "USD") {
    throw new BillingError("currency_mismatch", 422, `Checkout ${session.id} was paid in ${session.currency}`);
  }
  const charge = session.invoiceId ? await invoiceCharge(config, session.invoiceId, fetchImpl) : null;
  const feeMicros = charge?.fee ? feeMicrosIn(charge.fee, session.currency) : null;
  if (!session.invoiceId || !charge?.fee || feeMicros === null) {
    throw new BillingError("not_settled", 503, `Checkout ${session.id} is paid, and Stripe has not settled it yet`);
  }
  const post = postsToLedger(config.mode);
  const taxMicros = centsToMicros(session.taxCents);
  const common = {
    ...scopeOf(config),
    accountId,
    currency: session.currency,
    occurredAt: session.created ?? undefined,
    paymentRef: charge.chargeId,
    post,
    // No subscription's: the plan's first payment is found by that.
    subscriptionId: null,
  };
  await applyAiPurchase(db, {
    ...common,
    amountMicros: centsToMicros(session.amountCents) - taxMicros,
    details: { checkout: session.id },
    feeMicros,
    taxMicros,
    transactionId: session.invoiceId,
  });
  await applyProviderFee(db, {
    ...common,
    amountMicros: feeMicros,
    details: {
      invoice: session.invoiceId,
      settlement: {
        amount_minor: charge.fee.amountMinor,
        currency: charge.fee.currency,
        exchange_rate: charge.fee.exchangeRate,
      },
    },
    feeId: charge.fee.balanceTransactionId,
  });
  return { accountId, paid: true };
}

/**
 * Give the whole balance back to the card it came from. The key names the
 * state the amount was worked out from, so a second press is the same refund.
 */
export async function returnAiBalance(
  db: Database,
  config: StripeConfig,
  accountId: string,
  fetchImpl?: StripeFetch,
): Promise<{ pending: boolean; refundedMicros: bigint }> {
  let pending = false;
  let refundedMicros = 0n;
  for (const part of await planAiReturn(db, accountId, scopeOf(config))) {
    if (!part.paymentRef) {
      throw new BillingError("not_settled", 503, "A payment is still being settled. Try again in a day.");
    }
    const refund = await refundCharge(
      config,
      {
        amountCents: cents(part.grossMicros),
        chargeId: part.paymentRef,
        idempotencyKey: `frameos-ai-return:${part.transactionId}:${part.returnedMicros}`,
      },
      fetchImpl,
    );
    if (refund.status === "failed" || refund.status === "canceled") {
      throw new BillingError("refund_failed", 502, "The card did not take the refund. Write to us and we will sort it out.");
    }
    pending ||= (await applyRefund(db, config, refund, fetchImpl)).pending;
    refundedMicros += part.grossMicros;
  }
  return { pending, refundedMicros };
}
