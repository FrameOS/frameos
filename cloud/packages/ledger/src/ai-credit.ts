import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { accounts, aiSettlements, providerPayments } from "@frameos-cloud/db";
import { accountBalanceMicros } from "./balances";
import { customerAiReceivableCode, customerCreditsCode } from "./chart";
import { postEvent, type PostEventOptions } from "./kernel";
import { aiCreditEventTypes, type AiCreditMovement } from "./rules/ai-credit";
import { withSubscriptionLock } from "./subscriptions";
import { LedgerError, type LedgerExecutor } from "./types";

// Paid AI use (cloud/docs/billing.md "AI credit"). Two balances a customer:
//
//   owed     asset:receivable_ai:customer   AI used on credit, not paid yet
//   balance  liability:credits:customer     paid in advance, not used yet
//
// `settleAiCredit` nets one against the other after anything moves either, so
// at most one of them is above zero: balance is always used first, and what is
// owed is always what is truly unpaid. Everything here runs under the account's
// subscription lock, like the plans' payments, so a turn, a payment and an
// invoice being made never see each other half done.
//
// AI money reaches an invoice through `ai_settlements`, one row an invoice:
// AI use put on it (positive), or balance that pays part of a renewal
// (negative, held out of the balance until the invoice is paid or let go).

/** The smallest amount a card is charged (Stripe's minimum in dollars). */
export const minimumChargeMicros = 500_000n;
const centMicros = 10_000n;

/** How long a consumer has to change their mind about a prepayment. */
const withdrawalMs = 14 * 24 * 60 * 60 * 1000;

const floorCent = (micros: bigint) => (micros / centMicros) * centMicros;
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);

export interface AiCreditBalances {
  balanceMicros: bigint;
  owedMicros: bigint;
}

export async function readAiCredit(db: LedgerExecutor, accountId: string): Promise<AiCreditBalances> {
  const balance = await accountBalanceMicros(db, customerCreditsCode(accountId));
  const owed = await accountBalanceMicros(db, customerAiReceivableCode(accountId));
  // Already netted, but for the moment between two postings of one change.
  const net = balance - owed;
  return net >= 0n
    ? { balanceMicros: net, owedMicros: 0n }
    : { balanceMicros: 0n, owedMicros: -net };
}

async function move(
  tx: LedgerExecutor,
  accountId: string,
  movement: AiCreditMovement,
  amountMicros: bigint,
  options: PostEventOptions & { key?: string; occurredAt?: Date | undefined; settlementId?: string },
): Promise<void> {
  await postEvent(
    tx,
    {
      accountId,
      eventType: aiCreditEventTypes.moved,
      // Netting works from the balances as they are, so a repeat finds nothing
      // left to move; a hold is posted once per settlement.
      idempotencyKey: `ai_credit:${movement}:${options.key ?? randomUUID()}`,
      ...(options.occurredAt ? { occurredAt: options.occurredAt } : {}),
      payload: {
        amountMicros: amountMicros.toString(),
        movement,
        ...(options.settlementId ? { settlementId: options.settlementId } : {}),
      },
      source: "ai_credit",
      sourceRef: options.settlementId ?? null,
    },
    options,
  );
}

/** Pay what is owed from the balance, or turn an overpayment into balance. */
export async function settleAiCredit(
  db: LedgerExecutor,
  accountId: string,
  options: PostEventOptions & { occurredAt?: Date | undefined } = {},
): Promise<void> {
  await withSubscriptionLock(db, accountId, async (tx) => {
    const balance = await accountBalanceMicros(tx, customerCreditsCode(accountId));
    const owed = await accountBalanceMicros(tx, customerAiReceivableCode(accountId));
    if (owed > 0n && balance > 0n) {
      await move(tx, accountId, "usage", min(owed, balance), options);
    } else if (owed < 0n) {
      await move(tx, accountId, "overpaid", -owed, options);
    }
  });
}

export interface AiCreditState extends AiCreditBalances {
  /** The part of `owedMicros` used today (UTC): what the day's limit counts. */
  owedTodayMicros: bigint;
}

