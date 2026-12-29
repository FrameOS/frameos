import { eq } from "drizzle-orm";
import { accounts } from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import { withAiCredit } from "../../../../../src/lib/ai-credit-request";
import { recordAuditEvent } from "../../../../../src/lib/audit";
import { jsonError, readJsonObject } from "../../../../../src/lib/device-flow";

export const runtime = "nodejs";

// AI on credit, on or off (cloud/docs/billing.md "AI credit"). On is the
// account's yes to being charged for AI past the free allowance, so it is
// asked for here and nowhere assumed. Off stops new use; what was used is
// still charged with the next renewal.
export async function PUT(request: NextRequest) {
  return withAiCredit(
    request,
    { limit: 30, name: "account:ai-credit", windowMs: 15 * 60 * 1000 },
    async ({ accountId, db, paid }) => {
      const { enabled } = await readJsonObject(request);
      if (typeof enabled !== "boolean") {
        return jsonError("invalid_request", 400, { detail: "enabled must be true or false" });
      }
      if (enabled && !paid.offered) {
        return jsonError("ai_credit_not_available", 503, {
          detail: "Paid AI use is not available here yet.",
        });
      }
      if (enabled && paid.plan !== "active") {
        return jsonError(paid.plan === "none" ? "plan_required" : "payment_failed", 409, {
          detail:
            paid.plan === "none"
              ? "Take a paid plan first. AI credit is charged with its renewal."
              : "The last payment for your plan failed. Update your card first.",
        });
      }
      if (enabled !== paid.creditOn) {
        await db
          .update(accounts)
          .set(
            enabled
              ? { aiCreditDisabledAt: null, aiCreditEnabledAt: new Date() }
              : { aiCreditDisabledAt: new Date() },
          )
          .where(eq(accounts.id, accountId));
        await recordAuditEvent(db, {
          accountId,
          actor: { accountId, kind: "account" },
          eventType: enabled ? "account.ai_credit_enabled" : "account.ai_credit_disabled",
          target: { accountId, kind: "account" },
        });
      }
      return NextResponse.json({ enabled }, { headers: { "cache-control": "no-store" } });
    },
  );
}
