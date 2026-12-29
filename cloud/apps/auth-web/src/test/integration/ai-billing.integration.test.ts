// Paid AI use through Stripe (cloud/docs/billing.md "AI credit"): credit
// charged with a renewal or as a plan ends, a balance paid in advance, spent
// and returned, and the gate that reads both. The ledger package proves the
// accounting (its ai-credit tests); this proves what Stripe is asked for and
// that what it says is booked once.
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import {
  accounts,
  aiSettlements,
  createDb,
  providerPayments,
  providerSubscriptions,
  upsertAccountFromIdentity,
} from "@frameos-cloud/db";
import {
  accountBalanceMicros,
  billingSettingKeys,
  checkLedgerIntegrity,
  readAiCredit,
  recordAiUsage,
  systemAccountCodes,
  writeBillingSetting,
} from "@frameos-cloud/ledger";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PUT as putCredit } from "../../../app/api/account/ai/credit/route";
import { POST as postTopUp } from "../../../app/api/account/ai/credit/checkout/route";
import { POST as postReturn } from "../../../app/api/account/ai/credit/refund/route";
import { GET as getAi } from "../../../app/api/account/ai/route";
import { POST as postCheckout } from "../../../app/api/account/plan/checkout/route";
import { GET as getCheckoutReturn } from "../../../app/api/account/plan/checkout/return/route";
import { GET as getInvoices } from "../../../app/api/account/plan/invoices/route";
import { POST as postWebhook } from "../../../app/api/webhooks/stripe/route";
import { resolveAiAccess } from "../../lib/ai/api-key";
import { inFlightSpendMicros, releaseTurnSpend, reserveTurnSpend } from "../../lib/ai/spend-reservations";
import { reconcileAiBilling } from "../../lib/ai-billing";
import { cancelForErasure, syncPlans } from "../../lib/billing-provider";
import { resetRateLimitForTests } from "../../lib/rate-limit";
import { createSession, sessionCookieName } from "../../lib/session";
import { stripeSetup, webhookEvents } from "../../lib/stripe";
import { serveStripeFake, StripeFake, type RunningStripeFake, type StripeFakeOptions } from "../stripe-fake";

const cookieJar = vi.hoisted(() => new Map<string, string>());

vi.mock("../../lib/posthog-capture", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  capturePostHogEvent: async () => undefined,
}));

vi.mock("../../lib/email", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendEmail: async () => undefined,
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar.get(name);
      return value === undefined ? undefined : { name, value };
    },
  }),
  headers: async () => new Headers(),
}));

const baseUrl = "http://localhost:3000";
const webhookSecret = "whsec_integration";
const db = createDb();
const usd = (value: number) => BigInt(Math.round(value * 1_000_000));
/** A turn of 52k/30k tokens on gpt-5.6-terra at the suite's 30% margin. */
const turnPrice = 575_120n;
let fake: StripeFake;
let server: RunningStripeFake;
let clock: Date;
let users = 0;
let turns = 0;

beforeAll(async () => {
  server = await serveStripeFake(() => fake);
});

afterAll(async () => {
  await server.close();
  await db.$client.end({ timeout: 5 });
});

function useFake(options: Partial<StripeFakeOptions> = {}) {
  fake = new StripeFake({ feeFixed: 0, feePercent: 0, now: () => clock, webhookSecret, ...options });
  fake.webhookEndpoints = [
    {
      enabled_events: [...webhookEvents],
      id: "we_fake",
      object: "webhook_endpoint",
      status: "enabled",
      url: `${baseUrl}/api/webhooks/stripe`,
    },
  ];
}

