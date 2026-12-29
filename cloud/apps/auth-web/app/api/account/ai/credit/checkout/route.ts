import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { startTopUp } from "../../../../../../src/lib/ai-billing";
import { withAiCredit } from "../../../../../../src/lib/ai-credit-request";
import { recordAuditEvent } from "../../../../../../src/lib/audit";
import { jsonError, readJsonObject } from "../../../../../../src/lib/device-flow";
import { getAccountBaseUrl, getAccountSettingsUrl } from "../../../../../../src/lib/env";
import { stripeSetup } from "../../../../../../src/lib/stripe";

export const runtime = "nodejs";

// Pay into the AI balance: a Stripe checkout for one payment. The balance
// changes when Stripe says it was paid (the return route and the webhook).
export async function POST(request: NextRequest) {
  return withAiCredit(
    request,
    { limit: 20, name: "account:ai-credit-checkout", windowMs: 60 * 60 * 1000 },
    async ({ accountId, db, paid }) => {
      const { config } = stripeSetup();
      if (!config || !paid.offered) {
        return jsonError("ai_credit_not_available", 503, {
          detail: "Paid AI use is not available here yet.",
        });
      }
      const { dollars } = await readJsonObject(request);
      const cancelUrl = new URL(getAccountSettingsUrl("usage"));
      cancelUrl.searchParams.set("topup", "canceled");
      const checkout = await startTopUp(db, config, {
        accountId,
        cancelUrl: cancelUrl.toString(),
        dollars: typeof dollars === "number" ? dollars : 0,
        idempotencyKey: `frameos-ai-topup:${accountId}:${randomUUID()}`,
        returnUrl: new URL("/api/account/plan/checkout/return?for=topup", getAccountBaseUrl()).toString(),
      });
      await recordAuditEvent(db, {
        accountId,
        actor: { accountId, kind: "account" },
        eventType: "account.ai_topup_checkout_started",
        metadata: { dollars, mode: config.mode },
        target: { accountId, kind: "account" },
      });
      return NextResponse.json(
        { checkout_url: checkout.url },
        { headers: { "cache-control": "no-store" } },
      );
    },
  );
}
