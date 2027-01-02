import { NextRequest, NextResponse } from "next/server";
import { recordAuditEvent } from "../../../src/lib/audit";
import { jsonError, readJsonObject } from "../../../src/lib/device-flow";
import { frameForMember } from "../../../src/lib/frame-access";
import { organizationForMember, organizationOfFrame } from "../../../src/lib/projects";
import {
  createInvitation,
  framesOfOrganization,
  invitationUrl,
  maxFramesPerInvitation,
} from "../../../src/lib/sharing";
import { sharingRoute } from "../../../src/lib/sharing-route";

export const runtime = "nodejs";

// Make an invitation link (docs/cloud-frames.md "Projects and sharing"):
//
//   {kind: "member", organization_id}  — whoever opens it joins the
//                                        organization
//   {kind: "guest", frame_ids: [...]}  — whoever opens it is put on these
//                                        frames, all of one organization
//
// The answer's `url` is the only time the link is shown: the cloud keeps its
// hash. It works once, for seven days. Nothing is mailed.
export async function POST(request: NextRequest) {
  const opened = await sharingRoute(request, { bucket: "write" });
  if ("response" in opened) {
    return opened.response;
  }
  const { accountId, actor, db } = opened.context;
  const body = await readJsonObject(request);

  let organization: Awaited<ReturnType<typeof organizationForMember>>;
  let frameIds: string[] = [];
  if (body.kind === "member") {
    organization = await organizationForMember(db, accountId, String(body.organization_id ?? ""));
    if (!organization) {
      return jsonError("invalid_organization", 404);
    }
  } else if (body.kind === "guest") {
    const requested = Array.isArray(body.frame_ids)
      ? body.frame_ids.filter((id): id is string => typeof id === "string")
      : [];
    if (requested.length === 0 || requested.length > maxFramesPerInvitation) {
      return jsonError("invalid_frames", 400);
    }
    // A member's to share, never a guest's: the first frame says which
    // organization, and every other has to be one of its frames.
    const first = await frameForMember(db, accountId, requested[0]!);
    if (!first) {
      return jsonError("invalid_frame", 404);
    }
    organization = (await organizationOfFrame(db, first))?.organization;
    if (!organization) {
      return jsonError("invalid_frame", 404);
    }
    const owned = await framesOfOrganization(db, organization.id, requested);
    if (owned.length !== new Set(requested).size) {
      return jsonError("invalid_frame", 404);
    }
    frameIds = owned.map((frame) => frame.id);
  } else {
    return jsonError("invalid_kind", 400);
  }

  const created = await createInvitation(db, {
    createdByAccountId: accountId,
    frameIds,
    kind: body.kind,
    organizationId: organization.id,
  });
  if ("error" in created) {
    return jsonError(created.error, 409);
  }
  await recordAuditEvent(db, {
    accountId: organization.ownerAccountId,
    actor,
    eventType: "invitation.created",
    metadata: { frame_ids: frameIds, kind: body.kind },
    target: { invitationId: created.id, organizationId: organization.id },
  });
  return NextResponse.json(
    {
      invitation: {
        expires_at: created.expiresAt.toISOString(),
        id: created.id,
        kind: body.kind,
        url: invitationUrl(created.token),
      },
    },
    { status: 201 },
  );
}