/** Where the account stands, for the gate and the usage page alike. */
export async function aiCreditState(
  db: LedgerExecutor,
  accountId: string,
  now: Date = new Date(),
): Promise<AiCreditState> {
  const balances = await readAiCredit(db, accountId);
  if (balances.owedMicros === 0n) {
    return { ...balances, owedTodayMicros: 0n };
  }
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const [row] = await db.execute<{ today: string }>(sql`
    select coalesce(sum(price_micros), 0)::text as today
      from ai_usage_records
     where account_id = ${accountId}
       and credential_source = 'platform'
       and metering_mode = 'live'
       and credited_at is null
       and occurred_at >= ${new Date(day).toISOString()}::timestamptz
       and occurred_at < ${new Date(day + 24 * 60 * 60 * 1000).toISOString()}::timestamptz
  `);
  // The oldest is paid first, so what is owed is the latest use.
  return { ...balances, owedTodayMicros: min(balances.owedMicros, BigInt(row?.today ?? "0")) };
}

// ---- Money in ----

export interface AiPaymentInput {
  accountId: string;
  /** Net of tax. */
  amountMicros: bigint;
  currency?: string | undefined;
  details?: Record<string, unknown> | undefined;
  mode: "live" | "test";
  occurredAt?: Date | undefined;
  paymentRef?: string | null | undefined;
  planCode?: string | null | undefined;
  post: boolean;
  provider: string;
  subscriptionId?: string | null | undefined;
  /** Collected with it, and ours to pay over. */
  taxMicros: bigint;
  transactionId: string;
}

async function insertPayment(
  tx: LedgerExecutor,
  input: AiPaymentInput,
  purpose: "ai_credit" | "ai_usage",
  creditMicros: bigint,
): Promise<boolean> {
  if (input.amountMicros < 0n || input.taxMicros < 0n) {
    throw new LedgerError("invalid_amount", "A payment cannot be negative");
  }
  const [row] = await tx
    .insert(providerPayments)
    .values({
      accountId: input.accountId,
      amountMicros: input.amountMicros,
      creditMicros,
      currency: input.currency ?? "USD",
      details: input.details ?? {},
      kind: "payment",
      mode: input.mode,
      occurredAt: input.occurredAt ?? new Date(),
      paymentRef: input.paymentRef ?? null,
      planCode: input.planCode ?? null,
      posted: input.post,
      provider: input.provider,
      purpose,
      subscriptionId: input.subscriptionId ?? null,
      taxMicros: input.taxMicros,
      taxRemittedBy: "us",
      transactionId: input.transactionId,
    })
    .onConflictDoNothing()
    .returning({ id: providerPayments.id });
  return Boolean(row);
}

/**
 * A customer paid in advance. The balance gets the payment less its tax and
 * less `feeMicros`, what the provider kept of it. Applied once a transaction.
 */
export async function applyAiPurchase(
  db: LedgerExecutor,
  input: AiPaymentInput & { feeMicros: bigint },
  options: PostEventOptions = {},
): Promise<{ applied: boolean; creditMicros: bigint }> {
  return withSubscriptionLock(db, input.accountId, async (tx) => {
    const creditMicros = input.post ? max(0n, input.amountMicros - input.feeMicros) : 0n;
    if (!(await insertPayment(tx, input, "ai_credit", creditMicros))) {
      return { applied: false, creditMicros };
    }
    if (input.post && input.amountMicros > 0n) {
      await postEvent(
        tx,
        {
          accountId: input.accountId,
          eventType: aiCreditEventTypes.purchased,
          idempotencyKey: `ai_credit:purchase:${input.provider}:${input.mode}:${input.transactionId}`,
          ...(input.occurredAt ? { occurredAt: input.occurredAt } : {}),
          payload: {
            amountMicros: input.amountMicros.toString(),
            feeMicros: min(input.feeMicros, input.amountMicros).toString(),
            paymentRef: input.transactionId,
            provider: input.provider,
            taxMicros: input.taxMicros.toString(),
          },
          source: "payments",
          sourceRef: input.transactionId,
        },
        options,
      );
      await settleAiCredit(tx, input.accountId, options);
    }
    return { applied: true, creditMicros };
  });
}

/** The AI use on an invoice was paid. Applied once a transaction. */
export async function applyAiPayment(
  db: LedgerExecutor,
  input: AiPaymentInput,
  options: PostEventOptions = {},
): Promise<{ applied: boolean }> {
  return withSubscriptionLock(db, input.accountId, async (tx) => {
    if (!(await insertPayment(tx, input, "ai_usage", 0n))) {
      return { applied: false };
    }
    if (input.post && input.amountMicros > 0n) {
      await postEvent(
        tx,
        {
          accountId: input.accountId,
          eventType: aiCreditEventTypes.paid,
          idempotencyKey: `ai_payment:${input.provider}:${input.mode}:${input.transactionId}`,
          ...(input.occurredAt ? { occurredAt: input.occurredAt } : {}),
          payload: {
            amountMicros: input.amountMicros.toString(),
            paymentRef: input.transactionId,
            provider: input.provider,
            taxMicros: input.taxMicros.toString(),
          },
          source: "payments",
          sourceRef: input.transactionId,
        },
        options,
      );
      await settleAiCredit(tx, input.accountId, options);
    }
    return { applied: true };
  });
}

