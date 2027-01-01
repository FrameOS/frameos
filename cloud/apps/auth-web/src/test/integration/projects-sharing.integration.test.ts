import { and, eq, sql } from "drizzle-orm";
import { zipSync } from "fflate";
import { NextRequest } from "next/server";
import {
  accounts,
  auditEvents,
  createDb,
  frameCommands,
  frameDeviceScenes,
  frameEnrollmentTokens,
  frameSceneAssignments,
  frameShares,
  frames,
  invitations,
  linkedClients,
  organizationMembers,
  organizations,
  projects,
  storeSceneVersions,
  storeScenes,
  upsertAccountFromIdentity,
  virtualFrames,
} from "@frameos-cloud/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as accountActivity } from "../../../app/api/account/activity/route";
import { PATCH as yankVersionRoute } from "../../../app/api/account/scenes/[sceneId]/versions/[version]/route";
import { GET as frameActivity } from "../../../app/api/frames/[frameId]/activity/route";
import {
  GET as deviceScenesOffer,
  POST as deviceScenesAct,
} from "../../../app/api/frames/[frameId]/device-scenes/route";
import { POST as frameEvent } from "../../../app/api/frames/[frameId]/event/[eventName]/route";
import { GET as scenePreview } from "../../../app/api/frames/[frameId]/scene-preview/route";
import { POST as pushSettings } from "../../../app/api/frames/[frameId]/settings/route";
import { POST as setTelemetryEnabled } from "../../../app/api/frames/[frameId]/telemetry/enabled/route";
import { GET as virtualDetails, POST as virtualChange } from "../../../app/api/frames/[frameId]/virtual/route";
import { POST as setVoicePermissions } from "../../../app/api/frames/[frameId]/voice/permissions/route";
import { POST as moveFrame } from "../../../app/api/frames/[frameId]/project/route";
import { POST as revokeFrameRoute } from "../../../app/api/frames/[frameId]/revoke/route";
import {
  DELETE as deleteFrame,
  GET as getFrame,
  POST as renameFrame,
} from "../../../app/api/frames/[frameId]/route";
import {
  GET as listFrameScenes,
  POST as assignFrameScenes,
} from "../../../app/api/frames/[frameId]/scenes/route";
import { POST as setServiceSettingsEnabled } from "../../../app/api/frames/[frameId]/service-settings/enabled/route";
import { DELETE as removeFrameGuest } from "../../../app/api/frames/[frameId]/sharing/[accountId]/route";
import {
  GET as frameSharing,
  POST as addFrameGuest,
} from "../../../app/api/frames/[frameId]/sharing/route";
import { POST as mintClaimToken } from "../../../app/api/frames/claim-tokens/route";
import { GET as listFrames } from "../../../app/api/frames/route";
import { GET as openInvitation } from "../../../app/invite/[token]/route";
import { DELETE as revokeInvitationRoute } from "../../../app/api/invitations/[invitationId]/route";
import { POST as acceptInvitationRoute } from "../../../app/api/invitations/accept/route";
import { POST as createInvitationRoute } from "../../../app/api/invitations/route";
import { DELETE as removeMemberRoute } from "../../../app/api/organizations/[organizationId]/members/[accountId]/route";
import {
  GET as organizationRoute,
  PATCH as renameOrganizationRoute,
} from "../../../app/api/organizations/[organizationId]/route";
import {
  DELETE as deleteProjectRoute,
  PATCH as renameProjectRoute,
} from "../../../app/api/projects/[projectId]/route";
import { GET as workspaceRoute, POST as createProjectRoute } from "../../../app/api/projects/route";
import { GET as scenesJson } from "../../../app/api/store/scenes/[sceneId]/scenes.json/route";
import { framesSharedWith, pairsStillUsable } from "../../lib/frame-access";
import { buildScenesPayloadForFrame, carriedScenePreview } from "../../lib/frames";
import { forgetAccountInOtherTrails } from "../../lib/account-erasure";
import { buildAccountExport } from "../../lib/account-export";
import { inviteCookieName } from "../../lib/invite-cookie";
import { resetRateLimitForTests } from "../../lib/rate-limit";
import { hashSecret } from "../../lib/secrets";
import { createSession, sessionCookieName } from "../../lib/session";
import { invitationPreview } from "../../lib/sharing";

// Projects, organizations and sharing (docs/cloud-frames.md "Projects and
// sharing"), through the real routes:
//
//   * every account has an organization of its own with a first project,
//     made the first time it is needed, and a frame is always in a project
//     of its owner's organization (the database's own rule);
//   * a MEMBER of an organization uses every frame in it, the ones added
//     later included, and adds frames that are the owner's;
//   * a GUEST uses the frames it was put on and learns nothing else, and is
//     kept from the few things that are the owner's (delete, re-enroll,
//     share on, the owner's keys);
//   * an invitation link works once, for a while, and says little;
//   * a private scene somebody put on a frame they use stays readable and
//     pushable for the others who use it, at the version the frame holds.

const cookieJar = vi.hoisted(() => new Map<string, string>());

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar.get(name);
      return value === undefined ? undefined : { name, value };
    },
  }),
  headers: async () => new Headers(),
}));

const baseUrl = "http://localhost:3000";
const issuer = "https://accounts.google.com";
const db = createDb();
let userCounter = 0;
const sessions = new Map<string, string>();

afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});

beforeEach(async () => {
  resetRateLimitForTests();
  cookieJar.clear();
  sessions.clear();
  const tables = await db.execute<{ tablename: string }>(
    sql`select tablename from pg_tables where schemaname = 'public'`,
  );
  const names = tables
    .map((row) => row.tablename)
    .filter((name) => name !== "schema_migrations")
    .map((name) => `"${name}"`);
  if (names.length > 0) {
    await db.execute(sql.raw(`TRUNCATE TABLE ${names.join(", ")} CASCADE`));
  }
});

// A new account, signed in. `as(accountId)` goes back to an earlier one.
async function signIn(displayName?: string) {
  userCounter += 1;
  const providerSubject = `sharing-user-${userCounter}`;
  const { accountId } = await upsertAccountFromIdentity(db, {
    displayName: displayName ?? `Sharing User ${userCounter}`,
    email: `sharing-${userCounter}@example.com`,
    emailVerified: true,
    providerIssuer: issuer,
    providerKey: "google",
    providerSubject,
  });
  const token = await createSession(db, {
    accountId,
    providerIssuer: issuer,
    providerSubject,
  });
  sessions.set(accountId, token);
  cookieJar.set(sessionCookieName, token);
  return accountId;
}

function as(accountId: string) {
  cookieJar.set(sessionCookieName, sessions.get(accountId)!);
}

function get(path: string) {
  return new NextRequest(new URL(path, baseUrl), { method: "GET" });
}

function send(method: "POST" | "PATCH" | "DELETE", path: string, body?: unknown) {
  return new NextRequest(new URL(path, baseUrl), {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { "content-type": "application/json", origin: baseUrl },
    method,
  });
}

const frameParams = (frameId: string) => ({ params: Promise.resolve({ frameId }) });

// A frame row as an enrollment leaves it, without the round trip. No project
// is named: the database files it in its owner's first one.
async function seedFrame(accountId: string, name: string, projectId?: string, frameosVersion = "2026.12.8") {
  const [client] = await db
    .insert(linkedClients)
    .values({
      accountId,
      clientKind: "frame",
      providerClientMetadata: { requestedScopes: ["frame:managed"] },
      publicDisplayName: name,
      tokenReference: hashSecret(`fc_link_seed_${accountId}_${name}_${Math.random()}`),
    })
    .returning();
  const [frame] = await db
    .insert(frames)
    .values({
      accountId,
      frameosVersion,
      linkedClientId: client!.id,
      name,
      ...(projectId ? { projectId } : {}),
      publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      status: "active",
    })
    .returning();
  return frame!;
}

