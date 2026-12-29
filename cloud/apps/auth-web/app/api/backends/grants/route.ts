import { eq } from "drizzle-orm";
import { accounts } from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import {
  authenticateLinkedClient,
  isLinkOfKind,
} from "../../../../src/lib/backend-auth";
import { jsonError, requireDatabase } from "../../../../src/lib/device-flow";
import { linkedFrameIsPending } from "../../../../src/lib/frame-device-auth";
import { rateLimitResponse } from "../../../../src/lib/rate-limit";
import { accountUsage } from "../../../../src/lib/usage";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const limited = await rateLimitResponse(request, "backend:grants", {
    limit: 120,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }

  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }

  const linkedClient = await authenticateLinkedClient(
    db,
    request.headers.get("authorization"),
  );
  if (!linkedClient) {
    return jsonError("invalid_link_token", 401);
  }
  // Frames linked for cloud login read their owner here too
  // (frameos/src/frameos/cloud/device_flow.nim, fetchConnectSync).
  if (
    !isLinkOfKind(linkedClient, "backend") &&
    !isLinkOfKind(linkedClient, "frame")
  ) {
    return jsonError("insufficient_scope", 403);
  }
  if (await linkedFrameIsPending(db, linkedClient)) {
    return jsonError("frame_not_active", 409);
  }

  // Display/contact snapshot only, so the backend can show "Connected as
  // <email>"; account identity stays keyed on the provider identity, never on
  // this email (see the accounts schema note).
  const [[account], usage] = await Promise.all([
    db
      .select({ primaryEmail: accounts.primaryEmail })
      .from(accounts)
      .where(eq(accounts.id, linkedClient.accountId))
      .limit(1),
    // Storage usage + limits ride along on the 15-minute grants poll, so
    // linked backends (and their frames) can show "X of Y used" without a
    // second endpoint. The limits are included so no client hardcodes them —
    // paid tiers will raise them per account later.
    accountUsage(db, linkedClient.accountId),
  ]);

  return NextResponse.json({
    grants: [
      {
        account_email: account?.primaryEmail ?? null,
        account_id: linkedClient.accountId,
        role: "owner",
        updated_at: linkedClient.updatedAt.toISOString(),
      },
    ],
    linked_client_id: linkedClient.id,
    usage,
  });
}
