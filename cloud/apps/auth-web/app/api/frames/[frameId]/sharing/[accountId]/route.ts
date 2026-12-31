import { NextRequest, NextResponse } from "next/server";
import { recordAuditEvent } from "../../../../../../src/lib/audit";
import { jsonError } from "../../../../../../src/lib/device-flow";
import { frameWithAccess } from "../../../../../../src/lib/frame-access";
import { removeGuest } from "../../../../../../src/lib/sharing";
import { sharingRoute } from "../../../../../../src/lib/sharing-route";

export const runtime = "nodejs";

// Take a guest off a frame. Its owner and the members of its organization
// remove anybody; a guest removes itself (leaves).
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ accountId: string; frameId: string }> },
) {
  const opened = await sharingRoute(request, { bucket: "write" });
  if ("response" in opened) {
    return opened.response;
  }
  const { accountId, actor, db } = opened.context;
  const { accountId: named, frameId } = await params;
  // "me": a guest leaving a frame need not know its own account id.
  const guestId = named === "me" ? accountId : named;
  const found = await frameWithAccess(db, accountId, frameId);
  if (!found) {
    return jsonError("invalid_frame", 404);
  }
  if (found.access === "guest" && guestId !== accountId) {
    return jsonError("invalid_frame", 404);
  }
  if (!(await removeGuest(db, found.frame.id, guestId))) {
    return jsonError("not_shared", 404);
  }
  await recordAuditEvent(db, {
    accountId: found.frame.accountId,
    actor,
    eventType: guestId === accountId ? "frame.share_left" : "frame.share_removed",
    metadata: { with_account_id: guestId },
    target: { frameId: found.frame.id },
  });
  return NextResponse.json({ status: "removed" });
}