async function seed() {
  await db.execute(sql`
    INSERT INTO ledger_account_groups ("code", "name", "sort_order") VALUES
      ('assets', 'Assets', 10), ('liabilities', 'Liabilities', 20),
      ('equity', 'Equity', 30), ('revenue', 'Revenue', 40),
      ('cost_of_revenue', 'Cost of revenue', 50),
      ('operating_expenses', 'Operating expenses', 60)
    ON CONFLICT ("code") DO NOTHING
  `);
  await db.execute(sql`
    INSERT INTO ledger_accounts ("code", "type", "normal_side", "group_id")
    SELECT v.code, v.type, v.normal_side, g.id FROM (VALUES
      ('asset:psp:main', 'asset', 'debit', 'assets'),
      ('liability:deferred:subscriptions', 'liability', 'credit', 'liabilities'),
      ('liability:sales_tax', 'liability', 'credit', 'liabilities'),
      ('liability:accrued:openai', 'liability', 'credit', 'liabilities'),
      ('revenue:subscriptions', 'revenue', 'credit', 'revenue'),
      ('revenue:ai_usage', 'revenue', 'credit', 'revenue'),
      ('expense:cogs:openai', 'expense', 'debit', 'cost_of_revenue'),
      ('expense:psp_fees', 'expense', 'debit', 'cost_of_revenue')
    ) AS v(code, type, normal_side, group_code)
    JOIN ledger_account_groups g ON g.code = v.group_code
    ON CONFLICT ("code") DO NOTHING
  `);
  await db.execute(sql`
    INSERT INTO billing_plans ("code", "name", "price_micros", "margin_basis_points", "entitlements")
    VALUES ('payg', 'Free', 0, 10000, '{"frames": 20}'::jsonb)
    ON CONFLICT ("code") DO NOTHING
  `);
  // Other files truncate the prices the migrations wrote.
  await db.execute(sql`
    INSERT INTO ai_model_prices ("model", "input_micros_per_mtok", "cached_input_micros_per_mtok",
      "output_micros_per_mtok", "cache_write_micros_per_mtok", "effective_from")
    SELECT 'gpt-5.6-terra', 2000000, 200000, 12000000, 2500000, '1970-01-01T00:00:00Z'
    WHERE NOT EXISTS (SELECT 1 FROM ai_model_prices WHERE model = 'gpt-5.6-terra')
  `);
}

beforeEach(async () => {
  resetRateLimitForTests();
  cookieJar.clear();
  const tables = await db.execute<{ tablename: string }>(
    sql`select tablename from pg_tables where schemaname = 'public' and tablename not in ('schema_migrations', 'ai_model_prices')`,
  );
  await db.execute(sql.raw(`TRUNCATE TABLE ${tables.map((row) => `"${row.tablename}"`).join(", ")} CASCADE`));
  await seed();
  await writeBillingSetting(db, billingSettingKeys.aiMeteringMode, "live");
  process.env.STRIPE_SECRET_KEY = "sk_test_integration";
  process.env.STRIPE_WEBHOOK_SECRET = webhookSecret;
  process.env.STRIPE_API_URL = server.url;
  process.env.STRIPE_TEST_LEDGER = "1";
  process.env.STRIPE_TEST_OPEN = "1";
  process.env.AI_CREDIT_OPEN = "1";
  delete process.env.STRIPE_MODE;
  clock = new Date();
  useFake();
});

afterEach(() => {
  for (const key of [
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
    "STRIPE_API_URL",
    "STRIPE_TEST_LEDGER",
    "STRIPE_TEST_OPEN",
    "AI_CREDIT_OPEN",
  ]) {
    delete process.env[key];
  }
});

function config() {
  return stripeSetup().config!;
}

async function signIn({ superadmin = false } = {}) {
  users += 1;
  const identity = { providerIssuer: "https://accounts.google.com", providerSubject: `ai-user-${users}` };
  const { accountId } = await upsertAccountFromIdentity(db, {
    ...identity,
    displayName: `AI Tester ${users}`,
    email: `ai-${users}@example.com`,
    emailVerified: true,
    providerKey: "google",
  });
  if (superadmin) {
    await db.update(accounts).set({ isSuperadmin: true }).where(eq(accounts.id, accountId));
  }
  cookieJar.set(sessionCookieName, await createSession(db, { accountId, ...identity }));
  return accountId;
}

function request(method: string, path: string, body?: Record<string, unknown>) {
  return new NextRequest(new URL(path, baseUrl), {
    ...(body ? { body: JSON.stringify(body) } : {}),
    headers: { "content-type": "application/json", origin: baseUrl },
    method,
  });
}

/** Deliver what Stripe has sent; every notice twice when asked. */
async function deliver(times = 1) {
  const statuses: number[] = [];
  const deliveries = fake.takeDeliveries();
  for (let round = 0; round < times; round += 1) {
    for (const { body, signature } of deliveries) {
      const response = await postWebhook(
        new NextRequest(new URL("/api/webhooks/stripe", baseUrl), {
          body,
          headers: { "content-type": "application/json", "stripe-signature": signature },
          method: "POST",
        }),
      );
      statuses.push(response.status);
    }
  }
  return statuses;
}