function sceneZip(sceneId: string, version: number, keywords: string[]) {
  const scenes = [
    {
      edges: [],
      fields: [],
      id: sceneId,
      name: `Scene ${sceneId} v${version}`,
      nodes: keywords.map((keyword, index) => ({
        data: { keyword },
        id: `node-${index + 1}`,
        type: "app",
      })),
      settings: { execution: "interpreted" },
    },
  ];
  return Buffer.from(
    zipSync({
      "scene/scenes.json": new TextEncoder().encode(JSON.stringify(scenes)),
      "scene/template.json": new TextEncoder().encode(JSON.stringify({ name: `Scene ${sceneId}` })),
    }),
  );
}

async function addVersion(sceneId: string, version: number, keywords: string[] = []) {
  await db.insert(storeSceneVersions).values({
    content: sceneZip(sceneId, version, keywords),
    contentType: "application/zip",
    riskFlags: [],
    sceneId,
    sha256: `test-${sceneId}-v${version}`,
    sizeBytes: 1000,
    version,
  });
  await db.update(storeScenes).set({ latestVersion: version }).where(eq(storeScenes.id, sceneId));
}

async function createScene(
  accountId: string,
  name: string,
  visibility: "private" | "public",
  keywords: string[] = [],
) {
  const [scene] = await db
    .insert(storeScenes)
    .values({
      accountId,
      latestVersion: 1,
      name,
      riskFlags: [],
      slug: `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Math.random().toString(36).slice(2, 8)}`,
      status: "active",
      visibility,
    })
    .returning();
  await addVersion(scene!.id, 1, keywords);
  return scene!;
}

type Workspace = {
  organizations: { id: string; name: string; personal: boolean; role: string }[];
  projects: { frame_count: number; id: string; name: string; organization: { id: string; name: string } }[];
  shared_frame_count: number;
};

async function workspace() {
  const response = await workspaceRoute(get("/api/projects"));
  expect(response.status).toBe(200);
  return (await response.json()) as Workspace;
}

async function frameList() {
  const response = await listFrames(get("/api/frames"));
  expect(response.status).toBe(200);
  return (
    (await response.json()) as {
      frames: {
        access: string;
        id: string;
        name: string;
        project_id: string;
        shared_by?: { name: string };
      }[];
    }
  ).frames;
}

// An invitation link's token, as the person who gets the link holds it.
async function invite(body: Record<string, unknown>) {
  const response = await createInvitationRoute(send("POST", "/api/invitations", body));
  expect(response.status).toBe(201);
  const { invitation } = (await response.json()) as {
    invitation: { expires_at: string; id: string; kind: string; url: string };
  };
  const token = decodeURIComponent(new URL(invitation.url).pathname.split("/").pop()!);
  return { ...invitation, token };
}

function accept(token: string) {
  return acceptInvitationRoute(send("POST", "/api/invitations/accept", { token }));
}

async function assign(frameId: string, scenes: Record<string, unknown>[]) {
  return assignFrameScenes(
    send("POST", `/api/frames/${frameId}/scenes`, { scenes }),
    frameParams(frameId),
  );
}

async function grantsOf(frameId: string) {
  const rows = await db
    .select({
      granted: frameSceneAssignments.grantedSettingsGroups,
      sceneId: frameSceneAssignments.sceneId,
    })
    .from(frameSceneAssignments)
    .where(eq(frameSceneAssignments.frameId, frameId));
  return Object.fromEntries(rows.map((row) => [row.sceneId, row.granted]));
}

describe("an account's own organization", () => {
  it("is made the first time it is looked for, with one project", async () => {
    const accountId = await signIn("Ada");
    const first = await workspace();
    expect(first.shared_frame_count).toBe(0);
    expect(first.organizations).toHaveLength(1);
    expect(first.organizations[0]).toMatchObject({
      name: "Ada's organization",
      personal: true,
      role: "owner",
    });
    // Projects as the self-hosted backend lists them: id, name, organization.
    expect(first.projects).toEqual([
      {
        frame_count: 0,
        id: expect.any(String),
        name: "My frames",
        organization: { id: first.organizations[0]!.id, name: "Ada's organization" },
      },
    ]);
    // Looking again makes nothing more.
    expect(await workspace()).toEqual(first);
    const own = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.ownerAccountId, accountId));
    expect(own).toHaveLength(1);
  });

  it("gets a frame that names no project, and refuses another owner's", async () => {
    const ownerId = await signIn();
    const frame = await seedFrame(ownerId, "Hall");
    const own = (await workspace()).projects[0]!;
    expect(frame.projectId).toBe(own.id);
    expect(own.frame_count).toBe(1);

    const otherId = await signIn();
    const othersProject = (await workspace()).projects[0]!.id;
    // A frame is its organization's owner's: never one account's in another's
    // project, whoever writes the row.
    await expect(seedFrame(ownerId, "Stray", othersProject)).rejects.toThrow();
    await expect(
      db.update(frames).set({ projectId: othersProject }).where(eq(frames.id, frame.id)),
    ).rejects.toThrow();
    await expect(
      db.update(frames).set({ accountId: otherId }).where(eq(frames.id, frame.id)),
    ).rejects.toThrow();
  });

  it("makes, renames and deletes projects, and moves a frame between them", async () => {
    const ownerId = await signIn();
    const frame = await seedFrame(ownerId, "Hall");
    const { organizations: [organization], projects: [first] } = await workspace();
    const firstProject = first!.id;

    const created = await createProjectRoute(send("POST", "/api/projects", { name: "  Shared   frames " }));
    expect(created.status).toBe(201);
    const { project } = (await created.json()) as { project: { id: string; name: string } };
    expect(project.name).toBe("Shared frames");

    expect((await createProjectRoute(send("POST", "/api/projects", { name: "" }))).status).toBe(400);

    const renamed = await renameProjectRoute(
      send("PATCH", `/api/projects/${project.id}`, { name: "For friends" }),
      { params: Promise.resolve({ projectId: project.id }) },
    );
    expect(renamed.status).toBe(200);

    const moved = await moveFrame(
      send("POST", `/api/frames/${frame.id}/project`, { project_id: project.id }),
      frameParams(frame.id),
    );
    expect(moved.status).toBe(200);
    expect((await frameList())[0]).toMatchObject({ access: "owner", project_id: project.id });

    // A project with a frame in it stays, and so does the last one.
    const full = await deleteProjectRoute(send("DELETE", `/api/projects/${project.id}`), {
      params: Promise.resolve({ projectId: project.id }),
    });
    expect(full.status).toBe(409);
    expect(await full.json()).toMatchObject({ error: "project_not_empty" });
    const emptied = await deleteProjectRoute(send("DELETE", `/api/projects/${firstProject}`), {
      params: Promise.resolve({ projectId: firstProject }),
    });
    expect(emptied.status).toBe(200);
    const last = await deleteProjectRoute(send("DELETE", `/api/projects/${project.id}`), {
      params: Promise.resolve({ projectId: project.id }),
    });
    expect(last.status).toBe(409);

    const renamedOrganization = await renameOrganizationRoute(
      send("PATCH", `/api/organizations/${organization!.id}`, { name: "Home" }),
      { params: Promise.resolve({ organizationId: organization!.id }) },
    );
    expect(renamedOrganization.status).toBe(200);
    expect(await workspace()).toMatchObject({
      organizations: [{ name: "Home" }],
      projects: [{ frame_count: 1, id: project.id, name: "For friends", organization: { name: "Home" } }],
    });
  });

  it("never moves a frame to a project of another organization", async () => {
    const ownerId = await signIn();
    const frame = await seedFrame(ownerId, "Hall");
    const organizationId = (await workspace()).organizations[0]!.id;
    const memberLink = await invite({ kind: "member", organization_id: organizationId });

    const memberId = await signIn();
    const ownProject = (await workspace()).projects[0]!.id;
    expect((await accept(memberLink.token)).status).toBe(200);
    // A member of both: the frame's organization and their own.
    const refused = await moveFrame(
      send("POST", `/api/frames/${frame.id}/project`, { project_id: ownProject }),
      frameParams(frame.id),
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "other_organization" });
    expect(memberId).not.toBe(ownerId);
  });
});

