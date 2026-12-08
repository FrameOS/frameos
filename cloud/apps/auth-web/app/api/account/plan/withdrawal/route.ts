import { NextRequest, NextResponse } from "next/server";
import { csrfResponse } from "../../../../../src/lib/csrf";
import {
  jsonError,
  readJsonObject,
  requireDatabase,
} from "../../../../../src/lib/device-flow";
import {
  maxWithdrawalNameLength,
  PlanWithdrawalError,
  submitPlanWithdrawal,
} from "../../../../../src/lib/plan-withdrawal";
import { rateLimitResponse } from "../../../../../src/lib/rate-limit";
import { readSession } from "../../../../../src/lib/session";
import { stripeSetup } from "../../../../../src/lib/stripe";

export const runtime = "nodejs";

// The online withdrawal function's "Confirm withdrawal"
// (cloud/docs/billing.md "Withdrawing within 14 days"): the consumer's
// statement that they withdraw from the contract for their paid plan, inside
// its 14 days. The body is the name they confirmed; the contract and the
// address the acknowledgement goes to are the account's own.
//
//   POST {"name": "…"}
//   -> 200 {"withdrawal": {until, submitted_at, name, email}, "already_submitted": bool}
//   -> 409 withdrawal_window_closed   the 14 days are over
//   -> 409 no_paid_plan               nothing was paid for here
//
// It refunds nothing itself (plan-withdrawal.ts). Submitting twice is one
// statement: the second answers with the first.
export async function POST(request: NextRequest) {
  const csrf = csrfResponse(request);
  if (csrf) {
    return csrf;
  }
  const limited = await rateLimitResponse(request, "account:plan-withdrawal", {
    limit: 10,
    windowMs: 60 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const session = await readSession();
  if (!session?.accountId) {
    return jsonError("login_required", 401);
  }
  // Ending a contract is the person's own statement, in a browser, never a
  // script's bearer: the line the plan route draws for taking on a charge.
  if (session.apiToken) {
    return jsonError("api_token_not_allowed", 403);
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }
  const body = await readJsonObject(request);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > maxWithdrawalNameLength) {
    return jsonError("invalid_request", 400, {
      detail: `name is required, at most ${maxWithdrawalNameLength} characters`,
    });
  }

  try {
    const result = await submitPlanWithdrawal(db, stripeSetup().config, {
      accountId: session.accountId,
      name,
    });
    return NextResponse.json(
      { already_submitted: !result.created, withdrawal: result.withdrawal },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof PlanWithdrawalError) {
      return jsonError(error.code, error.status, { detail: error.message });
    }
    throw error;
  }
}
