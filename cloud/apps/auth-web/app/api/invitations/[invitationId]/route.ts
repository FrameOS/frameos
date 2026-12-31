import { eq } from "drizzle-orm";
import { invitations } from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import { recordAuditEvent } from "../../../../src/lib/audit";
import { jsonError } from "../../../../src/lib/device-flow";
import { isUuid, organizationForMember } from "../../../../src/lib/projects";
import { revokeInvitation } from "../../../../src/lib/sharing";
import { sharingRoute } from "../../../../src/lib/sharing-route";

export const runtime = "nodejs";

// Take an invitation link back before anybody used it.
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ invitationId: string }> },
) {
  const opened = await sharingRoute(request, { bucket: "write" });
  if ("response" in opened) {
    return opened.response;
  }
  const { accountId, actor, db } = opened.context;
  const { invitationId } = await params;
  if (!isUuid(invitationId)) {
    return jsonError("invalid_invitation", 404);
  }
  const [invitation] = await db
    .select({ organizationId: invitations.organizationId })
    .from(invitations)
    .where(eq(invitations.id, invitationId))
    .limit(1);
  const organization = invitation
    ? await organizationForMember(db, accountId, invitation.organizationId)
    : undefined;
  if (!organization || !(await revokeInvitation(db, organization.id, invitationId))) {
    return jsonError("invalid_invitation", 404);
  }
  await recordAuditEvent(db, {
    accountId: organization.ownerAccountId,
    actor,
    eventType: "invitation.revoked",
    target: { invitationId, organizationId: organization.id },
  });
  return NextResponse.json({ status: "revoked" });
}