describe("a guest on a frame", () => {
  async function sharedFrame() {
    const ownerId = await signIn("Olive Owner");
    const shared = await seedFrame(ownerId, "Grandma's frame");
    const kept = await seedFrame(ownerId, "Office");
    const link = await invite({ frame_ids: [shared.id], kind: "guest" });
    const guestId = await signIn("Gus Guest");
    return { guestId, kept, link, ownerId, shared };
  }

  it("says little to whoever holds the link, and works once", async () => {
    const { guestId, kept, link, ownerId, shared } = await sharedFrame();
    expect(link.url).toContain("/invite/FRIN_");
    // The link is kept as its hash.
    const [stored] = await db.select().from(invitations);
    expect(stored!.tokenHash).toBe(hashSecret(link.token));
    expect(JSON.stringify(stored)).not.toContain(link.token);

    const preview = await invitationPreview(db, link.token);
    expect(preview).toMatchObject({
      frames: [{ name: "Grandma's frame" }],
      invited_by: "Olive Owner",
      kind: "guest",
      status: "pending",
    });
    expect(JSON.stringify(preview)).not.toContain("@example.com");
    expect(JSON.stringify(preview)).not.toContain("Office");
    expect(await invitationPreview(db, "FRIN_nope")).toBeUndefined();

    const accepted = await accept(link.token);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ frame_ids: [shared.id], kind: "guest" });

    // The guest came by a link: one frame, under whose it is, and no
    // organization of their own until they want one.
    expect(await frameList()).toEqual([
      expect.objectContaining({
        access: "guest",
        id: shared.id,
        name: "Grandma's frame",
        shared_by: { name: "Olive Owner" },
      }),
    ]);
    expect(await workspace()).toEqual({ organizations: [], projects: [], shared_frame_count: 1 });
    expect((await getFrame(get(`/api/frames/${kept.id}`), frameParams(kept.id))).status).toBe(404);
    const detail = await getFrame(get(`/api/frames/${shared.id}`), frameParams(shared.id));
    expect(await detail.json()).toMatchObject({
      frame: { access: "guest", shared_by: { name: "Olive Owner" } },
    });

    // Used: nobody else gets in by it, and the guest not twice.
    const strangerId = await signIn();
    expect((await accept(link.token)).status).toBe(404);
    expect(await frameList()).toEqual([]);
    expect((await invitationPreview(db, link.token))?.status).toBe("accepted");
    expect(strangerId).not.toBe(guestId);

    as(ownerId);
    expect((await frameList()).map((frame) => [frame.name, frame.access])).toEqual([
      ["Grandma's frame", "owner"],
      ["Office", "owner"],
    ]);
  });

  it("is opened by its address, which keeps the token off the page", async () => {
    const { link, shared } = await sharedFrame();
    const landed = await openInvitation(get(`/invite/${link.token}`), {
      params: Promise.resolve({ token: link.token }),
    });
    expect(landed.status).toBe(303);
    expect(new URL(landed.headers.get("location")!).pathname).toBe("/invite");
    const cookie = landed.cookies.get(inviteCookieName);
    expect(cookie).toMatchObject({ httpOnly: true, value: link.token });
    // Something that is no link leaves nothing behind.
    const junk = await openInvitation(get("/invite/hello"), { params: Promise.resolve({ token: "hello" }) });
    expect(junk.cookies.get(inviteCookieName)).toBeUndefined();

    // The page's button sends no token: the cookie is the link.
    const request = new NextRequest(new URL("/api/invitations/accept", baseUrl), {
      body: "{}",
      headers: {
        "content-type": "application/json",
        cookie: `${inviteCookieName}=${link.token}`,
        origin: baseUrl,
      },
      method: "POST",
    });
    const accepted = await acceptInvitationRoute(request);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ frame_ids: [shared.id] });
    expect(accepted.cookies.get(inviteCookieName)?.value).toBe("");
  });

  it("does not open by a link that ran out or was taken back", async () => {
    const { link, ownerId } = await sharedFrame();
    await db
      .update(invitations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invitations.id, link.id));
    expect((await invitationPreview(db, link.token))?.status).toBe("expired");
    expect((await accept(link.token)).status).toBe(404);

    as(ownerId);
    const [frame] = await frameList();
    const second = await invite({ frame_ids: [frame!.id], kind: "guest" });
    const revoked = await revokeInvitationRoute(send("DELETE", `/api/invitations/${second.id}`), {
      params: Promise.resolve({ invitationId: second.id }),
    });
    expect(revoked.status).toBe(200);
    await signIn();
    expect((await accept(second.token)).status).toBe(404);
    expect(await frameList()).toEqual([]);
  });

  it("uses the frame, and is kept from what is the owner's", async () => {
    const { guestId, link, ownerId, shared } = await sharedFrame();
    expect((await accept(link.token)).status).toBe(200);

    // Using it: a rename is a setting like any other.
    const renamed = await renameFrame(
      send("POST", `/api/frames/${shared.id}`, { name: "Gran" }),
      frameParams(shared.id),
    );
    expect(renamed.status).toBe(200);

    // The owner's: taking the frame away, its identity, who else gets it,
    // where it is filed, and whether it gets the owner's keys.
    const refusals = await Promise.all([
      deleteFrame(send("DELETE", `/api/frames/${shared.id}`), frameParams(shared.id)),
      revokeFrameRoute(send("POST", `/api/frames/${shared.id}/revoke`), frameParams(shared.id)),
      mintClaimToken(send("POST", "/api/frames/claim-tokens", { frame_id: shared.id })),
      createInvitationRoute(send("POST", "/api/invitations", { frame_ids: [shared.id], kind: "guest" })),
      setServiceSettingsEnabled(
        send("POST", `/api/frames/${shared.id}/service-settings/enabled`, { enabled: false }),
        frameParams(shared.id),
      ),
    ]);
    // Deleting and revoking ask for a fresh sign-in before anything else.
    expect(refusals.map((response) => response.status).filter((status) => status < 400)).toEqual([]);
    const moved = await moveFrame(
      send("POST", `/api/frames/${shared.id}/project`, { project_id: shared.projectId }),
      frameParams(shared.id),
    );
    expect(moved.status).toBe(404);
    const [still] = await db.select().from(frames).where(eq(frames.id, shared.id));
    expect(still).toMatchObject({ accountId: ownerId, name: "Gran", status: "active" });
    expect(await db.select().from(frameEnrollmentTokens)).toEqual([]);

    // What a guest is told about sharing: whose frame it is.
    const sharing = await frameSharing(get(`/api/frames/${shared.id}/sharing`), frameParams(shared.id));
    expect(await sharing.json()).toEqual({ access: "guest", owner: { name: "Olive Owner" } });

    as(ownerId);
    const owners = await frameSharing(get(`/api/frames/${shared.id}/sharing`), frameParams(shared.id));
    expect(await owners.json()).toMatchObject({
      access: "owner",
      guests: [{ account_id: guestId, name: "Gus Guest" }],
      invitations: [],
      people: [],
    });
  });

  it("reads the frame's trail without the others' addresses", async () => {
    const { guestId, link, ownerId, shared } = await sharedFrame();
    expect((await accept(link.token)).status).toBe(200);
    as(ownerId);
    await renameFrame(send("POST", `/api/frames/${shared.id}`, { name: "By owner" }), frameParams(shared.id));
    as(guestId);
    await renameFrame(send("POST", `/api/frames/${shared.id}`, { name: "By guest" }), frameParams(shared.id));

    type Trail = { events: { actor: { email?: string; ip?: string; kind: string }; event_type: string }[] };
    const guests = (await (
      await frameActivity(get(`/api/frames/${shared.id}/activity`), frameParams(shared.id))
    ).json()) as Trail;
    const renames = guests.events.filter((event) => event.event_type === "frame.renamed");
    // Both renames are in the one trail; the guest is named in their own.
    expect(renames.map((event) => event.actor.email)).toEqual([expect.stringContaining("@example.com"), undefined]);

    as(ownerId);
    const owners = (await (
      await frameActivity(get(`/api/frames/${shared.id}/activity`), frameParams(shared.id))
    ).json()) as Trail;
    expect(
      owners.events
        .filter((event) => event.event_type === "frame.renamed")
        .every((event) => typeof event.actor.email === "string"),
    ).toBe(true);
  });

  it("is added to another frame without a link, removed, and can leave", async () => {
    const { guestId, kept, link, ownerId, shared } = await sharedFrame();
    expect((await accept(link.token)).status).toBe(200);

    // Somebody the organization shares nothing with needs a link, a guest
    // of somebody else's frame included.
    const elsewhereId = await signIn();
    const elsewhere = await seedFrame(elsewhereId, "Elsewhere");
    const elsewhereLink = await invite({ frame_ids: [elsewhere.id], kind: "guest" });
    const strangerId = await signIn();
    // With an organization of their own, as most accounts have.
    await workspace();
    expect((await accept(elsewhereLink.token)).status).toBe(200);
    as(guestId);
    await createProjectRoute(send("POST", "/api/projects", { name: "The guest's own" }));
    as(ownerId);
    const unknown = await addFrameGuest(
      send("POST", `/api/frames/${kept.id}/sharing`, { account_id: strangerId }),
      frameParams(kept.id),
    );
    expect(unknown.status).toBe(404);
    const added = await addFrameGuest(
      send("POST", `/api/frames/${kept.id}/sharing`, { account_id: guestId }),
      frameParams(kept.id),
    );
    expect(added.status).toBe(201);

    as(guestId);
    expect((await frameList()).map((frame) => frame.name).sort()).toEqual(["Grandma's frame", "Office"]);
    // A guest takes nobody but themselves off a frame.
    const notTheirs = await removeFrameGuest(
      send("DELETE", `/api/frames/${kept.id}/sharing/${ownerId}`),
      { params: Promise.resolve({ accountId: ownerId, frameId: kept.id }) },
    );
    expect(notTheirs.status).toBe(404);
    // "me": the SPA's Leave frame does not know the account's id.
    const left = await removeFrameGuest(send("DELETE", `/api/frames/${kept.id}/sharing/me`), {
      params: Promise.resolve({ accountId: "me", frameId: kept.id }),
    });
    expect(left.status).toBe(200);
    expect((await frameList()).map((frame) => frame.name)).toEqual(["Grandma's frame"]);

    as(ownerId);
    const removed = await removeFrameGuest(
      send("DELETE", `/api/frames/${shared.id}/sharing/${guestId}`),
      { params: Promise.resolve({ accountId: guestId, frameId: shared.id }) },
    );
    expect(removed.status).toBe(200);
    as(guestId);
    expect(await frameList()).toEqual([]);
    expect((await getFrame(get(`/api/frames/${shared.id}`), frameParams(shared.id))).status).toBe(404);
  });

  it("is who the hub sends a frame's events to, while it lasts", async () => {
    const { guestId, kept, link, ownerId, shared } = await sharedFrame();
    expect((await accept(link.token)).status).toBe(200);
    const audience = await framesSharedWith(db, [guestId, ownerId]);
    expect([...audience.keys()]).toEqual([shared.id]);
    expect([...audience.get(shared.id)!]).toEqual([guestId]);
    const pairs = [
      { accountId: guestId, frameId: shared.id },
      { accountId: guestId, frameId: kept.id },
      { accountId: ownerId, frameId: kept.id },
    ];
    expect([...(await pairsStillUsable(db, pairs))].sort()).toEqual(
      [`${shared.id}:${guestId}`, `${kept.id}:${ownerId}`].sort(),
    );
    await db.delete(frameShares).where(eq(frameShares.accountId, guestId));
    expect((await framesSharedWith(db, [guestId])).size).toBe(0);
    expect((await pairsStillUsable(db, pairs)).has(`${shared.id}:${guestId}`)).toBe(false);
  });
});

