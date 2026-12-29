import { randomUUID } from "node:crypto";
import { readAiCredit } from "@frameos-cloud/ledger";
import { NextRequest, NextResponse } from "next/server";
import {
  inFlightSpendMicros,
  releaseTurnSpend,
  reserveTurnSpend,
} from "../../../../../../src/lib/ai/spend-reservations";
import { returnAiBalance } from "../../../../../../src/lib/ai-billing";
import { withAiCredit } from "../../../../../../src/lib/ai-credit-request";
import { recordAuditEvent } from "../../../../../../src/lib/audit";
import { jsonError } from "../../../../../../src/lib/device-flow";
import { stripeSetup } from "../../../../../../src/lib/stripe";

export const runtime = "nodejs";

/** While the refund is made, no new reply is let in on the same money. */
async function withBalanceHeld<T>(accountId: string, balanceMicros: bigint, run: () => Promise<T>): Promise<T> {
  const id = `return:${randomUUID()}`;
  reserveTurnSpend(accountId, id, balanceMicros);
  try {
    return await run();
  } finally {
    releaseTurnSpend(id);
  }
}

// Give the AI balance back to the card it was paid with.
export async function POST(request: NextRequest) {
  return withAiCredit(
    request,
    { limit: 10, name: "account:ai-credit-refund", windowMs: 60 * 60 * 1000 },
    async ({ accountId, db }) => {
      const { config } = stripeSetup();
      if (!config) {
        return jsonError("ai_credit_not_available", 503);
      }
      // A reply that is being paid for from the balance ends after the money
      // has gone, and what it used was then ours.
      if (inFlightSpendMicros(accountId) > 0n) {
        return jsonError("ai_in_use", 409, {
          detail: "An AI reply is still running on this account. Wait for it to finish, then try again.",
        });
      }
      const { pending, refundedMicros } = await withBalanceHeld(
        accountId,
        (await readAiCredit(db, accountId)).balanceMicros,
        () => returnAiBalance(db, config, accountId),
      );
      if (refundedMicros === 0n) {
        return jsonError("nothing_to_return", 409, { detail: "There is no balance to return." });
      }
      await recordAuditEvent(db, {
        accountId,
        actor: { accountId, kind: "account" },
        eventType: "account.ai_balance_returned",
        metadata: { micros: refundedMicros.toString(), mode: config.mode },
        target: { accountId, kind: "account" },
      });
      return NextResponse.json(
        { pending, refunded_micros: refundedMicros.toString() },
        { headers: { "cache-control": "no-store" } },
      );
    },
  );
}
