import { eq } from "drizzle-orm";
import {
  accountAiUsage,
  accountBalanceMicros,
  customerAiReceivableCode,
  customerReceivableCode,
  customerStatement,
  listPlans,
  readAccountPlan,
  readBillingSettings,
  recentAccountAiTurns,
  sharedAiSpend,
  utcDayWindow,
  utcMonthWindow,
} from "@frameos-cloud/ledger";
import { accounts } from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import { recordAuditEvent } from "../../../../src/lib/audit";
import { csrfResponse } from "../../../../src/lib/csrf";
import {
  jsonError,
  readJsonObject,
  requireDatabase,
} from "../../../../src/lib/device-flow";
import { accountCapView, resolveAiCredentials } from "../../../../src/lib/ai/api-key";
import { readPaidAi } from "../../../../src/lib/ai/paid-credit";
import { topUpDollars } from "../../../../src/lib/ai-billing";
import { rateLimitResponse } from "../../../../src/lib/rate-limit";
import { readSession } from "../../../../src/lib/session";

export const runtime = "nodejs";

// The account's own view of its AI usage, and the switch that turns it off
// (cloud/docs/accounting-todo.md §5.1, §5.2).
//
// GET is everything /account/ai renders: this month and last, the breakdown
// by surface, the recent turns, the allowance and where today and the month
// stand against it, and the current plan. Deliberately its own route rather than more of
// /api/account/usage — that payload is the "can I still do X" answer an agent
// polls, and it has no business carrying a hundred turn rows.
//
// PUT flips the switch. Audited in both directions, because "when did AI stop
// working for me" is a support question and the answer has to be findable.