describe("a member of an organization", () => {
  it("uses every frame in it, the ones added later too, and adds the owner's frames", async () => {
    const ownerId = await signIn("Olive Owner");
    const first = await seedFrame(ownerId, "Lobby");
    const home = await workspace();
    const organization = { ...home.organizations[0]!, projects: home.projects };
    const link = await invite({ kind: "member", organization_id: organization.id });
    expect(await invitationPreview(db, link.token)).toMatchObject({ frames: [], kind: "member" });

    const memberId = await signIn("Mel Member");
    expect((await accept(link.token)).status).toBe(200);
    // Came by a link: the organization they joined, and none of their own.
    const joined = await workspace();
    expect(joined.organizations.map((entry) => [entry.id, entry.role])).toEqual([[organization.id, "member"]]);
    expect((await frameList()).map((frame) => [frame.name, frame.access])).toEqual([["Lobby", "member"]]);

    // A frame the owner adds later is the member's too.
    const later = await seedFrame(ownerId, "Canteen");
    expect((await frameList()).map((frame) => frame.name)).toEqual(["Lobby", "Canteen"]);

    // A member adds a frame to the organization: the code is the owner's,
    // for the project that was open.
    const minted = await mintClaimToken(
      send("POST", "/api/frames/claim-tokens", {
        name: "From a member",
        project_id: organization.projects[0]!.id,
      }),
    );
    expect(minted.status).toBe(200);
    const [token] = await db.select().from(frameEnrollmentTokens);
    expect(token).toMatchObject({ accountId: ownerId, projectId: organization.projects[0]!.id });
    // Nobody mints into a project of an organization they are not in.
    await signIn();
    const outsider = await mintClaimToken(
      send("POST", "/api/frames/claim-tokens", { project_id: organization.projects[0]!.id }),
    );
    expect(outsider.status).toBe(404);

    // A member shares a frame on and sees who is in the organization.
    as(memberId);
    const guestLink = await invite({ frame_ids: [later.id], kind: "guest" });
    const people = await organizationRoute(get(`/api/organizations/${organization.id}`), {
      params: Promise.resolve({ organizationId: organization.id }),
    });
    expect(await people.json()).toMatchObject({
      invitations: [{ id: guestLink.id, kind: "guest" }],
      members: [
        { account_id: ownerId, role: "owner" },
        { account_id: memberId, role: "member" },
      ],
    });

    // The owner stays; a member goes, and with them every frame of it.
    const keepOwner = await removeMemberRoute(
      send("DELETE", `/api/organizations/${organization.id}/members/${ownerId}`),
      { params: Promise.resolve({ accountId: ownerId, organizationId: organization.id }) },
    );
    expect(keepOwner.status).toBe(409);
    // An owner does not leave their own organization either.
    as(ownerId);
    const ownerLeaves = await removeMemberRoute(
      send("DELETE", `/api/organizations/${organization.id}/members/me`),
      { params: Promise.resolve({ accountId: "me", organizationId: organization.id }) },
    );
    expect(ownerLeaves.status).toBe(409);
    // A member leaves as "me" (or is removed by id: the same route).
    as(memberId);
    const removed = await removeMemberRoute(
      send("DELETE", `/api/organizations/${organization.id}/members/me`),
      { params: Promise.resolve({ accountId: "me", organizationId: organization.id }) },
    );
    expect(removed.status).toBe(200);
    expect(await frameList()).toEqual([]);
    expect((await getFrame(get(`/api/frames/${first.id}`), frameParams(first.id))).status).toBe(404);
    // What they handed out and nobody took goes with them: the link to the
    // frame, and the code that adds a frame to the owner's account.
    expect(await invitationPreview(db, guestLink.token)).toBeFalsy();
    expect(await db.select().from(invitations).where(eq(invitations.createdByAccountId, memberId))).toEqual([]);
    expect(await db.select().from(frameEnrollmentTokens)).toEqual([]);
    await signIn();
    expect((await accept(guestLink.token)).status).toBe(404);
  });

  it("keeps the owner's own codes and links when a member goes, and a link nobody stands behind opens nothing", async () => {
    const ownerId = await signIn("Olive Owner");
    const frame = await seedFrame(ownerId, "Lobby");
    const home = await workspace();
    const organizationId = home.organizations[0]!.id;
    const memberLink = await invite({ kind: "member", organization_id: organizationId });
    const memberId = await signIn("Mel Member");
    expect((await accept(memberLink.token)).status).toBe(200);
    const fromMember = await invite({ frame_ids: [frame.id], kind: "guest" });

    as(ownerId);
    const fromOwner = await invite({ frame_ids: [frame.id], kind: "guest" });
    expect(
      (await mintClaimToken(send("POST", "/api/frames/claim-tokens", { project_id: home.projects[0]!.id }))).status,
    ).toBe(200);
    expect(await db.select({ by: frameEnrollmentTokens.mintedByAccountId }).from(frameEnrollmentTokens)).toEqual([
      { by: null },
    ]);

    // A membership that ends any other way than by the route (an account
    // deleted takes its links with it; a row removed by hand does not).
    await db.delete(organizationMembers).where(eq(organizationMembers.accountId, memberId));
    expect(await invitationPreview(db, fromMember.token)).toBeFalsy();
    expect(await invitationPreview(db, fromOwner.token)).toMatchObject({ kind: "guest" });
    expect(await db.select().from(frameEnrollmentTokens)).toHaveLength(1);
    await signIn();
    expect((await accept(fromMember.token)).status).toBe(404);
    expect((await accept(fromOwner.token)).status).toBe(200);
  });

  it("stops being a guest of the organization's frames when they join it", async () => {
    const ownerId = await signIn();
    const frame = await seedFrame(ownerId, "Lobby");
    const organizationId = (await workspace()).organizations[0]!.id;
    const guestLink = await invite({ frame_ids: [frame.id], kind: "guest" });
    const memberLink = await invite({ kind: "member", organization_id: organizationId });
    const personId = await signIn();
    expect((await accept(guestLink.token)).status).toBe(200);
    expect((await frameList())[0]).toMatchObject({ access: "guest" });
    expect((await accept(memberLink.token)).status).toBe(200);
    expect((await frameList())[0]).toMatchObject({ access: "member" });
    expect(await db.select().from(frameShares).where(eq(frameShares.accountId, personId))).toEqual([]);
    expect((await workspace()).shared_frame_count).toBe(0);
  });
});