type PaymentRow = typeof providerPayments.$inferSelect;

/** What earlier refunds of a prepayment took: balance, and in all. */
async function returnedOf(tx: LedgerExecutor, payment: PaymentRow, exceptRefund?: string) {
  const rows = payment.paymentRef
    ? await tx
        .select()
        .from(providerPayments)
        .where(
          and(
            eq(providerPayments.provider, payment.provider),
            eq(providerPayments.mode, payment.mode),
            eq(providerPayments.kind, "refund"),
            eq(providerPayments.purpose, "ai_credit"),
            eq(providerPayments.paymentRef, payment.paymentRef),
          ),
        )
    : [];
  const others = rows.filter((row) => row.transactionId !== exceptRefund);
  return {
    creditMicros: others.reduce((sum, row) => sum + row.creditMicros, 0n),
    netMicros: others.reduce((sum, row) => sum + row.amountMicros, 0n),
  };
}

/**
 * Book the refund of an AI payment, its `provider_payments` row just written
 * by applyProviderRefund under the lock. A prepayment's comes out of the
 * balance as far as that still holds it, then out of the fee kept from it,
 * and what is left was balance already used: revenue given back.
 */
export async function postAiRefund(
  tx: LedgerExecutor,
  payment: PaymentRow,
  refund: { amountMicros: bigint; occurredAt: Date; refundId: string; taxMicros: bigint },
  options: PostEventOptions,
): Promise<void> {
  const base = {
    accountId: payment.accountId,
    occurredAt: refund.occurredAt,
    source: "payments",
    sourceRef: refund.refundId,
  };
  const key = `${payment.provider}:${payment.mode}:${refund.refundId}`;
  const payload = {
    paymentRef: payment.transactionId,
    provider: payment.provider,
    refundRef: refund.refundId,
    taxMicros: refund.taxMicros.toString(),
  };
  if (payment.purpose === "ai_usage") {
    await postEvent(
      tx,
      {
        ...base,
        eventType: aiCreditEventTypes.paymentRefunded,
        idempotencyKey: `ai_payment_refund:${key}`,
        payload: { ...payload, amountMicros: refund.amountMicros.toString() },
      },
      options,
    );
    return;
  }
  const earlier = await returnedOf(tx, payment, refund.refundId);
  const { balanceMicros } = await readAiCredit(tx, payment.accountId);
  const creditMicros = min(
    refund.amountMicros,
    min(balanceMicros, max(0n, payment.creditMicros - earlier.creditMicros)),
  );
  const feeKept = max(
    0n,
    payment.amountMicros - payment.creditMicros - (earlier.netMicros - earlier.creditMicros),
  );
  const feeMicros = min(refund.amountMicros - creditMicros, feeKept);
  await tx
    .update(providerPayments)
    .set({ creditMicros })
    .where(
      and(
        eq(providerPayments.provider, payment.provider),
        eq(providerPayments.mode, payment.mode),
        eq(providerPayments.kind, "refund"),
        eq(providerPayments.transactionId, refund.refundId),
      ),
    );
  await postEvent(
    tx,
    {
      ...base,
      eventType: aiCreditEventTypes.returned,
      idempotencyKey: `ai_credit_return:${key}`,
      payload: {
        ...payload,
        creditMicros: creditMicros.toString(),
        feeMicros: feeMicros.toString(),
        usedMicros: (refund.amountMicros - creditMicros - feeMicros).toString(),
      },
    },
    options,
  );
}

export interface AiReturn {
  /** To refund on the card, tax included, a whole number of cents. */
  grossMicros: bigint;
  paymentRef: string | null;
  /** Handed back of that payment before, net of tax. */
  returnedMicros: bigint;
  transactionId: string;
}

/**
 * How the balance goes back to the card: the newest prepayments first, since
 * the oldest are used first. One made in the last 14 days gives its fee back
 * too (a consumer may withdraw from it, and then nothing is kept).
 */
