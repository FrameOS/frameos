import { eq } from "drizzle-orm";
import { accounts, aiSettlements } from "@frameos-cloud/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  accountBalanceMicros,
  accountsOwingAi,
  aiCreditState,
  applyAiPayment,
  applyAiPurchase,
  applyProviderPayment,
  applyProviderRefund,
  billingSettingKeys,
  checkAiCreditRespected,
  checkDailyCapRespected,
  checkLedgerIntegrity,
  closeAiSettlement,
  customerReceivableCode,
  markUsageRecordsCredited,
  openAiSettlement,
  planAiReturn,
  readAiCredit,
  recordAiUsage,
  reverseEntry,
  systemAccountCodes,
  writeBillingSetting,
} from "../../index";
import { createAccount, db, resetLedger } from "./helpers";

// Paid AI use through the books: used on credit, prepaid, put on an invoice,
// returned (cloud/docs/billing.md "AI credit").

afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});

beforeEach(async () => {
  await resetLedger();
  await writeBillingSetting(db, billingSettingKeys.aiMeteringMode, "live");
});

const scope = { mode: "live" as const, provider: "psp" };
const turnPrice = 575_120n;
const usd = (dollars: number) => BigInt(Math.round(dollars * 1_000_000));

async function customer(creditOn = true) {
  const accountId = await createAccount();
  if (creditOn) {
    await db.update(accounts).set({ aiCreditEnabledAt: new Date() }).where(eq(accounts.id, accountId));
  }
  return accountId;
}

let turns = 0;
async function use(accountId: string, count = 1, occurredAt?: Date) {
  let last: Awaited<ReturnType<typeof recordAiUsage>> | undefined;
  for (let index = 0; index < count; index += 1) {
    turns += 1;
    last = await recordAiUsage(db, {
      accountId,
      credentialSource: "platform",
      model: "gpt-5.6-terra",
      ...(occurredAt ? { occurredAt } : {}),
      surface: "scene_chat",
      turnId: `00000000-0000-4000-8000-${turns.toString(16).padStart(12, "0")}`,
      usage: { cachedInputTokens: 12_000, inputTokens: 52_000, outputTokens: 30_000 },
    });
  }
  return last!;
}

function purchase(accountId: string, overrides: Record<string, unknown> = {}) {
  return applyAiPurchase(db, {
    ...scope,
    accountId,
    amountMicros: usd(10),
    feeMicros: usd(0.59),
    paymentRef: "ch_1",
    post: true,
    taxMicros: usd(2.1),
    transactionId: "in_1",
    ...overrides,
  });
}

const settlement = (accountId: string, overrides: Record<string, unknown> = {}) =>
  openAiSettlement(db, {
    ...scope,
    accountId,
    invoiceId: "in_renewal",
    kind: "renewal",
    roomMicros: usd(1.99),
    subscriptionId: "sub_1",
    ...overrides,
  });

const consistent = async () =>
  expect(await checkLedgerIntegrity(db, { pendingEventGraceMs: 0 })).toEqual([]);