describe("scenes on a frame more than one person uses", () => {
  async function frameWithGuest() {
    const ownerId = await signIn("Olive Owner");
    const frame = await seedFrame(ownerId, "Grandma's frame");
    const link = await invite({ frame_ids: [frame.id], kind: "guest" });
    const guestId = await signIn("Gus Guest");
    expect((await accept(link.token)).status).toBe(200);
    return { frame, guestId, ownerId };
  }

  it("keeps a guest's own private scene on the frame, for everybody who uses it", async () => {
    const { frame, guestId, ownerId } = await frameWithGuest();
    const ownersScene = await createScene(ownerId, "Owner clock", "private");
    const guestsScene = await createScene(guestId, "Guest photos", "private");

    as(ownerId);
    expect((await assign(frame.id, [{ scene_id: ownersScene.id }])).status).toBe(200);

    // The guest posts the list with a scene of their own added: the owner's
    // private scene stays where it is, though the guest could not install it.
    as(guestId);
    const pushed = await assign(frame.id, [{ scene_id: ownersScene.id }, { scene_id: guestsScene.id }]);
    expect(pushed.status).toBe(200);
    const built = await buildScenesPayloadForFrame(db, frame.id);
    expect("error" in built ? built.error : Object.keys(built.sceneStates).sort()).toEqual(
      [ownersScene.id, guestsScene.id].sort(),
    );

    // Each reads the other's scene at the version the frame holds, and no
    // other scene of theirs.
    const read = (sceneId: string, version?: number) =>
      scenesJson(
        get(`/api/store/scenes/${sceneId}/scenes.json${version ? `?version=${version}` : ""}`),
        { params: Promise.resolve({ sceneId }) },
      );
    expect((await read(ownersScene.id, 1)).status).toBe(200);
    expect((await read(ownersScene.id)).status).toBe(404);
    const elsewhere = await createScene(ownerId, "Owner's other scene", "private");
    expect((await read(elsewhere.id, 1)).status).toBe(404);
    as(ownerId);
    expect((await read(guestsScene.id, 1)).status).toBe(200);

    // A scene that was anybody's when the owner installed it and is its
    // author's alone since: the frame keeps it, and nobody reads it there.
    const authorId = await signIn("Ada Author");
    const wentPrivate = await createScene(authorId, "Was public", "public");
    as(ownerId);
    expect((await assign(frame.id, [{ scene_id: ownersScene.id }, { scene_id: guestsScene.id }, { scene_id: wentPrivate.id }])).status).toBe(200);
    await db.update(storeScenes).set({ visibility: "private" }).where(eq(storeScenes.id, wentPrivate.id));
    expect((await read(wentPrivate.id, 1)).status).toBe(404);
    as(guestId);
    expect((await read(wentPrivate.id, 1)).status).toBe(404);
    as(ownerId);
    expect((await assign(frame.id, [{ scene_id: ownersScene.id }, { scene_id: guestsScene.id }])).status).toBe(200);

    // The owner saves the list again: the guest's scene stays. A newer
    // version of it is the guest's to bring.
    await addVersion(guestsScene.id, 2);
    expect((await assign(frame.id, [{ scene_id: guestsScene.id }, { scene_id: ownersScene.id }])).status).toBe(200);
    const moved = await assign(frame.id, [
      { latest: true, scene_id: guestsScene.id },
      { scene_id: ownersScene.id },
    ]);
    expect(moved.status).toBe(400);
    expect(await moved.json()).toMatchObject({ error: "invalid_scene" });
    expect((await read(guestsScene.id, 2)).status).toBe(404);
    // Nor does the owner put the guest's scene on another frame.
    const other = await seedFrame(ownerId, "Office");
    expect((await assign(other.id, [{ scene_id: guestsScene.id }])).status).toBe(400);

    // The guest is taken off the frame: it keeps what it holds, and gets
    // nothing newer of theirs.
    const removed = await removeFrameGuest(send("DELETE", `/api/frames/${frame.id}/sharing/${guestId}`), {
      params: Promise.resolve({ accountId: guestId, frameId: frame.id }),
    });
    expect(removed.status).toBe(200);
    expect((await assign(frame.id, [{ scene_id: ownersScene.id }, { scene_id: guestsScene.id }])).status).toBe(200);
    const after = await buildScenesPayloadForFrame(db, frame.id);
    expect("error" in after ? after.error : after.sceneStates[guestsScene.id]?.version).toBe(1);
    expect(await buildScenesPayloadForFrame(db, frame.id, { latestSceneIds: new Set([guestsScene.id]) })).toEqual({
      error: "scene_private",
    });
  });

  it("never hands the owner's keys to code a guest brought", async () => {
    const { frame, guestId, ownerId } = await frameWithGuest();
    const keyed = await createScene(ownerId, "Unsplash wall", "public", ["data/unsplash"]);
    const guests = await createScene(guestId, "Guest wall", "private", ["data/unsplash"]);

    as(ownerId);
    expect((await assign(frame.id, [{ scene_id: keyed.id, settings_groups: ["unsplash"] }])).status).toBe(200);
    expect(await grantsOf(frame.id)).toEqual({ [keyed.id]: ["unsplash"] });

    // A guest asks for keys for their own scene: installed, without them.
    // The scene that had its grant keeps it: its code did not change.
    as(guestId);
    const pushed = await assign(frame.id, [
      { scene_id: keyed.id },
      { scene_id: guests.id, settings_groups: ["unsplash"] },
    ]);
    expect(pushed.status).toBe(200);
    expect(await grantsOf(frame.id)).toEqual({ [keyed.id]: ["unsplash"], [guests.id]: [] });

    // A reorder, or the same list again, costs no scene its keys.
    expect((await assign(frame.id, [{ scene_id: guests.id }, { scene_id: keyed.id }])).status).toBe(200);
    expect(await grantsOf(frame.id)).toEqual({ [keyed.id]: ["unsplash"], [guests.id]: [] });

    // The owner grants the guest's scene its keys. The guest then brings a
    // new version of it: other code, so the grant is the owner's to give
    // again.
    as(ownerId);
    expect(
      (
        await assign(frame.id, [
          { scene_id: guests.id, settings_groups: ["unsplash"] },
          { scene_id: keyed.id },
        ])
      ).status,
    ).toBe(200);
    expect(await grantsOf(frame.id)).toEqual({ [keyed.id]: ["unsplash"], [guests.id]: ["unsplash"] });
    await addVersion(guests.id, 2, ["data/unsplash"]);
    as(guestId);
    expect(
      (
        await assign(frame.id, [
          { latest: true, scene_id: guests.id, settings_groups: ["unsplash"] },
          { scene_id: keyed.id },
        ])
      ).status,
    ).toBe(200);
    expect(await grantsOf(frame.id)).toEqual({ [keyed.id]: ["unsplash"], [guests.id]: [] });
    const [row] = await db.select({ groups: frames.serviceSettingGroups }).from(frames).where(eq(frames.id, frame.id));
    expect(row!.groups).toEqual(["unsplash"]);

    // A guest moving the keyed scene to a newer version leaves it without.
    await addVersion(keyed.id, 2, ["data/unsplash"]);
    expect(
      (await assign(frame.id, [{ scene_id: guests.id }, { latest: true, scene_id: keyed.id }])).status,
    ).toBe(200);
    expect(await grantsOf(frame.id)).toEqual({ [keyed.id]: [], [guests.id]: [] });

    // What the list says of each scene is what was granted.
    const listed = (await (
      await listFrameScenes(get(`/api/frames/${frame.id}/scenes`), frameParams(frame.id))
    ).json()) as { scenes: { granted_settings_groups: string[]; scene_id: string }[] };
    expect(listed.scenes.map((scene) => scene.granted_settings_groups)).toEqual([[], []]);
  });
});