export async function planAiReturn(
  tx: LedgerExecutor,
  accountId: string,
  scope: { mode: string; provider: string },
  now: Date = new Date(),
): Promise<AiReturn[]> {
  let { balanceMicros: left } = await readAiCredit(tx, accountId);
  if (left < centMicros) {
    return [];
  }
  const payments = await tx
    .select()
    .from(providerPayments)
    .where(
      and(
        eq(providerPayments.accountId, accountId),
        eq(providerPayments.provider, scope.provider),
        eq(providerPayments.mode, scope.mode),
        eq(providerPayments.kind, "payment"),
        eq(providerPayments.purpose, "ai_credit"),
        eq(providerPayments.posted, true),
      ),
    )
    .orderBy(desc(providerPayments.occurredAt), desc(providerPayments.createdAt));
  const result: AiReturn[] = [];
  for (const payment of payments) {
    if (left < centMicros) {
      break;
    }
    const earlier = await returnedOf(tx, payment);
    const credit = min(left, max(0n, payment.creditMicros - earlier.creditMicros));
    if (credit === 0n) {
      continue;
    }
    const recent = now.getTime() - payment.occurredAt.getTime() <= withdrawalMs;
    const fee = recent && earlier.netMicros === 0n ? payment.amountMicros - payment.creditMicros : 0n;
    const net = min(credit + fee, payment.amountMicros - earlier.netMicros);
    const gross = floorCent(
      (net * (payment.amountMicros + payment.taxMicros)) / payment.amountMicros,
    );
    if (gross > 0n) {
      result.push({
        grossMicros: gross,
        paymentRef: payment.paymentRef,
        returnedMicros: earlier.netMicros,
        transactionId: payment.transactionId,
      });
    }
    left -= credit;
  }
  return result;
}

// ---- AI money on an invoice ----

export type AiSettlement = typeof aiSettlements.$inferSelect;

export async function findAiSettlement(
  db: LedgerExecutor,
  scope: { invoiceId: string; mode: string; provider: string },
): Promise<AiSettlement | undefined> {
  const [row] = await db
    .select()
    .from(aiSettlements)
    .where(
      and(
        eq(aiSettlements.provider, scope.provider),
        eq(aiSettlements.mode, scope.mode),
        eq(aiSettlements.invoiceId, scope.invoiceId),
      ),
    )
    .limit(1);
  return row;
}

/**
 * Decide what goes on an invoice, once an invoice. AI use nothing else is
 * collecting, or for a renewal of `roomMicros` with none owed, the balance
 * towards it. Nothing is owed by an account that never turned credit on: the
 * end of a turn that ran past a prepaid balance stays ours until the next
 * prepayment. Null when there is nothing to put on it.
 */
export async function openAiSettlement(
  db: LedgerExecutor,
  input: {
    accountId: string;
    invoiceId: string | null;
    kind: "final" | "renewal";
    mode: string;
    provider: string;
    roomMicros?: bigint | undefined;
    subscriptionId: string | null;
  },
  options: PostEventOptions = {},
): Promise<AiSettlement | null> {
  return withSubscriptionLock(db, input.accountId, async (tx) => {
    if (input.invoiceId) {
      const existing = await findAiSettlement(tx, { ...input, invoiceId: input.invoiceId });
      if (existing) {
        return existing;
      }
    }
    await settleAiCredit(tx, input.accountId, options);
    const { balanceMicros, owedMicros } = await readAiCredit(tx, input.accountId);
    let amountMicros = 0n;
    if (owedMicros > 0n) {
      const [account] = await tx
        .select({ enabledAt: accounts.aiCreditEnabledAt })
        .from(accounts)
        .where(eq(accounts.id, input.accountId))
        .limit(1);
      const billable = floorCent(owedMicros - (await collectingMicros(tx, input.accountId)));
      if (account?.enabledAt && billable >= (input.kind === "final" ? minimumChargeMicros : centMicros)) {
        amountMicros = billable;
      }
    } else if (input.kind === "renewal" && balanceMicros > 0n) {
      const room = input.roomMicros ?? 0n;
      let use = floorCent(min(balanceMicros, room));
      // Leave nothing to pay, or enough for a card to be charged.
      if (use < room && room - use < minimumChargeMicros) {
        use = floorCent(room - minimumChargeMicros);
      }
      amountMicros = use > 0n ? -use : 0n;
    }
    if (amountMicros === 0n) {
      return null;
    }
    const [row] = await tx
      .insert(aiSettlements)
      .values({
        accountId: input.accountId,
        amountMicros,
        invoiceId: input.invoiceId,
        kind: input.kind,
        mode: input.mode,
        provider: input.provider,
        subscriptionId: input.subscriptionId,
      })
      .returning();
    if (!row) {
      throw new LedgerError("invalid_draft", "Failed to write the AI settlement");
    }
    if (amountMicros < 0n) {
      await move(tx, input.accountId, "renewal", -amountMicros, {
        ...options,
        key: row.id,
        settlementId: row.id,
      });
    }
    return row;
  });
}

