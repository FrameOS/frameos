import type { NextRequest, NextResponse } from "next/server";
import { accounts, type createDb } from "@frameos-cloud/db";
import { readBillingSettings } from "@frameos-cloud/ledger";
import { eq } from "drizzle-orm";
import { readPaidAi, type PaidAi } from "./ai/paid-credit";
import { BillingError } from "./billing-provider";
import { csrfResponse } from "./csrf";
import { jsonError, requireDatabase } from "./device-flow";
import { reportError } from "./log";
import { rateLimitResponse } from "./rate-limit";
import { readSession } from "./session";
import { StripeApiError } from "./stripe";

type Database = ReturnType<typeof createDb>;

/**
 * The door the AI credit's three changes share: a person in a browser, never
 * a script's bearer, since each of them moves the person's money or lets it be
 * moved. A refusal from Stripe is answered in words, with nothing charged.
 */
export async function withAiCredit(
  request: NextRequest,
  limit: { limit: number; name: string; windowMs: number },
  run: (context: { accountId: string; db: Database; paid: PaidAi }) => Promise<NextResponse>,
): Promise<NextResponse> {
  const refused =
    csrfResponse(request) ??
    (await rateLimitResponse(request, limit.name, { limit: limit.limit, windowMs: limit.windowMs }));
  if (refused) {
    return refused;
  }
  const session = await readSession();
  if (!session?.accountId) {
    return jsonError("login_required", 401);
  }
  if (session.apiToken) {
    return jsonError("api_token_not_allowed", 403);
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }
  const { accountId } = session;
  try {
    const [account] = await db
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .limit(1);
    if (!account) {
      return jsonError("login_required", 401);
    }
    return await run({
      accountId,
      db,
      paid: await readPaidAi(db, accountId, await readBillingSettings(db)),
    });
  } catch (error) {
    if (error instanceof BillingError) {
      return jsonError(error.code, error.status, { detail: error.message });
    }
    if (error instanceof StripeApiError) {
      reportError("billing.ai_credit_failed", error, { accountId, request: limit.name });
      return jsonError("payment_provider_failed", 502, {
        detail: "Stripe did not answer as expected. Try again in a moment.",
      });
    }
    throw error;
  }
}
