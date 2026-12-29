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
      // has gone, and what it used was then ours. Held first and asked then,
      // so that one arriving in between is seen or turned away; the hold is
      // the whole balance once that is read.
      const holdId = `return:${randomUUID()}`;
      reserveTurnSpend(accountId, holdId);
      let returned: Awaited<ReturnType<typeof returnAiBalance>>;
      try {
        const { balanceMicros } = await readAiCredit(db, accountId);
        reserveTurnSpend(accountId, holdId, balanceMicros);
        if (inFlightSpendMicros(accountId, holdId) > 0n) {
          return jsonError("ai_in_use", 409, {
            detail: "An AI reply is still running on this account. Wait for it to finish, then try again.",
          });
        }
        returned = await returnAiBalance(db, config, accountId);
      } finally {
        releaseTurnSpend(holdId);
      }
      const { pending, refundedMicros } = returned;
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