/** AI use already on an invoice that is not paid (yet). */
async function collectingMicros(tx: LedgerExecutor, accountId: string): Promise<bigint> {
  const rows = await tx
    .select({ amountMicros: aiSettlements.amountMicros })
    .from(aiSettlements)
    .where(
      and(
        eq(aiSettlements.accountId, accountId),
        inArray(aiSettlements.status, ["open", "uncollectible"]),
        sql`${aiSettlements.amountMicros} > 0`,
      ),
    );
  return rows.reduce((sum, row) => sum + row.amountMicros, 0n);
}

/**
 * AI use on an invoice that could not be collected: given up on, or an
 * invoice of its own a card did not pay. A renewal's is the plan's to chase.
 */
export async function unpaidAiMicros(db: LedgerExecutor, accountId: string): Promise<bigint> {
  const rows = await db
    .select({ amountMicros: aiSettlements.amountMicros, kind: aiSettlements.kind, status: aiSettlements.status })
    .from(aiSettlements)
    .where(
      and(
        eq(aiSettlements.accountId, accountId),
        inArray(aiSettlements.status, ["open", "uncollectible"]),
        sql`${aiSettlements.amountMicros} > 0`,
      ),
    );
  return rows
    .filter((row) => row.status === "uncollectible" || row.kind === "final")
    .reduce((sum, row) => sum + row.amountMicros, 0n);
}

/** Note what the provider made of it. */
export async function noteAiSettlement(
  db: LedgerExecutor,
  id: string,
  ids: { invoiceId?: string | undefined; itemId?: string | undefined },
): Promise<void> {
  await db
    .update(aiSettlements)
    .set({ ...ids, updatedAt: new Date() })
    .where(eq(aiSettlements.id, id));
}

/**
 * The invoice was paid, voided or given up on. Balance held for one that was
 * not paid comes back; AI use on a voided one is free to go on the next.
 */
export async function closeAiSettlement(
  db: LedgerExecutor,
  settlement: AiSettlement,
  status: "paid" | "uncollectible" | "void",
  options: PostEventOptions = {},
): Promise<void> {
  await withSubscriptionLock(db, settlement.accountId, async (tx) => {
    const [row] = await tx
      .update(aiSettlements)
      .set({ status, updatedAt: new Date() })
      .where(
        and(
          eq(aiSettlements.id, settlement.id),
          // An invoice given up on can still be paid, or voided.
          inArray(aiSettlements.status, ["open", "uncollectible"]),
        ),
      )
      .returning();
    if (!row || row.amountMicros > 0n) {
      return;
    }
    if (status === "paid" && settlement.status === "uncollectible") {
      // Its hold went back when it was given up on.
      await move(tx, row.accountId, "renewal", -row.amountMicros, {
        ...options,
        key: `${row.id}:again`,
        settlementId: row.id,
      });
      await settleAiCredit(tx, row.accountId, options);
    } else if (status !== "paid" && settlement.status === "open") {
      await move(tx, row.accountId, "released", -row.amountMicros, {
        ...options,
        key: row.id,
        settlementId: row.id,
      });
      await settleAiCredit(tx, row.accountId, options);
    }
  });
}

/** Accounts that owe a chargeable amount, and the invoices still open. */
export async function openAiSettlements(
  db: LedgerExecutor,
  scope: { mode: string; provider: string },
): Promise<AiSettlement[]> {
  return db
    .select()
    .from(aiSettlements)
    .where(
      and(
        eq(aiSettlements.provider, scope.provider),
        eq(aiSettlements.mode, scope.mode),
        eq(aiSettlements.status, "open"),
      ),
    );
}

export async function accountsOwingAi(db: LedgerExecutor): Promise<string[]> {
  const rows = await db.execute<{ account_id: string }>(sql`
    select a.owner_account_id::text as account_id
      from ledger_accounts a
      join ledger_balances b on b.ledger_account_id = a.id
     where a.code like 'asset:receivable_ai:customer:%'
       and b.balance_micros >= ${minimumChargeMicros.toString()}::bigint
  `);
  return rows.map((row) => row.account_id);
}
