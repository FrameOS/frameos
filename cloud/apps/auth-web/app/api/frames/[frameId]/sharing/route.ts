import { eq } from "drizzle-orm";
import { accounts } from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import { recordAuditEvent } from "../../../../../src/lib/audit";
import { jsonError, readJsonObject } from "../../../../../src/lib/device-flow";
import { frameForMember, frameWithAccess } from "../../../../../src/lib/frame-access";
import {
  organizationOfFrame,
  organizationPeople,
  personOf,
} from "../../../../../src/lib/projects";
import {
  addKnownGuest,
  frameGuests,
  pendingInvitations,
} from "../../../../../src/lib/sharing";
import { sharingRoute } from "../../../../../src/lib/sharing-route";

export const runtime = "nodejs";

// Who a frame is shared with (docs/cloud-frames.md "Projects and sharing").
// Its owner and the members of its organization get the guests, the links
// not used yet and the people they could add without a link; a guest gets
// whose frame it is and nothing about anybody else.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ frameId: string }> },
) {
  const opened = await sharingRoute(request, { bucket: "read" });
  if ("response" in opened) {
    return opened.response;
  }
  const { accountId, db } = opened.context;
  const { frameId } = await params;
  const found = await frameWithAccess(db, accountId, frameId);
  if (!found) {
    return jsonError("invalid_frame", 404);
  }
  const { access, frame } = found;
  const [owner] = await db
    .select({
      accountId: accounts.id,
      displayName: accounts.displayName,
      primaryEmail: accounts.primaryEmail,
    })
    .from(accounts)
    .where(eq(accounts.id, frame.accountId))
    .limit(1);
  const ownerName = owner ? personOf({ ...owner, primaryEmail: null }).name : "FrameOS user";
  if (access === "guest") {
    return NextResponse.json({ access, owner: { name: ownerName } });
  }
  const home = await organizationOfFrame(db, frame);
  if (!home) {
    return jsonError("invalid_frame", 404);
  }
  const [guests, invitations, people] = await Promise.all([
    frameGuests(db, frame.id),
    pendingInvitations(db, home.organization.id, frame.id),
    organizationPeople(db, home.organization.id),
  ]);
  const onFrame = new Set(guests.map((guest) => guest.account_id));
  return NextResponse.json({
    access,
    guests,
    invitations,
    // The organization's members have the frame already: said, not listed
    // one by one as if each had been given it.
    members: people.members,
    organization: { id: home.organization.id, name: home.organization.name },
    owner: { name: ownerName },
    // Guests of the organization's other frames: one click adds them here.
    people: people.guests
      .filter((guest) => !onFrame.has(guest.account_id))
      .map(({ account_id, email, name }) => ({ account_id, email, name })),
    project: { id: home.project.id, name: home.project.name },
  });
}

// Put somebody the organization already shares another frame with on this
// one: {account_id}. Anybody else comes by an invitation link.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ frameId: string }> },
) {
  const opened = await sharingRoute(request, { bucket: "write" });
  if ("response" in opened) {
    return opened.response;
  }
  const { accountId, actor, db } = opened.context;
  const { frameId } = await params;
  const frame = await frameForMember(db, accountId, frameId);
  if (!frame) {
    return jsonError("invalid_frame", 404);
  }
  const guestId = (await readJsonObject(request)).account_id;
  const outcome = await addKnownGuest(db, frame, String(guestId ?? ""), accountId);
  if (outcome !== "added") {
    return jsonError(outcome, outcome === "unknown_person" ? 404 : 409);
  }
  await recordAuditEvent(db, {
    accountId: frame.accountId,
    actor,
    eventType: "frame.shared",
    metadata: { with_account_id: guestId },
    target: { frameId: frame.id },
  });
  return NextResponse.json({ status: "added" }, { status: 201 });
}