const allFine = (statuses: number[]) => expect(statuses.filter((status) => status !== 200)).toEqual([]);

async function buy(accountId: string, plan = "private-5") {
  await syncPlans(db, config(), {
    headline: "FrameOS Cloud",
    privacyPolicyUrl: `${baseUrl}/legal/privacy`,
    returnUrl: `${baseUrl}/account/usage`,
    termsOfServiceUrl: `${baseUrl}/legal/terms`,
    webhookUrl: `${baseUrl}/api/webhooks/stripe`,
  });
  const response = await postCheckout(request("POST", "/api/account/plan/checkout", { plan }));
  const { checkout_url: url } = (await response.json()) as { checkout_url: string };
  fake.completeCheckout(url.split("/").pop()!);
  allFine(await deliver());
  const [row] = await db
    .select()
    .from(providerSubscriptions)
    .where(eq(providerSubscriptions.accountId, accountId));
  return row!.subscriptionId;
}

async function customer(options: { credit?: boolean; plan?: string } = {}) {
  const accountId = await signIn();
  const subscriptionId = await buy(accountId, options.plan);
  if (options.credit !== false) {
    expect((await setCredit(true)).status).toBe(200);
  }
  return { accountId, subscriptionId };
}

async function setCredit(enabled: boolean) {
  const response = await putCredit(request("PUT", "/api/account/ai/credit", { enabled }));
  return { body: (await response.json()) as { error?: string }, status: response.status };
}

async function use(accountId: string, count = 1, source: "platform" | "shared" = "platform") {
  for (let index = 0; index < count; index += 1) {
    turns += 1;
    await recordAiUsage(db, {
      accountId,
      credentialSource: source,
      model: "gpt-5.6-terra",
      surface: "scene_chat",
      turnId: `00000000-0000-4000-9000-${String(turns).padStart(12, "0")}`,
      usage: { cachedInputTokens: 12_000, inputTokens: 52_000, outputTokens: 30_000 },
    });
  }
}

async function topUp(dollars: number) {
  const response = await postTopUp(request("POST", "/api/account/ai/credit/checkout", { dollars }));
  const body = (await response.json()) as { checkout_url?: string; error?: string };
  return { ...body, sessionId: body.checkout_url?.split("/").pop() ?? "", status: response.status };
}

async function pay(dollars: number) {
  const { sessionId } = await topUp(dollars);
  fake.completeCheckout(sessionId);
  allFine(await deliver(2));
}

/** The period ran out and Stripe made the draft; its hour is still running. */
function draftRenewal(subscriptionId: string) {
  clock = fake.subscriptions.get(subscriptionId)!.periodEnd;
  return fake.renew(subscriptionId, { draft: true })!;
}

const payments = (kind = "payment") =>
  db.select().from(providerPayments).where(eq(providerPayments.kind, kind)).orderBy(providerPayments.createdAt);

const settlements = () => db.select().from(aiSettlements).orderBy(aiSettlements.createdAt);

const consistent = async () => expect(await checkLedgerIntegrity(db, { pendingEventGraceMs: 0 })).toEqual([]);

const psp = () => accountBalanceMicros(db, systemAccountCodes.psp);

const gateEnv = () => ({
  ...process.env,
  FRAMEOS_AI_CHAT_OPENAI_API_KEY: "sk-shared",
  FRAMEOS_AI_SHARED_KEY_ACCESS: "all",
});

const gate = (accountId: string) =>
  resolveAiAccess(db, accountId, { env: gateEnv(), surface: "scene_chat" });

