import { NextRequest, NextResponse } from "next/server";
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
      const { pending, refundedMicros } = await returnAiBalance(db, config, accountId);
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