export async function GET(request: NextRequest) {
  const limited = await rateLimitResponse(request, "account:ai", {
    limit: 120,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const session = await readSession();
  if (!session?.accountId) {
    return jsonError("login_required", 401);
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }
  const accountId = session.accountId;
  const now = new Date();
  const dayWindow = utcDayWindow(now);
  const receivable = customerReceivableCode(accountId);
  const [[account], thisMonth, lastMonth, today, turns, settings, plan, plans, owed, credentials, statement, aiStatement] =
    await Promise.all([
      db
        .select({ aiDisabledAt: accounts.aiDisabledAt })
        .from(accounts)
        .where(eq(accounts.id, accountId))
        .limit(1),
      accountAiUsage(db, accountId, utcMonthWindow(now)),
      accountAiUsage(db, accountId, utcMonthWindow(now, -1)),
      accountAiUsage(db, accountId, dayWindow),
      recentAccountAiTurns(db, accountId, { limit: 20 }),
      readBillingSettings(db),
      readAccountPlan(db, accountId),
      listPlans(db),
      // What the books say they owe for their plan: the only number that
      // includes a subscription charge, a credit or a reversal (§9.2 item 11).
      // AI use has a receivable of its own, below.
      accountBalanceMicros(db, receivable),
      // Which key the next turn would run on decides which cap applies to
      // it (§5.3): the shared keys have the free allowance, "our money".
      resolveAiCredentials(db, accountId),
      customerStatement(db, receivable, { limit: 1000 }),
      customerStatement(db, customerAiReceivableCode(accountId), { limit: 1000 }),
    ]);
  if (!account) {
    return jsonError("login_required", 401);
  }
  const paid = await readPaidAi(db, accountId, settings, { now });
  const cap = accountCapView(credentials, settings);
  // Against the free allowance count the turns on the shared keys alone.
  const free =
    cap.allowance === "shared" && credentials
      ? await sharedAiSpend(db, accountId, credentials.model, now)
      : null;

  return NextResponse.json(
    {
      cap: {
        // "shared": the operator's free allowance on the shared keys, not a
        // limit on anything the account owes. "billable": their own, which
        // has no monthly line ("0").
        allowance: cap.allowance,
        daily_micros: cap.dailyCapMicros.toString(),
        month_micros: (free?.monthMicros ?? thisMonth.chargeableMicros).toString(),
        month_resets_at: utcMonthWindow(now).until.toISOString(),
        monthly_micros: cap.monthlyCapMicros.toString(),
        // When today's number goes back to zero. Named rather than implied:
        // "resets at midnight" is ambiguous in a way a timestamp is not
        // (§8.12 is the open question about whose midnight it should be).
        resets_at: dayWindow.until.toISOString(),
        today_micros: (free?.dayMicros ?? today.chargeableMicros).toString(),
      },
      balance: {
        // Positive = owed to us; negative = a credit in their favour.
        receivable_micros: (owed + paid.state.owedMicros).toString(),
        // The statement lines that are not metered turns — subscription
        // charges, credits, refunds, write-offs — newest first, the last ten:
        // the turns are `turns`; these are the rest of what the balance is
        // made of.
        recent_lines: [...statement.lines, ...aiStatement.lines]
          .filter((line) => line.entryType !== "ai_usage_charge")
          .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
          .slice(-10)
          .reverse()
          .map((line) => ({
            amount_micros: line.amountMicros.toString(),
            description: line.description,
            direction: line.direction,
            id: line.entryId,
            occurred_at: line.occurredAt.toISOString(),
          })),
      },
      // Paid use past the free allowance (cloud/docs/billing.md "AI credit").
      credit: {
        balance_micros: paid.state.balanceMicros.toString(),
        daily_limit_micros: paid.dailyCapMicros.toString(),
        enabled: paid.creditOn,
        monthly_limit_micros: paid.monthlyCapMicros.toString(),
        offered: paid.offered,
        owed_micros: paid.state.owedMicros.toString(),
        owed_today_micros: paid.state.owedTodayMicros.toString(),
        plan: paid.plan,
        // When what is owed is charged: with the renewal, or as the plan ends.
        renews_at: paid.renewsAt?.toISOString() ?? null,
        top_up_dollars: topUpDollars,
        unpaid_invoice: paid.unpaidInvoice,
      },
      enabled: account.aiDisabledAt === null,
      margin_basis_points: settings.marginBasisPoints,
      // 'shadow' means measured and priced but charged to nobody. Every
      // number below is real; only the billing is not, and a UI that does not
      // say so is telling people they owe money they do not.
      metering_mode: settings.meteringMode,
      months: {
        current: serializeUsage(thisMonth),
        previous: serializeUsage(lastMonth),
      },
      plan: {
        cancel_at: plan.cancelAt?.toISOString() ?? null,
        code: plan.plan.code,
        name: plan.plan.name,
        next_plan_code: plan.nextPlanCode,
        price_micros: plan.plan.priceMicros.toString(),
        subscribed: plan.subscribed,
      },
      plans: plans
        .filter((entry) => entry.public)
        .map((entry) => ({
          code: entry.code,
          description: entry.description,
          entitlements: entry.entitlements,
          name: entry.name,
          period: entry.period,
          price_micros: entry.priceMicros.toString(),
        })),
      turns: turns.map((turn) => ({
        chat_id: turn.chatId,
        credited: turn.credited,
        list_cost_micros: turn.listCostMicros.toString(),
        micros: turn.chargeableMicros.toString(),
        model: turn.model,
        occurred_at: turn.occurredAt.toISOString(),
        own_key: turn.ownKey,
        surface: turn.surface,
      })),
    },
    { headers: { "cache-control": "no-store" } },
  );
}

function serializeUsage(usage: Awaited<ReturnType<typeof accountAiUsage>>) {
  return {
    micros: usage.chargeableMicros.toString(),
    own_key_only: usage.ownKeyOnly,
    surfaces: usage.buckets.map((bucket) => ({
      credential_source: bucket.credentialSource,
      list_cost_micros: bucket.listCostMicros.toString(),
      micros: bucket.chargeableMicros.toString(),
      surface: bucket.surface,
      turns: bucket.turns,
    })),
    turns: usage.turns,
  };
}

export async function PUT(request: NextRequest) {
  const csrf = csrfResponse(request);
  if (csrf) {
    return csrf;
  }
  const limited = await rateLimitResponse(request, "account:ai-toggle", {
    limit: 30,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const session = await readSession();
  if (!session?.accountId) {
    return jsonError("login_required", 401);
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }
  const body = await readJsonObject(request);
  if (typeof body.enabled !== "boolean") {
    return jsonError("invalid_request", 400, {
      detail: "enabled must be true or false",
    });
  }

  const enabled = body.enabled;
  await db
    .update(accounts)
    // A timestamp rather than a boolean: "since when" is worth having for
    // free, and null is the only state that means "on".
    .set({ aiDisabledAt: enabled ? null : new Date() })
    .where(eq(accounts.id, session.accountId));

  await recordAuditEvent(db, {
    accountId: session.accountId,
    actor: { accountId: session.accountId, kind: "account" },
    eventType: enabled ? "account.ai_enabled" : "account.ai_disabled",
    target: { accountId: session.accountId, kind: "account" },
  });

  return NextResponse.json({ enabled }, { headers: { "cache-control": "no-store" } });
}