describe("AI on credit", () => {
  it("is charged with the renewal, on one invoice, once", async () => {
    useFake({ taxPercent: 21 });
    const { accountId, subscriptionId } = await customer();
    await use(accountId, 2);
    const invoiceId = draftRenewal(subscriptionId);
    allFine(await deliver(2));
    // Two turns are $1.15024: whole cents go on the invoice.
    expect(fake.invoices.get(invoiceId)!.lines.map((line) => line.amount)).toEqual([500, 115]);

    // What is used after the line was made waits for the next renewal.
    await use(accountId);
    fake.finalize(invoiceId);
    allFine(await deliver(2));

    const [first, plan, ai] = await payments();
    expect(first?.purpose).toBe("plan");
    expect(plan).toMatchObject({ amountMicros: usd(5), purpose: "plan", taxMicros: usd(1.05) });
    expect(ai).toMatchObject({ amountMicros: usd(1.15), purpose: "ai_usage", taxMicros: usd(0.24) });
    expect(ai?.paymentRef).toBe(plan?.paymentRef);
    expect(await payments()).toHaveLength(3);
    expect(await settlements()).toMatchObject([{ kind: "renewal", status: "paid" }]);
    expect((await readAiCredit(db, accountId)).owedMicros).toBe(3n * turnPrice - usd(1.15));
    expect(await psp()).toBe(usd(6.05) + usd(7.44));
    await consistent();

    // The customer sees the one invoice they paid.
    const list = (await (
      await getInvoices(request("GET", "/api/account/plan/invoices"))
    ).json()) as { invoices: Record<string, unknown>[] };
    expect(list.invoices).toHaveLength(2);
  });

  it("splits a refund of such an invoice between the plan and the AI use", async () => {
    const { accountId, subscriptionId } = await customer();
    await use(accountId, 9); // $5.17608
    const invoiceId = draftRenewal(subscriptionId);
    await deliver();
    fake.finalize(invoiceId);
    allFine(await deliver());
    fake.refund(invoiceId, { amount: 1017 });
    allFine(await deliver(2));
    const refunds = await payments("refund");
    expect(refunds.map((row) => [row.purpose, row.amountMicros]).sort()).toEqual([
      ["ai_usage", usd(5.17)],
      ["plan", usd(5)],
    ]);
    expect(await psp()).toBe(usd(5));
    await consistent();
  });

  it("goes on the next invoice when this one was charged without it", async () => {
    const { accountId, subscriptionId } = await customer();
    await use(accountId, 2);
    const invoiceId = draftRenewal(subscriptionId);
    fake.finalize(invoiceId);
    // The notice of the draft arrives after the hour.
    allFine(await deliver());
    expect(fake.invoices.get(invoiceId)!.lines).toHaveLength(1);
    expect((await readAiCredit(db, accountId)).owedMicros).toBe(2n * turnPrice);
    // A day into the period the nightly job charges it by itself.
    expect((await reconcileAiBilling(db, config(), { now: new Date(clock.getTime() + 3_600_000) })).charged).toBe(0);
    const late = await reconcileAiBilling(db, config(), { now: new Date(clock.getTime() + 2 * 86_400_000) });
    expect(late).toEqual({ charged: 1, failures: [] });
    allFine(await deliver(2));
    expect((await readAiCredit(db, accountId)).owedMicros).toBe(2n * turnPrice - usd(1.15));
    await consistent();
  });

  it("is charged the day a cancelled plan ends", async () => {
    const { accountId, subscriptionId } = await customer();
    await use(accountId, 2);
    fake.subscriptions.get(subscriptionId)!.cancel_at_period_end = true;
    clock = fake.subscriptions.get(subscriptionId)!.periodEnd;
    fake.renew(subscriptionId);
    allFine(await deliver(2));
    allFine(await deliver(2)); // what the charge itself gave rise to
    expect(await settlements()).toMatchObject([
      { amountMicros: usd(1.15), kind: "final", status: "paid" },
    ]);
    expect(await psp()).toBe(usd(6.15));
    expect((await gate(accountId)).ok).toBe(true); // the free allowance is theirs again
    await consistent();
  });

  it("stops while such a charge is unpaid, and goes on once it is", async () => {
    const { accountId, subscriptionId } = await customer();
    await use(accountId, 2);
    fake.subscriptions.get(subscriptionId)!.cancel_at_period_end = true;
    clock = fake.subscriptions.get(subscriptionId)!.periodEnd;
    fake.cardDeclines = true;
    fake.renew(subscriptionId);
    allFine(await deliver());
    await deliver();
    const [owed] = await settlements();
    expect(owed).toMatchObject({ kind: "final", status: "open" });
    expect((await readAiCredit(db, accountId)).owedMicros).toBe(2n * turnPrice);
    // Asking again makes no second invoice.
    await reconcileAiBilling(db, config());
    expect(await settlements()).toHaveLength(1);
    await use(accountId, 2, "shared"); // past the free $1 a day
    const refused = await gate(accountId);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.refusal.detail).toContain("unpaid");
    }

    fake.cardDeclines = false;
    fake.payInvoice(owed!.invoiceId!);
    allFine(await deliver());
    expect((await settlements())[0]?.status).toBe("paid");
    await consistent();
  });

  it("is settled before an account is deleted", async () => {
    const { accountId } = await customer();
    await use(accountId, 2);
    expect(await cancelForErasure(db, stripeSetup(), accountId)).toBe(1);
    expect(await settlements()).toMatchObject([{ kind: "final", status: "paid" }]);
    await consistent();
  });
});