describe("prepaid balance", () => {
  it("holds the payment less Stripe's fee and the tax, and is used before credit", async () => {
    const accountId = await customer(false);
    expect(await purchase(accountId)).toEqual({ applied: true, creditMicros: usd(9.41) });
    expect((await purchase(accountId)).applied).toBe(false);
    expect(await readAiCredit(db, accountId)).toEqual({ balanceMicros: usd(9.41), owedMicros: 0n });
    expect(await accountBalanceMicros(db, systemAccountCodes.psp)).toBe(usd(12.1));
    expect(await accountBalanceMicros(db, systemAccountCodes.salesTax)).toBe(usd(2.1));
    // The customer bore the fee: it stands against the cost booked with it.
    expect(await accountBalanceMicros(db, systemAccountCodes.pspFees)).toBe(-usd(0.59));

    await use(accountId, 16);
    expect(await aiCreditState(db, accountId)).toEqual({
      balanceMicros: usd(9.41) - 16n * turnPrice,
      owedMicros: 0n,
      owedTodayMicros: 0n,
    });
    // The seventeenth runs past it: what is left is owed.
    await use(accountId);
    const owed = 17n * turnPrice - usd(9.41);
    expect(await aiCreditState(db, accountId)).toEqual({
      balanceMicros: 0n,
      owedMicros: owed,
      owedTodayMicros: owed,
    });
    await consistent();
  });

  it("pays what is owed first", async () => {
    const accountId = await customer();
    await use(accountId, 2);
    await purchase(accountId);
    expect(await readAiCredit(db, accountId)).toEqual({
      balanceMicros: usd(9.41) - 2n * turnPrice,
      owedMicros: 0n,
    });
    await consistent();
  });

  it("gets a credited turn back", async () => {
    const accountId = await customer();
    await purchase(accountId);
    const turn = await use(accountId);
    const charge = turn.entries.find((entry) => entry.entryType === "ai_usage_charge")!;
    await reverseEntry(db, { accountId, entryId: charge.id, reason: "Disputed", source: "admin" });
    await markUsageRecordsCredited(db, charge.id);
    expect((await readAiCredit(db, accountId)).balanceMicros).toBe(usd(9.41));
    await consistent();
  });

  it("is recorded and never spendable when a test payment does not post", async () => {
    const accountId = await customer();
    expect(await purchase(accountId, { post: false })).toEqual({ applied: true, creditMicros: 0n });
    expect((await readAiCredit(db, accountId)).balanceMicros).toBe(0n);
  });

  it("goes back to the card: the balance and its tax, with the fee within 14 days", async () => {
    const accountId = await customer();
    const occurredAt = new Date("2026-12-01T00:00:00.000Z");
    await purchase(accountId, { occurredAt });
    const early = await planAiReturn(db, accountId, scope, new Date("2026-12-10T00:00:00.000Z"));
    expect(early).toEqual([{ grossMicros: usd(12.1), paymentRef: "ch_1", returnedMicros: 0n, transactionId: "in_1" }]);
    const late = await planAiReturn(db, accountId, scope, new Date("2027-01-10T00:00:00.000Z"));
    // 9.41 of the 10.00, and its share of the tax, in whole cents.
    expect(late).toEqual([{ grossMicros: usd(11.38), paymentRef: "ch_1", returnedMicros: 0n, transactionId: "in_1" }]);

    // All of it back: the balance, the fee, the tax.
    await applyProviderRefund(db, {
      ...scope,
      accountId,
      amountMicros: usd(10),
      paymentTransactionId: "in_1",
      post: true,
      refundId: "re_1",
      taxMicros: usd(2.1),
    });
    expect(await readAiCredit(db, accountId)).toEqual({ balanceMicros: 0n, owedMicros: 0n });
    expect(await accountBalanceMicros(db, systemAccountCodes.psp)).toBe(0n);
    expect(await accountBalanceMicros(db, systemAccountCodes.pspFees)).toBe(0n);
    expect(await accountBalanceMicros(db, systemAccountCodes.salesTax)).toBe(0n);
    expect(await planAiReturn(db, accountId, scope)).toEqual([]);
    await consistent();
  });

  it("takes the newest purchases first, and books used balance handed back as revenue lost", async () => {
    const accountId = await customer();
    await purchase(accountId, { occurredAt: new Date("2026-10-01T00:00:00.000Z") });
    await purchase(accountId, {
      occurredAt: new Date("2026-11-01T00:00:00.000Z"),
      paymentRef: "ch_2",
      transactionId: "in_2",
    });
    await use(accountId, 10);
    const now = new Date("2026-12-29T00:00:00.000Z");
    const plan = await planAiReturn(db, accountId, scope, now);
    expect(plan.map((entry) => entry.transactionId)).toEqual(["in_2", "in_1"]);
    expect(plan[0]!.grossMicros).toBe(usd(11.38));
    expect(plan[1]!.grossMicros).toBeLessThan(usd(11.38));

    // A dispute takes both payments whole: 5.75 of it had been used.
    for (const [index, id] of ["in_1", "in_2"].entries()) {
      await applyProviderRefund(db, {
        ...scope,
        accountId,
        amountMicros: usd(10),
        paymentTransactionId: id,
        post: true,
        refundId: `dp_${index}`,
        taxMicros: usd(2.1),
      });
    }
    expect((await readAiCredit(db, accountId)).balanceMicros).toBe(0n);
    expect(await accountBalanceMicros(db, systemAccountCodes.revenueAiUsage)).toBe(0n);
    expect(await accountBalanceMicros(db, systemAccountCodes.psp)).toBe(0n);
    await consistent();
  });
});