describe("what is the owner's on a frame a guest uses", () => {
  async function frameWithGuest(frameosVersion?: string) {
    const ownerId = await signIn("Olive Owner");
    const frame = await seedFrame(ownerId, "Grandma's frame", undefined, frameosVersion);
    const link = await invite({ frame_ids: [frame.id], kind: "guest" });
    const guestId = await signIn("Gus Guest");
    expect((await accept(link.token)).status).toBe(200);
    return { frame, guestId, ownerId };
  }

  const preview = (frameId: string, scenes: Record<string, unknown>[]) =>
    frameEvent(send("POST", `/api/frames/${frameId}/event/uploadScenes`, { sceneId: scenes[0]!.id, scenes }), {
      params: Promise.resolve({ eventName: "uploadScenes", frameId }),
    });

  async function newestPush(frameId: string) {
    const rows = await db
      .select({ payload: frameCommands.payload })
      .from(frameCommands)
      .where(and(eq(frameCommands.frameId, frameId), eq(frameCommands.type, "set_scenes")));
    return rows.map((row) => row.payload as { preview?: Record<string, unknown>; scenes?: { id: string }[] }).at(-1)!;
  }

  const album = `https://cloud.example/api/photos/shared/pk_${"a".repeat(40)}`;

  it("keeps its service keys from a scene a guest previews, then and when it is sent again", async () => {
    const { frame, guestId, ownerId } = await frameWithGuest();
    const keyed = await createScene(ownerId, "Unsplash wall", "public", ["data/unsplash"]);
    as(ownerId);
    expect((await assign(frame.id, [{ scene_id: keyed.id, settings_groups: ["unsplash"] }])).status).toBe(200);

    // A scene with no origin is held to no list on a frame: a guest's is
    // given the empty one, under any id, whatever it says of itself.
    as(guestId);
    const scenes = [
      { edges: [], id: "guests-try", name: "A try", nodes: [{ data: { config: { url: album } }, id: "n1" }] },
      { edges: [], id: "guests-other", name: "Another", nodes: [], origin: { settings: ["unsplash"] } },
    ];
    expect((await preview(frame.id, scenes)).status).toBe(200);
    const pushed = await newestPush(frame.id);
    const sent = Object.fromEntries(
      (pushed.scenes as { id: string; origin?: { settings?: unknown } }[]).map((scene) => [scene.id, scene.origin]),
    );
    expect(sent["guests-try"]).toEqual({ settings: [] });
    expect(sent["guests-other"]).toEqual({ settings: [] });
    expect(pushed.preview).toMatchObject({ by: guestId, scene_id: "guests-try", settings: [] });

    // The owner saves the list: the preview rides along, still without keys.
    const carried = await carriedScenePreview(db, frame.id, []);
    expect(carried?.scene).toMatchObject({ id: "guests-try", origin: { settings: [] } });
    expect(carried?.preview).toMatchObject({ by: guestId, settings: [] });

    // The guest's album link is the guest's: the owner reads the preview
    // without it, and the guest with it.
    const read = async () =>
      JSON.stringify(
        await (await scenePreview(get(`/api/frames/${frame.id}/scene-preview`), frameParams(frame.id))).json(),
      );
    expect(await read()).toContain(album);
    as(ownerId);
    const asOwner = await read();
    expect(asOwner).toContain("guests-try");
    expect(asOwner).not.toContain(album);

    // The owner's own preview is as it was: no list, and nobody named.
    expect((await preview(frame.id, [{ edges: [], id: "owners-try", name: "Mine", nodes: [] }])).status).toBe(200);
    const owners = await newestPush(frame.id);
    expect(owners.scenes!.find((scene) => scene.id === "owners-try")).toEqual({
      edges: [],
      id: "owners-try",
      name: "Mine",
      nodes: [],
    });
    expect(owners.preview).not.toHaveProperty("by");
  });

  it("takes no new code from a guest on a FrameOS that holds no scene to its keys", async () => {
    const { frame, guestId, ownerId } = await frameWithGuest("2026.12.7");
    const ownersScene = await createScene(ownerId, "Owner clock", "public");
    const guestsScene = await createScene(guestId, "Guest photos", "private");
    as(ownerId);
    expect((await assign(frame.id, [{ scene_id: ownersScene.id }])).status).toBe(200);

    as(guestId);
    const previewed = await preview(frame.id, [{ edges: [], id: "guests-try", name: "A try", nodes: [] }]);
    expect(previewed.status).toBe(409);
    expect(await previewed.json()).toMatchObject({ error: "guest_needs_newer_frameos" });
    const added = await assign(frame.id, [{ scene_id: ownersScene.id }, { scene_id: guestsScene.id }]);
    expect(added.status).toBe(409);
    expect(await added.json()).toMatchObject({ error: "guest_needs_newer_frameos" });
    // The list as it stands is theirs to post again, and to take from.
    expect((await assign(frame.id, [{ scene_id: ownersScene.id }])).status).toBe(200);

    // The owner is held to nothing of it, and once the frame is updated
    // neither is the guest.
    as(ownerId);
    expect((await preview(frame.id, [{ edges: [], id: "owners-try", name: "Mine", nodes: [] }])).status).toBe(200);
    await db.update(frames).set({ frameosVersion: "2026.12.8" }).where(eq(frames.id, frame.id));
    as(guestId);
    expect((await assign(frame.id, [{ scene_id: ownersScene.id }, { scene_id: guestsScene.id }])).status).toBe(200);
  });

  it("takes its keys back from a scene whose author takes the held version back", async () => {
    const { frame, guestId, ownerId } = await frameWithGuest();
    const guests = await createScene(guestId, "Guest wall", "private", ["data/unsplash"]);
    as(guestId);
    expect((await assign(frame.id, [{ scene_id: guests.id }])).status).toBe(200);
    as(ownerId);
    expect((await assign(frame.id, [{ scene_id: guests.id, settings_groups: ["unsplash"] }])).status).toBe(200);
    expect(await grantsOf(frame.id)).toEqual({ [guests.id]: ["unsplash"] });

    // The guest publishes other code and takes back what the owner looked
    // at: the frame would move to the new version at its next push.
    await addVersion(guests.id, 2, ["data/unsplash"]);
    as(guestId);
    const yank = (version: number) =>
      yankVersionRoute(send("PATCH", `/api/account/scenes/${guests.id}/versions/${version}`, { yanked: true }), {
        params: Promise.resolve({ sceneId: guests.id, version: String(version) }),
      });
    expect((await yank(1)).status).toBe(200);
    expect(await grantsOf(frame.id)).toEqual({ [guests.id]: [] });

    // The owner's save still goes through, on the version there is, and the
    // keys are theirs to give again.
    as(ownerId);
    expect((await assign(frame.id, [{ scene_id: guests.id }])).status).toBe(200);
    const built = await buildScenesPayloadForFrame(db, frame.id);
    expect("error" in built ? built.error : built.sceneStates[guests.id]?.version).toBe(2);
    expect(await grantsOf(frame.id)).toEqual({ [guests.id]: [] });
    expect((await assign(frame.id, [{ scene_id: guests.id, settings_groups: ["unsplash"] }])).status).toBe(200);
    expect(await grantsOf(frame.id)).toEqual({ [guests.id]: ["unsplash"] });

    // Taking back a version the frame does not hold changes nothing there.
    await addVersion(guests.id, 3, ["data/unsplash"]);
    as(guestId);
    expect((await yank(3)).status).toBe(200);
    expect(await grantsOf(frame.id)).toEqual({ [guests.id]: ["unsplash"] });
  });

  it("keeps a guest from its switches, its view link and the scenes found on it", async () => {
    const { frame, guestId, ownerId } = await frameWithGuest();
    await db.insert(virtualFrames).values({ frameId: frame.id, viewToken: "vf_seeded_view_token" });
    await db.insert(frameDeviceScenes).values({ frameId: frame.id, sceneCount: 1, scenes: [{ id: "found" }] });

    const virtual = async () =>
      (await (await virtualDetails(get(`/api/frames/${frame.id}/virtual`), frameParams(frame.id))).json()) as {
        virtual: { image_url: string | null; view_url: string | null; width: number };
      };
    const found = async () =>
      (await (
        await deviceScenesOffer(get(`/api/frames/${frame.id}/device-scenes`), frameParams(frame.id))
      ).json()) as { device_scenes: unknown };
    const listed = async () =>
      (await (await listFrameScenes(get(`/api/frames/${frame.id}/scenes`), frameParams(frame.id))).json()) as {
        device_scenes: unknown;
      };

    const refusals = await Promise.all([
      setVoicePermissions(
        send("POST", `/api/frames/${frame.id}/voice/permissions`, { create_scenes: true }),
        frameParams(frame.id),
      ),
      setTelemetryEnabled(
        send("POST", `/api/frames/${frame.id}/telemetry/enabled`, { enabled: true }),
        frameParams(frame.id),
      ),
      virtualChange(send("POST", `/api/frames/${frame.id}/virtual`, { reset_link: true }), frameParams(frame.id)),
      deviceScenesAct(send("POST", `/api/frames/${frame.id}/device-scenes`, { action: "dismiss" }), frameParams(frame.id)),
    ]);
    expect(await Promise.all(refusals.map(async (response) => [response.status, (await response.json()).error]))).toEqual(
      refusals.map(() => [403, "guest_not_allowed"]),
    );
    // The frame's own page still draws for them, without the link that
    // shows it to anybody and without what was found on the device.
    const theirs = await virtual();
    expect(theirs.virtual).toMatchObject({ image_url: null, view_url: null });
    expect(theirs.virtual.width).toBeGreaterThan(0);
    expect((await found()).device_scenes).toBeNull();
    expect((await listed()).device_scenes).toBeNull();
    const [token] = await db.select({ token: virtualFrames.viewToken }).from(virtualFrames);
    expect(token!.token).toBe("vf_seeded_view_token");

    as(ownerId);
    expect((await virtual()).virtual.view_url).toContain("vf_seeded_view_token");
    expect((await found()).device_scenes).not.toBeNull();
    expect((await listed()).device_scenes).not.toBeNull();

    // Scenes the board holds and the cloud does not: a push that would
    // remove them is the owner's to allow, whatever a guest says.
    await db
      .update(frames)
      .set({
        hardware: { platform: "esp32-s3", storage: { sceneBytes: { "board-own": 512 }, sceneCount: 1 } },
        scenesChecksum: "local",
      })
      .where(eq(frames.id, frame.id));
    const clock = await createScene(ownerId, "Clock", "public");
    as(guestId);
    const replacing = await assignFrameScenes(
      send("POST", `/api/frames/${frame.id}/scenes`, { replace_own_scenes: true, scenes: [{ scene_id: clock.id }] }),
      frameParams(frame.id),
    );
    expect([replacing.status, (await replacing.json()).error]).toEqual([403, "guest_not_allowed"]);
    as(ownerId);
    const asked = await assign(frame.id, [{ scene_id: clock.id }]);
    expect([asked.status, (await asked.json()).error]).toEqual([409, "frame_has_own_scenes"]);
    await db.update(frames).set({ scenesChecksum: "" }).where(eq(frames.id, frame.id));

    // A board the cloud renders for is one of the owner's plan's: not a
    // guest's to make of it.
    await db.delete(virtualFrames).where(eq(virtualFrames.frameId, frame.id));
    await db.update(frames).set({ hardware: { platform: "esp32-s3" } }).where(eq(frames.id, frame.id));
    as(guestId);
    const remote = await pushSettings(
      send("POST", `/api/frames/${frame.id}/settings`, { settings: { render_mode: "remote" } }),
      frameParams(frame.id),
    );
    expect([remote.status, (await remote.json()).error]).toEqual([403, "guest_not_allowed"]);
  });

  it("does not show a guest who else the frame is shared with", async () => {
    const { frame, guestId, ownerId } = await frameWithGuest();
    // Somebody the owner shares another frame with is added to this one by
    // name: an entry of this frame's trail that says who.
    as(ownerId);
    const other = await seedFrame(ownerId, "Office");
    const second = await invite({ frame_ids: [other.id], kind: "guest" });
    const otherId = await signIn("Greta Guest");
    expect((await accept(second.token)).status).toBe(200);
    as(ownerId);
    const added = await addFrameGuest(
      send("POST", `/api/frames/${frame.id}/sharing`, { account_id: otherId }),
      frameParams(frame.id),
    );
    expect(added.status).toBe(201);

    const trail = async () =>
      JSON.stringify(
        await (await frameActivity(get(`/api/frames/${frame.id}/activity`), frameParams(frame.id))).json(),
      );
    const owners = await trail();
    expect(owners).toContain("frame.shared");
    expect(owners).toContain(otherId);
    as(guestId);
    const guests = await trail();
    expect(guests).not.toContain("frame.share");
    expect(guests).not.toContain("invitation.");
    expect(guests).not.toContain(otherId);
  });
});

