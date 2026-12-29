import {
  customerAiReceivableCode,
  customerCreditsCode,
  customerReceivableCode,
  systemAccountCodes,
} from "../chart";
import { parseMicros } from "../money";
import {
  LedgerError,
  type EntryDraft,
  type FinancialEventRecord,
  type PostingDraft,
  type PostingRule,
} from "../types";

// Paid AI use, as accounting (ai-credit.ts, cloud/docs/billing.md "AI
// credit"). A turn debits asset:receivable_ai:customer:<id> (ai-usage.ts);
// these are how that is paid for.
//
//   'ai_credit.purchased'   a customer paid in advance
//     Dr asset:psp:main                     amount + tax
//     Cr liability:credits:customer:<id>    amount - fee
//     Cr expense:psp_fees                   fee
//     Cr liability:sales_tax                tax
//   The fee is Stripe's own for this payment, which 'payment.fee' books as a
//   cost: the customer bears it, so it comes off that cost and not into income.
//
//   'ai_credit.moved'   balance used, by `movement`
//     usage      Dr credits        Cr receivable_ai   AI use drew on it
//     overpaid   Dr receivable_ai  Cr credits         more was paid than owed
//     renewal    Dr credits        Cr receivable      it pays part of a renewal
//     released   Dr receivable     Cr credits         that invoice was not paid
//
//   'ai_credit.returned'   a prepayment refunded
//     Dr liability:credits:customer:<id>    the balance given back
//     Dr expense:psp_fees                   the fee, where that is given back too
//     Dr revenue:ai_usage                   balance that was already used
//     Dr liability:sales_tax                tax
//     Cr asset:psp:main                     the sum
//
//   'ai_payment.received'   the AI use on an invoice was paid
//     Dr asset:psp:main                     amount + tax
//     Cr asset:receivable_ai:customer:<id>  amount
//     Cr liability:sales_tax                tax
//
//   'ai_payment.refunded'   and handed back
//     Dr revenue:ai_usage                   amount
//     Dr liability:sales_tax                tax
//     Cr asset:psp:main                     amount + tax
export const aiCreditEventTypes = {
  moved: "ai_credit.moved",
  paid: "ai_payment.received",
  paymentRefunded: "ai_payment.refunded",
  purchased: "ai_credit.purchased",
  returned: "ai_credit.returned",
} as const;

export type AiCreditMovement = "overpaid" | "released" | "renewal" | "usage";

function accountOf(event: FinancialEventRecord): string {
  if (!event.accountId) {
    throw new LedgerError("invalid_draft", "AI credit must name the account it belongs to");
  }
  return event.accountId;
}

function micros(event: FinancialEventRecord, key: string): bigint {
  const value = parseMicros(event.payload[key] ?? 0, key);
  if (value < 0n) {
    throw new LedgerError("invalid_amount", `${key} cannot be negative`);
  }
  return value;
}

function draft(
  event: FinancialEventRecord,
  entryType: string,
  description: string,
  legs: PostingDraft[],
): EntryDraft[] {
  const { paymentRef, provider, refundRef, settlementId } = event.payload;
  return [
    {
      description,
      entryType,
      metadata: Object.fromEntries(
        Object.entries({ paymentRef, provider, refundRef, settlementId }).filter(
          ([, value]) => value !== undefined,
        ),
      ),
      occurredAt: event.occurredAt,
      postings: legs.filter((leg) => leg.amountMicros > 0n),
    },
  ];
}

const debit = (accountCode: string, amountMicros: bigint): PostingDraft => ({
  accountCode,
  amountMicros,
  direction: "debit",
});
const credit = (accountCode: string, amountMicros: bigint): PostingDraft => ({
  accountCode,
  amountMicros,
  direction: "credit",
});

export const aiCreditPurchasedRule: PostingRule = {
  build(event) {
    const account = accountOf(event);
    const amount = micros(event, "amountMicros");
    const fee = micros(event, "feeMicros");
    const tax = micros(event, "taxMicros");
    if (fee > amount) {
      throw new LedgerError("invalid_amount", "The fee cannot exceed the payment");
    }
    return draft(event, "ai_credit_purchase", "Paid into the AI balance", [
      debit(systemAccountCodes.psp, amount + tax),
      credit(customerCreditsCode(account), amount - fee),
      credit(systemAccountCodes.pspFees, fee),
      credit(systemAccountCodes.salesTax, tax),
    ]);
  },
  name: "ai_credit_purchased",
  version: 1,
};

export const aiCreditMovedRule: PostingRule = {
  build(event) {
    const account = accountOf(event);
    const amount = micros(event, "amountMicros");
    const credits = customerCreditsCode(account);
    const owed = customerAiReceivableCode(account);
    const plans = customerReceivableCode(account);
    switch (event.payload["movement"] as AiCreditMovement) {
      case "usage":
        return draft(event, "ai_credit_used", "AI use paid from the balance", [
          debit(credits, amount),
          credit(owed, amount),
        ]);
      case "overpaid":
        return draft(event, "ai_credit_overpaid", "Added back to the AI balance", [
          debit(owed, amount),
          credit(credits, amount),
        ]);
      case "renewal":
        return draft(event, "ai_credit_renewal", "Balance used for the plan's renewal", [
          debit(credits, amount),
          credit(plans, amount),
        ]);
      case "released":
        return draft(event, "ai_credit_released", "Balance back from an unpaid renewal", [
          debit(plans, amount),
          credit(credits, amount),
        ]);
      default:
        throw new LedgerError(
          "invalid_draft",
          `Unknown AI credit movement ${String(event.payload["movement"])}`,
        );
    }
  },
  name: "ai_credit_moved",
  version: 1,
};

export const aiCreditReturnedRule: PostingRule = {
  build(event) {
    const account = accountOf(event);
    const balance = micros(event, "creditMicros");
    const fee = micros(event, "feeMicros");
    const used = micros(event, "usedMicros");
    const tax = micros(event, "taxMicros");
    return draft(event, "ai_credit_return", "AI balance returned", [
      debit(customerCreditsCode(account), balance),
      debit(systemAccountCodes.pspFees, fee),
      debit(systemAccountCodes.revenueAiUsage, used),
      debit(systemAccountCodes.salesTax, tax),
      credit(systemAccountCodes.psp, balance + fee + used + tax),
    ]);
  },
  name: "ai_credit_returned",
  version: 1,
};

export const aiPaymentReceivedRule: PostingRule = {
  build(event) {
    const account = accountOf(event);
    const amount = micros(event, "amountMicros");
    const tax = micros(event, "taxMicros");
    return draft(event, "ai_usage_payment", "AI use paid", [
      debit(systemAccountCodes.psp, amount + tax),
      credit(customerAiReceivableCode(account), amount),
      credit(systemAccountCodes.salesTax, tax),
    ]);
  },
  name: "ai_payment_received",
  version: 1,
};

export const aiPaymentRefundedRule: PostingRule = {
  build(event) {
    accountOf(event);
    const amount = micros(event, "amountMicros");
    const tax = micros(event, "taxMicros");
    return draft(event, "ai_usage_refund", "AI use refunded", [
      debit(systemAccountCodes.revenueAiUsage, amount),
      debit(systemAccountCodes.salesTax, tax),
      credit(systemAccountCodes.psp, amount + tax),
    ]);
  },
  name: "ai_payment_refunded",
  version: 1,
};
