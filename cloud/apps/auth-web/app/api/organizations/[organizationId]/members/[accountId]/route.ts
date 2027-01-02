import { NextRequest, NextResponse } from "next/server";
import { recordAuditEvent } from "../../../../../../src/lib/audit";
import { jsonError } from "../../../../../../src/lib/device-flow";
import {
  isUuid,
  organizationForMember,
  removeMember,
} from "../../../../../../src/lib/projects";
import { sharingRoute } from "../../../../../../src/lib/sharing-route";

export const runtime = "nodejs";

// Take a member out of an organization, or leave it (your own account id).
// Never the owner: the frames are that account's.
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ accountId: string; organizationId: string }> },
) {
  const opened = await sharingRoute(request, { bucket: "write" });
  if ("response" in opened) {
    return opened.response;
  }
  const { accountId, actor, db } = opened.context;
  const { accountId: named, organizationId } = await params;
  // "me": a member leaving need not know its own account id.
  const memberId = named === "me" ? accountId : named;
  const organization = await organizationForMember(db, accountId, organizationId);
  if (!organization) {
    return jsonError("invalid_organization", 404);
  }
  if (!isUuid(memberId)) {
    return jsonError("not_a_member", 404);
  }
  const outcome = await removeMember(db, organization, memberId);
  if (outcome === "is_owner") {
    return jsonError("is_owner", 409);
  }
  if (outcome === "not_a_member") {
    return jsonError("not_a_member", 404);
  }
  await recordAuditEvent(db, {
    accountId: organization.ownerAccountId,
    actor,
    eventType: memberId === accountId ? "organization.member_left" : "organization.member_removed",
    target: { accountId: memberId, organizationId: organization.id },
  });
  return NextResponse.json({ status: "removed" });
}