describe("what goes with an account", () => {
  it("says in the account's export what it is in and what it shares, by name", async () => {
    const ownerId = await signIn("Ada");
    const frame = await seedFrame(ownerId, "Hall");
    const link = await invite({ frame_ids: [frame.id], kind: "guest" });
    const guestId = await signIn("Grace");
    expect((await accept(link.token)).status).toBe(200);

    const owners = (await buildAccountExport(db, ownerId))!;
    expect(owners.organizations).toEqual([
      {
        joinedAt: expect.any(Date),
        organizationName: "Ada's organization",
        projects: [{ createdAt: expect.any(Date), name: "My frames" }],
        role: "owner",
      },
    ]);
    expect(owners.sharing).toEqual({
      framesSharedByMe: [{ frameName: "Hall", guestName: "Grace", sharedAt: expect.any(Date) }],
      framesSharedWithMe: [],
    });
    // The guest's address is the guest's to export, not the owner's.
    expect(JSON.stringify(owners.sharing)).not.toContain("@");

    const guests = (await buildAccountExport(db, guestId))!;
    expect(guests.organizations).toEqual([]);
    expect(guests.sharing).toEqual({
      framesSharedByMe: [],
      framesSharedWithMe: [{ frameName: "Hall", sharedAt: expect.any(Date) }],
    });
    // Somebody else's frame is not in the guest's list of frames.
    expect(guests.frames).toEqual([]);
  });

  it("keeps what a guest did in the owner's trail, without their address and, once they are gone, without them", async () => {
    const ownerId = await signIn("Ada");
    const frame = await seedFrame(ownerId, "Hall");
    const link = await invite({ frame_ids: [frame.id], kind: "guest" });
    await renameFrame(send("POST", `/api/frames/${frame.id}`, { name: "By owner" }), frameParams(frame.id));
    const guestId = await signIn("Grace");
    expect((await accept(link.token)).status).toBe(200);
    await renameFrame(send("POST", `/api/frames/${frame.id}`, { name: "By guest" }), frameParams(frame.id));

    const renames = () =>
      db
        .select({ accountId: auditEvents.accountId, actor: auditEvents.actor })
        .from(auditEvents)
        .where(eq(auditEvents.eventType, "frame.renamed"))
        .orderBy(auditEvents.createdAt);
    // Both are the owner's rows; each says who it was and from where.
    expect(await renames()).toEqual([
      { accountId: ownerId, actor: expect.objectContaining({ accountId: ownerId, ip: expect.any(String) }) },
      { accountId: ownerId, actor: expect.objectContaining({ accountId: guestId, ip: expect.any(String) }) },
    ]);

    // The owner's account page lists both, and an address only for their own.
    as(ownerId);
    const page = (await (await accountActivity(get("/api/account/activity"))).json()) as {
      events: { event_type: string; ip: string | null }[];
    };
    expect(
      page.events.filter((event) => event.event_type === "frame.renamed").map((event) => event.ip),
    ).toEqual([null, expect.any(String)]);

    // The owner takes the guest off: the trail says whom.
    const removed = await removeFrameGuest(send("DELETE", `/api/frames/${frame.id}/sharing/${guestId}`), {
      params: Promise.resolve({ accountId: guestId, frameId: frame.id }),
    });
    expect(removed.status).toBe(200);
    const removal = () =>
      db
        .select({ metadata: auditEvents.metadata })
        .from(auditEvents)
        .where(eq(auditEvents.eventType, "frame.share_removed"));
    expect(await removal()).toEqual([{ metadata: { with_account_id: guestId } }]);

    // The guest's account goes: the entries stay and stop saying who.
    await forgetAccountInOtherTrails(db, guestId);
    expect(await renames()).toEqual([
      { accountId: ownerId, actor: expect.objectContaining({ accountId: ownerId, ip: expect.any(String) }) },
      { accountId: ownerId, actor: { kind: "account" } },
    ]);
    expect(await removal()).toEqual([{ metadata: {} }]);
    expect(JSON.stringify(await db.select().from(auditEvents).where(eq(auditEvents.accountId, ownerId)))).not.toContain(
      guestId,
    );
    // The owner's going changes nothing of their own trail here: that one is
    // kept and pruned as it always was (scripts/db-cleanup.sh).
    await forgetAccountInOtherTrails(db, ownerId);
    expect((await renames())[0]!.actor).toMatchObject({ accountId: ownerId });
  });

  it("takes an owner's organization and frames, and a guest's shares, with the account", async () => {
    const ownerId = await signIn();
    const frame = await seedFrame(ownerId, "Hall");
    const link = await invite({ frame_ids: [frame.id], kind: "guest" });
    const guestId = await signIn();
    expect((await accept(link.token)).status).toBe(200);
    const leavingId = await signIn();
    await workspace();

    // A guest's account goes: the frame stays, the share does not.
    await db.delete(accounts).where(eq(accounts.id, guestId));
    expect(await db.select().from(frameShares)).toEqual([]);
    expect(await db.select({ id: frames.id }).from(frames)).toEqual([{ id: frame.id }]);

    // An owner's account goes: its organization, projects and frames with it.
    await db.delete(accounts).where(eq(accounts.id, ownerId));
    expect(await db.select({ id: frames.id }).from(frames)).toEqual([]);
    expect(
      await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.ownerAccountId, ownerId)),
    ).toEqual([]);
    // Somebody else's is untouched.
    expect(
      await db
        .select({ id: organizationMembers.id })
        .from(organizationMembers)
        .innerJoin(projects, eq(projects.organizationId, organizationMembers.organizationId))
        .where(and(eq(organizationMembers.accountId, leavingId))),
    ).toHaveLength(1);
  });
});