describe("a balance paid in advance", () => {
  // Stripe takes 2.9% and 30 cents.
  const fees = { feeFixed: 30, feePercent: 2.9 };

  it("is the payment less Stripe's fee and the VAT", async () => {
    useFake({ ...fees, taxPercent: 21 });
    const { accountId } = await customer({ credit: false });
    await pay(10);
    const [fee] = (await payments("fee")).slice(-1);
    const { balanceMicros } = await readAiCredit(db, accountId);
    expect(balanceMicros).toBe(usd(10) - fee!.amountMicros);
    expect(balanceMicros).toBeLessThan(usd(10));
    expect((await payments()).filter((row) => row.purpose === "ai_credit")).toHaveLength(1);
    await consistent();
  });

  it("waits for Stripe to say what the fee was", async () => {
    useFake(fees);
    const { accountId } = await customer({ credit: false });
    const { sessionId } = await topUp(10);
    fake.unsettled = true;
    const back = new URL(fake.completeCheckout(sessionId));
    const landed = await getCheckoutReturn(new NextRequest(back));
    expect(new URL(landed.headers.get("location")!).searchParams.get("topup")).toBe("pending");
    expect((await deliver()).some((status) => status >= 500)).toBe(true);
    expect((await readAiCredit(db, accountId)).balanceMicros).toBe(0n);
    fake.unsettled = false;
    const again = await getCheckoutReturn(new NextRequest(back));
    expect(new URL(again.headers.get("location")!).searchParams.get("topup")).toBe("active");
    expect((await readAiCredit(db, accountId)).balanceMicros).toBeGreaterThan(usd(9));
    await consistent();
  });

  it("pays towards the renewal", async () => {
    const { accountId, subscriptionId } = await customer({ credit: false });
    await pay(5);
    const invoiceId = draftRenewal(subscriptionId);
    allFine(await deliver(2));
    const held = fake.invoices.get(invoiceId)!.lines[1]!.amount;
    expect(held).toBeLessThan(0);
    fake.finalize(invoiceId);
    allFine(await deliver(2));
    expect((await readAiCredit(db, accountId)).balanceMicros).toBe(usd(5) + BigInt(held) * 10_000n);
    // The plan is paid whole: part by the card, part from the balance.
    expect(await psp()).toBe(usd(10) + usd(5) + BigInt(held) * 10_000n);
    expect(await accountBalanceMicros(db, systemAccountCodes.deferredSubscriptions)).toBe(usd(10));
    await consistent();
  });

  it("is let go again when the renewal is voided", async () => {
    const { accountId, subscriptionId } = await customer({ credit: false });
    await pay(5);
    const invoiceId = draftRenewal(subscriptionId);
    await deliver();
    expect((await readAiCredit(db, accountId)).balanceMicros).toBeLessThan(usd(5));
    fake.closeInvoice(invoiceId, "void");
    allFine(await deliver(2));
    expect((await readAiCredit(db, accountId)).balanceMicros).toBe(usd(5));
    await consistent();
  });

  it("goes back to the card, once however often it is asked for", async () => {
    const { accountId } = await customer({ credit: false });
    await pay(10);
    await use(accountId, 2);
    const answers = await Promise.all(
      [1, 2].map(() => postReturn(request("POST", "/api/account/ai/credit/refund"))),
    );
    expect(answers.some((answer) => answer.status === 200)).toBe(true);
    allFine(await deliver(2));
    const refunded = [...fake.refunds.values()].reduce((sum, refund) => sum + (refund["amount"] as number), 0);
    expect(refunded).toBe(884); // $10.00 less $1.15024, in whole cents
    expect((await readAiCredit(db, accountId)).balanceMicros).toBeLessThan(10_000n);
    expect((await postReturn(request("POST", "/api/account/ai/credit/refund"))).status).toBe(409);
    await consistent();
  });

  it("stays while a reply that is paid for from it is running", async () => {
    const { accountId } = await customer({ credit: false });
    await pay(10);
    reserveTurnSpend(accountId, "running");
    const refused = await postReturn(request("POST", "/api/account/ai/credit/refund"));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "ai_in_use" });
    expect(fake.refunds.size).toBe(0);
    releaseTurnSpend("running");
    expect((await postReturn(request("POST", "/api/account/ai/credit/refund"))).status).toBe(200);
    // Nothing is held once it has gone.
    expect(inFlightSpendMicros(accountId)).toBe(0n);
  });

  it("goes back before an account is deleted", async () => {
    const { accountId } = await customer({ credit: false });
    await pay(10);
    await cancelForErasure(db, stripeSetup(), accountId);
    expect([...fake.refunds.values()].map((refund) => refund["amount"])).toEqual([1000]);
    await consistent();
  });

  it("is for paying customers, in the amounts offered", async () => {
    await signIn();
    expect(await topUp(10)).toMatchObject({ error: "plan_required", status: 409 });
    await customer({ credit: false });
    expect(await topUp(7)).toMatchObject({ error: "invalid_amount", status: 400 });
  });
});

