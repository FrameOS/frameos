import { NextRequest, NextResponse } from "next/server";
import { recordAuditEvent } from "../../../../src/lib/audit";
import { jsonError, readJsonObject } from "../../../../src/lib/device-flow";
import { expiredInviteCookie, inviteCookieName } from "../../../../src/lib/invite-cookie";
import { acceptInvitation } from "../../../../src/lib/sharing";
import { sharingRoute } from "../../../../src/lib/sharing-route";

export const runtime = "nodejs";

// Use an invitation link, once, by the account that is signed in: {token},
// or with no token the link this browser opened (invite-cookie.ts), which is
// how the /invite page accepts without ever holding the token.
export async function POST(request: NextRequest) {
  const opened = await sharingRoute(request, { bucket: "accept" });
  if ("response" in opened) {
    return opened.response;
  }
  const { accountId, actor, db } = opened.context;
  const sent = (await readJsonObject(request)).token;
  const fromCookie = sent === undefined;
  const token = fromCookie ? request.cookies.get(inviteCookieName)?.value : sent;
  const accepted = await acceptInvitation(db, token, accountId);
  if ("error" in accepted) {
    const refused = jsonError(
      accepted.error,
      accepted.error === "invalid_invitation" ? 404 : 409,
    );
    if (fromCookie && accepted.error !== "sharing_limit") {
      // Nothing more to do with this link in this browser.
      refused.cookies.set(inviteCookieName, "", expiredInviteCookie);
    }
    return refused;
  }
  await recordAuditEvent(db, {
    accountId: accepted.ownerAccountId,
    actor,
    eventType: accepted.kind === "member" ? "organization.member_joined" : "frame.shared",
    metadata: { frame_ids: accepted.frameIds },
    target: { organizationId: accepted.organizationId },
  });
  const response = NextResponse.json({
    frame_ids: accepted.frameIds,
    kind: accepted.kind,
    organization_id: accepted.organizationId,
  });
  if (fromCookie) {
    response.cookies.set(inviteCookieName, "", expiredInviteCookie);
  }
  return response;
}
