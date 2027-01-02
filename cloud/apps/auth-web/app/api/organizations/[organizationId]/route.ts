import { NextRequest, NextResponse } from "next/server";
import { jsonError, readJsonObject } from "../../../../src/lib/device-flow";
import {
  cleanName,
  organizationForMember,
  organizationPeople,
  renameOrganization,
} from "../../../../src/lib/projects";
import { pendingInvitations } from "../../../../src/lib/sharing";
import { sharingRoute } from "../../../../src/lib/sharing-route";

export const runtime = "nodejs";

// Who is in an organization: its members, the guests on its frames (and
// which frames), and the invitation links nobody has used yet.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ organizationId: string }> },
) {
  const opened = await sharingRoute(request, { bucket: "read" });
  if ("response" in opened) {
    return opened.response;
  }
  const { accountId, db } = opened.context;
  const { organizationId } = await params;
  const organization = await organizationForMember(db, accountId, organizationId);
  if (!organization) {
    return jsonError("invalid_organization", 404);
  }
  const [people, invitations] = await Promise.all([
    organizationPeople(db, organization.id),
    pendingInvitations(db, organization.id),
  ]);
  return NextResponse.json({
    ...people,
    invitations,
    organization: {
      id: organization.id,
      name: organization.name,
      personal: organization.personal,
    },
  });
}

// Rename an organization: {name}.
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ organizationId: string }> },
) {
  const opened = await sharingRoute(request, { bucket: "write" });
  if ("response" in opened) {
    return opened.response;
  }
  const { accountId, db } = opened.context;
  const { organizationId } = await params;
  const organization = await organizationForMember(db, accountId, organizationId);
  if (!organization) {
    return jsonError("invalid_organization", 404);
  }
  const name = cleanName((await readJsonObject(request)).name);
  if (!name) {
    return jsonError("invalid_name", 400);
  }
  const renamed = await renameOrganization(db, organization.id, name);
  return NextResponse.json({
    organization: { id: organization.id, name: renamed?.name ?? name },
  });
}