describe("the gate past the free allowance", () => {
  async function spendAllowance(accountId: string) {
    await use(accountId, 2, "shared"); // $1.15 of $1 a day
  }

  it("says what to do next, and goes on once it is done", async () => {
    const accountId = await signIn();
    await spendAllowance(accountId);
    const free = await gate(accountId);
    expect(free).toMatchObject({ ok: false, refusal: { allowance: "shared", reason: "daily_cap_reached" } });
    expect(!free.ok && free.refusal.detail).toContain("take a paid plan");
    expect(await setCredit(true)).toMatchObject({ body: { error: "plan_required" }, status: 409 });

    await buy(accountId);
    const plan = await gate(accountId);
    expect(!plan.ok && plan.refusal.detail).toContain("turn on AI credit");
    expect((await setCredit(true)).status).toBe(200);
    expect(await gate(accountId)).toMatchObject({
      budget: { capMicros: usd(10) },
      credentials: { source: "platform" },
      ok: true,
    });

    // Turned off again: what is owed stays owed, and nothing new starts.
    await use(accountId);
    expect((await setCredit(false)).status).toBe(200);
    expect((await gate(accountId)).ok).toBe(false);
    expect((await readAiCredit(db, accountId)).owedMicros).toBe(turnPrice);
  });

  it("holds credit to $10 a day, which a balance lifts", async () => {
    const { accountId } = await customer();
    await spendAllowance(accountId);
    await use(accountId, 18); // $10.35
    const refused = await gate(accountId);
    expect(refused).toMatchObject({
      ok: false,
      refusal: { allowance: "credit", capMicros: "10000000", reason: "daily_cap_reached" },
    });
    await pay(25);
    expect(await gate(accountId)).toMatchObject({ credentials: { source: "platform" }, ok: true });
    await consistent();
  });

  it("holds credit to $100 until it is paid", async () => {
    const { accountId } = await customer();
    await spendAllowance(accountId);
    await writeBillingSetting(db, billingSettingKeys.paygMonthlyCapMicros, "5000000");
    await use(accountId, 9); // $5.18
    expect(await gate(accountId)).toMatchObject({
      ok: false,
      refusal: { allowance: "credit", capMicros: "5000000", reason: "monthly_cap_reached" },
    });
  });

  it("stops at the end of a balance when credit is off", async () => {
    const { accountId } = await customer({ credit: false });
    await spendAllowance(accountId);
    await pay(5);
    expect(await gate(accountId)).toMatchObject({
      budget: { capMicros: usd(5), overdraftMicros: 0n },
      ok: true,
    });
  });

  it("is closed to everybody but operators until it opens", async () => {
    delete process.env.AI_CREDIT_OPEN;
    const { accountId } = await customer({ credit: false });
    await spendAllowance(accountId);
    expect((await setCredit(true)).status).toBe(503);
    const refused = await gate(accountId);
    expect(!refused.ok && refused.refusal.detail).not.toContain("AI credit");
    const page = (await (await getAi(request("GET", "/api/account/ai"))).json()) as {
      credit: { offered: boolean };
    };
    expect(page.credit.offered).toBe(false);
  });
});

