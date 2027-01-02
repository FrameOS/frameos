import { eq } from "drizzle-orm";
import { frames } from "@frameos-cloud/db";
import { notifyFrameAdded } from "../../../../../src/lib/activity-notifications";
import { recordAuditEvent } from "../../../../../src/lib/audit";
import { NextRequest, NextResponse } from "next/server";
import { csrfResponse } from "../../../../../src/lib/csrf";
import { jsonError, requireDatabase } from "../../../../../src/lib/device-flow";
import { applyProvisioningScenes } from "../../../../../src/lib/frame-provisioning";
import { frameForMemberOr } from "../../../../../src/lib/frame-access";
import { frameSummary } from "../../../../../src/lib/frames";
import { rateLimitResponse } from "../../../../../src/lib/rate-limit";
import { readSession } from "../../../../../src/lib/session";

export const runtime = "nodejs";

// Owner confirmation of a claim-token enrollment: pending → active. This is
// the deliberate click that authorizes managing the physical device; no
// scene push is accepted before it.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ frameId: string }> },
) {
  const csrf = csrfResponse(request);
  if (csrf) {
    return csrf;
  }
  const limited = await rateLimitResponse(request, "frames:confirm", {
    limit: 60,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const session = await readSession();
  if (!session?.accountId) {
    return jsonError("login_required", 401);
  }
  // Confirming adopts whatever booted with the multi-use code — possibly a
  // stranger's board — and the device then pulls the account's service keys.
  // That is a person's decision, not a script's bearer token. It is NOT in
  // sudo mode, though: adding a frame is the first thing a new user does,
  // and a 403 reauth_required on the "Confirm frame" button (which the
  // workspace could only report as "try again") broke that flow outright.
  // Revoking and deleting stay gated; confirming is additive.
  if (session.apiToken) {
    return jsonError("api_token_not_allowed", 403);
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }

  const { frameId } = await params;
  const owned = await frameForMemberOr(db, session.accountId, frameId);
  if ("error" in owned) {
    return jsonError(owned.error, owned.status);
  }
  const { frame } = owned;
  if (frame.status === "revoked") {
    return jsonError("frame_revoked", 409);
  }
  if (frame.status !== "active") {
    await db
      .update(frames)
      .set({ status: "active", updatedAt: new Date() })
      .where(eq(frames.id, frame.id));
    await recordAuditEvent(db, {
      accountId: session.accountId,
      actor: {
        accountId: session.accountId,
        providerSubject: session.providerSubject,
      },
      eventType: "frame.confirmed",
      target: { frameId: frame.id },
    });
    void notifyFrameAdded({
      accountId: session.accountId,
      frameId: frame.id,
      frameosVersion: frame.frameosVersion,
      hardware: frame.hardware,
      name: frame.name,
      via: "confirm",
    });
    await applyProvisioningScenes(db, {
      accountId: session.accountId,
      actor: {
        accountId: session.accountId,
        providerSubject: session.providerSubject,
      },
      frame: { ...frame, status: "active" },
    });
  }
  return NextResponse.json({
    frame: { ...frameSummary(frame), status: "active" },
    status: "active",
  });
}