describe("AI use on an invoice", () => {
  it("is put on it once, in whole cents, and paid", async () => {
    const accountId = await customer();
    await use(accountId, 3);
    expect(await accountsOwingAi(db)).toEqual([accountId]);
    const row = await settlement(accountId);
    expect(row?.amountMicros).toBe(usd(1.72));
    expect((await settlement(accountId))?.id).toBe(row?.id);
    // Nothing else may collect the same use.
    expect(await settlement(accountId, { invoiceId: null, kind: "final" })).toBeNull();
    // More use meanwhile is the next invoice's.
    await use(accountId);

    await applyAiPayment(db, {
      ...scope,
      accountId,
      amountMicros: usd(1.72),
      post: true,
      taxMicros: usd(0.36),
      transactionId: "in_renewal:ai",
    });
    await closeAiSettlement(db, row!, "paid");
    expect((await readAiCredit(db, accountId)).owedMicros).toBe(4n * turnPrice - usd(1.72));
    await consistent();
  });

  it("is free for the next one once voided, and not once given up on", async () => {
    const accountId = await customer();
    await use(accountId, 2);
    const first = (await settlement(accountId))!;
    await closeAiSettlement(db, first, "void");
    const second = (await settlement(accountId, { invoiceId: "in_2" }))!;
    expect(second.amountMicros).toBe(usd(1.15));
    await closeAiSettlement(db, second, "uncollectible");
    expect(await settlement(accountId, { invoiceId: "in_3" })).toBeNull();
  });

  it("is never put on one for an account that did not turn credit on", async () => {
    const accountId = await customer(false);
    await use(accountId);
    expect(await settlement(accountId)).toBeNull();
  });

  it("becomes balance when it was paid for twice", async () => {
    const accountId = await customer();
    await use(accountId, 2);
    const row = (await settlement(accountId))!;
    await purchase(accountId);
    await applyAiPayment(db, {
      ...scope,
      accountId,
      amountMicros: row.amountMicros,
      post: true,
      taxMicros: 0n,
      transactionId: "in_renewal:ai",
    });
    expect((await readAiCredit(db, accountId)).balanceMicros).toBe(
      usd(9.41) - 2n * turnPrice + row.amountMicros,
    );
    await consistent();
  });
});

describe("balance towards a renewal", () => {
  it("pays the plan's price, and the period still costs all of it", async () => {
    const accountId = await customer(false);
    await purchase(accountId);
    const row = (await settlement(accountId))!;
    expect(row.amountMicros).toBe(-usd(1.99));
    expect((await readAiCredit(db, accountId)).balanceMicros).toBe(usd(7.42));
    await applyProviderPayment(db, {
      ...scope,
      accountId,
      amountMicros: 0n,
      creditMicros: usd(1.99),
      periodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      periodStart: new Date(),
      planCode: "maker",
      post: true,
      subscriptionId: "sub_1",
      transactionId: "in_renewal",
    });
    await closeAiSettlement(db, row, "paid");
    expect(await accountBalanceMicros(db, customerReceivableCode(accountId))).toBe(0n);
    expect(await accountBalanceMicros(db, systemAccountCodes.deferredSubscriptions)).toBe(usd(1.99));
    await consistent();
  });

  it("never leaves less than a card can be charged", async () => {
    const accountId = await customer(false);
    await purchase(accountId, { amountMicros: usd(2.3), feeMicros: usd(0.4), taxMicros: 0n });
    // 1.90 of 1.99 would leave nine cents.
    expect((await settlement(accountId))?.amountMicros).toBe(-usd(1.49));
  });

  it("comes back when the invoice is let go, and goes again if it is paid after all", async () => {
    const accountId = await customer(false);
    await purchase(accountId);
    const row = (await settlement(accountId))!;
    await closeAiSettlement(db, row, "uncollectible");
    expect((await readAiCredit(db, accountId)).balanceMicros).toBe(usd(9.41));
    await closeAiSettlement(db, row, "uncollectible");
    expect((await readAiCredit(db, accountId)).balanceMicros).toBe(usd(9.41));
    const [given] = await db.select().from(aiSettlements).where(eq(aiSettlements.id, row.id));
    await closeAiSettlement(db, given!, "paid");
    expect((await readAiCredit(db, accountId)).balanceMicros).toBe(usd(7.42));
    await consistent();
  });
});

describe("the limits, checked at night", () => {
  it("counts today's use apart from older debt", async () => {
    const accountId = await customer();
    await use(accountId, 2, new Date(Date.now() - 3 * 24 * 60 * 60 * 1000));
    await use(accountId);
    expect(await aiCreditState(db, accountId)).toMatchObject({
      owedMicros: 3n * turnPrice,
      owedTodayMicros: turnPrice,
    });
  });

  it("lets a day run past the cap on prepaid balance, not on credit", async () => {
    const accountId = await customer();
    await purchase(accountId);
    await use(accountId, 4);
    expect(await checkDailyCapRespected(db, { dailyCapMicros: 0n })).toEqual([]);
    const other = await customer();
    await use(other, 4);
    expect(await checkDailyCapRespected(db, { dailyCapMicros: usd(1) })).toHaveLength(1);
    expect(await checkAiCreditRespected(db, { monthlyCapMicros: usd(3) })).toEqual([]);
    expect(await checkAiCreditRespected(db, { monthlyCapMicros: usd(1) })).toHaveLength(1);
  });
});
