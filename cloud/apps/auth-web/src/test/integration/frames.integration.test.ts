import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { zipSync } from "fflate";
import { NextRequest } from "next/server";
import {
  billingPlans,
  createDb,
  frameCommands,
  frameEnrollmentTokens,
  frameLogs,
  frames,
  frameSceneAssignments,
  linkedClients,
  sessions,
  storeScenes,
  storeSceneVersions,
  subscriptions,
  upsertAccountFromIdentity,
} from "@frameos-cloud/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as mintClaimToken } from "../../../app/api/frames/claim-tokens/route";
import { POST as enrollFrame } from "../../../app/api/frames/enroll/route";
import { GET as backendGrants } from "../../../app/api/backends/grants/route";
import { POST as backendInventory } from "../../../app/api/backends/inventory/route";
import { buildAccountExport } from "../../lib/account-export";
import { GET as listFrames } from "../../../app/api/frames/route";
import { POST as sendCommand } from "../../../app/api/frames/[frameId]/command/route";
import { GET as listPendingCommands } from "../../../app/api/frames/[frameId]/commands/route";
import { DELETE as cancelPendingCommand } from "../../../app/api/frames/[frameId]/commands/[commandId]/route";
import { POST as confirmFrame } from "../../../app/api/frames/[frameId]/confirm/route";
import { POST as postFrameEvent } from "../../../app/api/frames/[frameId]/event/[eventName]/route";
import { GET as getFrameLogs } from "../../../app/api/frames/[frameId]/logs/route";
import { GET as getFrameLogsFull } from "../../../app/api/frames/[frameId]/logs/full/route";
import { POST as revokeFrameRoute } from "../../../app/api/frames/[frameId]/revoke/route";
import {
  GET as getFrameScenes,
  POST as assignFrameScenes,
} from "../../../app/api/frames/[frameId]/scenes/route";
import { POST as updateFrameScene } from "../../../app/api/frames/[frameId]/scenes/update/route";
import { POST as addFrameScene } from "../../../app/api/frames/[frameId]/scenes/add/route";
import {
  GET as getDeviceScenes,
  POST as postDeviceScenes,
} from "../../../app/api/frames/[frameId]/device-scenes/route";
import { storeFrameDeviceScenes } from "../../lib/device-scenes";
import { POST as pushFrameSchedule } from "../../../app/api/frames/[frameId]/schedule/route";
import { POST as pushFrameSettings } from "../../../app/api/frames/[frameId]/settings/route";
import {
  GET as getFrameDetail,
  POST as renameFrameRoute,
} from "../../../app/api/frames/[frameId]/route";
import { POST as restartFrameRoute } from "../../../app/api/frames/[frameId]/restart/route";
import { POST as rebootFrameRoute } from "../../../app/api/frames/[frameId]/reboot/route";
import {
  allowedFrameSettings,
  enqueueFrameCommand,
  esp32SettableKeys,
  maxClaimTokensPerAccount,
  maxFramesPerAccount,
  maxScenesPayloadBytes,
  verifyFrameSignature,
} from "../../lib/frames";
import { resetRateLimitForTests } from "../../lib/rate-limit";
import { recentApprovalMaxAgeSeconds } from "../../lib/recent-auth";
import { hashSecret } from "../../lib/secrets";
import { createSession, sessionCookieName } from "../../lib/session";
import { countCloudRenderedFramesForAccount } from "../../lib/usage";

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

afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});

beforeEach(async () => {
  resetRateLimitForTests();
  cookieJar.clear();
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

function postJson(
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return new NextRequest(new URL(path, baseUrl), {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
    method: "POST",
  });
}

function getRequest(path: string, headers: Record<string, string> = {}) {
  return new NextRequest(new URL(path, baseUrl), { headers, method: "GET" });
}

function deleteRequest(path: string, headers: Record<string, string> = {}) {
  return new NextRequest(new URL(path, baseUrl), { headers, method: "DELETE" });
}

const routeParams = (frameId: string) => ({
  params: Promise.resolve({ frameId }),
});

const commandRouteParams = (frameId: string, commandId: string) => ({
  params: Promise.resolve({ commandId, frameId }),
});

async function signIn() {
  userCounter += 1;
  const providerSubject = `frame-user-${userCounter}`;
  const { accountId } = await upsertAccountFromIdentity(db, {
    displayName: `Frames User ${userCounter}`,
    email: `frames-${userCounter}@example.com`,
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
  cookieJar.set(sessionCookieName, token);
  return accountId;
}

function deviceKeypair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  // Raw key = last 32 bytes of the SPKI structure.
  const rawPublic = Buffer.from(spki.subarray(spki.length - 32));
  return {
    privateKey,
    publicKeyBase64: rawPublic.toString("base64"),
    sign: (message: Buffer) =>
      cryptoSign(null, message, privateKey).toString("base64"),
  };
}

async function mintToken(name?: string) {
  const response = await mintClaimToken(
    postJson("/api/frames/claim-tokens", name ? { name } : {}, {
      origin: baseUrl,
    }),
  );
  expect(response.status).toBe(200);
  const payload = (await response.json()) as { claim_token: string };
  return payload.claim_token;
}

async function enroll(
  claimToken: string,
  publicKeyBase64: string,
  extra: Record<string, unknown> = {},
) {
  return enrollFrame(
    postJson("/api/frames/enroll", {
      claim_token: claimToken,
      frameos_version: "2026.8.1",
      hardware: { height: 480, platform: "pi-zero2w", width: 800 },
      public_key: publicKeyBase64,
      ...extra,
    }),
  );
}

async function enrolledFrame() {
  const accountId = await signIn();
  const keys = deviceKeypair();
  const claimToken = await mintToken("Kitchen frame");
  const response = await enroll(claimToken, keys.publicKeyBase64);
  expect(response.status).toBe(200);
  const payload = (await response.json()) as {
    access_token: string;
    frame_id: string;
    status: string;
  };
  return { accountId, keys, ...payload };
}

// A frame that is still PENDING: every enrollment of a multi-use token is
// (an SD image can be copied, so its first redeemer proves nothing).
async function enrolledPendingFrame() {
  const accountId = await signIn();
  const keys = deviceKeypair();
  const minted = await mintClaimToken(
    postJson("/api/frames/claim-tokens", { multi_use: true }, { origin: baseUrl }),
  );
  expect(minted.status).toBe(200);
  const { claim_token: claimToken } = (await minted.json()) as {
    claim_token: string;
  };
  const response = await enroll(claimToken, keys.publicKeyBase64);
  expect(response.status).toBe(200);
  const payload = (await response.json()) as {
    access_token: string;
    frame_id: string;
    status: string;
  };
  expect(payload.status).toBe("pending");
  return { accountId, keys, ...payload };
}

// Fill an account up to `count` frames without going through enrollment, so
// quota tests do not need `count` round trips through the route.
async function seedFrames(accountId: string, count: number) {
  for (let index = 0; index < count; index += 1) {
    const [client] = await db
      .insert(linkedClients)
      .values({
        accountId,
        clientKind: "frame",
        providerClientMetadata: { requestedScopes: ["frame:managed"] },
        publicDisplayName: `Seeded frame ${index}`,
        tokenReference: hashSecret(`fc_link_seed_${accountId}_${index}`),
      })
      .returning();
    await db.insert(frames).values({
      accountId,
      linkedClientId: client!.id,
      name: `Seeded frame ${index}`,
      publicKey: deviceKeypair().publicKeyBase64,
      status: "active",
    });
  }
}

async function frameRow(frameId: string) {
  const [row] = await db.select().from(frames).where(eq(frames.id, frameId));
  if (!row) {
    throw new Error("frame not found");
  }
  return row;
}

async function claimTokenUseCount(claimToken: string) {
  const [row] = await db
    .select()
    .from(frameEnrollmentTokens)
    .where(eq(frameEnrollmentTokens.tokenHash, hashSecret(claimToken)));
  return row?.useCount ?? -1;
}

function sceneZip(sceneId: string) {
  const scenes = [
    {
      edges: [],
      id: sceneId,
      name: `Scene ${sceneId}`,
      nodes: [],
    },
  ];
  return Buffer.from(
    zipSync({
      "scene/scenes.json": new TextEncoder().encode(JSON.stringify(scenes)),
      "scene/template.json": new TextEncoder().encode(
        JSON.stringify({ name: `Scene ${sceneId}` }),
      ),
    }),
  );
}

// Mirrors what store-publish.ts writes: risk flags live on the version, and
// store_scenes.risk_flags is only a denormalized copy of the LATEST version's.
async function createStoreScene(
  accountId: string,
  options: {
    name: string;
    riskFlags?: string[];
    visibility?: "private" | "public";
  },
) {
  const [scene] = await db
    .insert(storeScenes)
    .values({
      accountId,
      latestVersion: 1,
      name: options.name,
      riskFlags: options.riskFlags ?? [],
      slug: options.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      status: "active",
      visibility: options.visibility ?? "private",
    })
    .returning();
  if (!scene) {
    throw new Error("scene insert failed");
  }
  await db.insert(storeSceneVersions).values({
    content: sceneZip(scene.id),
    contentType: "application/zip",
    riskFlags: options.riskFlags ?? [],
    sceneId: scene.id,
    sha256: "test",
    sizeBytes: 1000,
    version: 1,
  });
  return scene;
}

// Publish another version of an existing scene, exactly as store-publish
// does: a new immutable version row plus store_scenes.risk_flags overwritten
// with the new version's flags.
async function publishSceneVersion(
  sceneId: string,
  version: number,
  riskFlags: string[] = [],
  // The version's declared minimum FrameOS (template.json's frameosVersion);
  // the scene row mirrors the latest version's, as store-publish does.
  frameosVersion: string | null = null,
) {
  await db.insert(storeSceneVersions).values({
    content: sceneZip(`${sceneId}-v${version}`),
    contentType: "application/zip",
    frameosVersion,
    riskFlags,
    sceneId,
    sha256: `test-v${version}`,
    sizeBytes: 1000,
    version,
  });
  await db
    .update(storeScenes)
    .set({ frameosVersion, latestVersion: version, riskFlags })
    .where(eq(storeScenes.id, sceneId));
}

describe("claim token time zone", () => {
  // A frame cannot know where it is; the browser that adds it can. The zone
  // rides the claim token, enrollment stores it as the frame's `timezone`
  // setting and queues the same set_settings push the settings panel makes —
  // frames used to come up on UTC and show the wrong time.
  it("seeds the enrolled frame's time zone from the token", async () => {
    await signIn();
    const keys = deviceKeypair();
    const mint = await mintClaimToken(
      postJson(
        "/api/frames/claim-tokens",
        { name: "Hall clock", timezone: "Europe/Brussels" },
        { origin: baseUrl },
      ),
    );
    expect(mint.status).toBe(200);
    const { claim_token } = (await mint.json()) as { claim_token: string };
    const response = await enroll(claim_token, keys.publicKeyBase64);
    expect(response.status).toBe(200);
    const { frame_id } = (await response.json()) as { frame_id: string };

    const [frame] = await db.select().from(frames).where(eq(frames.id, frame_id));
    expect(frame?.settings).toEqual({ timezone: "Europe/Brussels" });
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    const push = commands.find((command) => command.type === "set_settings");
    expect(push?.payload).toEqual({ settings: { timezone: "Europe/Brussels" } });
  });

  it("drops a malformed zone rather than refusing the token", async () => {
    await signIn();
    const keys = deviceKeypair();
    const mint = await mintClaimToken(
      postJson(
        "/api/frames/claim-tokens",
        { timezone: "not a zone; drop table" },
        { origin: baseUrl },
      ),
    );
    expect(mint.status).toBe(200);
    const { claim_token } = (await mint.json()) as { claim_token: string };
    const response = await enroll(claim_token, keys.publicKeyBase64);
    expect(response.status).toBe(200);
    const { frame_id } = (await response.json()) as { frame_id: string };
    const [frame] = await db.select().from(frames).where(eq(frames.id, frame_id));
    expect(frame?.settings ?? null).toBeNull();
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    expect(commands.some((command) => command.type === "set_settings")).toBe(false);
  });

  // The enrollment seed shares the settings route's firmware gate: ESP32
  // firmware before 2026.8.34 refuses the WHOLE set_settings verb on
  // `timezone`, so an early board keeps the stored setting and gets no push
  // (the seed used to skip the gate and queue a push the device then refused).
  it("stores but does not push the zone to an esp32 below the 2026.8.34 floor", async () => {
    await signIn();
    const keys = deviceKeypair();
    const mint = await mintClaimToken(
      postJson(
        "/api/frames/claim-tokens",
        { name: "Early esp32", timezone: "Europe/Brussels" },
        { origin: baseUrl },
      ),
    );
    const { claim_token } = (await mint.json()) as { claim_token: string };
    const response = await enroll(claim_token, keys.publicKeyBase64, {
      frameos_version: "2026.8.33",
      hardware: { height: 480, platform: "ESP32-S3", width: 800 },
    });
    expect(response.status).toBe(200);
    const { frame_id } = (await response.json()) as { frame_id: string };
    const [frame] = await db.select().from(frames).where(eq(frames.id, frame_id));
    expect(frame?.settings).toEqual({ timezone: "Europe/Brussels" });
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    expect(commands.some((command) => command.type === "set_settings")).toBe(false);
  });

  it("pushes the zone to an esp32 that reports 2026.8.34 or newer", async () => {
    await signIn();
    const keys = deviceKeypair();
    const mint = await mintClaimToken(
      postJson(
        "/api/frames/claim-tokens",
        { name: "Current esp32", timezone: "Europe/Brussels" },
        { origin: baseUrl },
      ),
    );
    const { claim_token } = (await mint.json()) as { claim_token: string };
    const response = await enroll(claim_token, keys.publicKeyBase64, {
      frameos_version: "2026.8.34",
      hardware: { height: 480, platform: "ESP32-S3", width: 800 },
    });
    expect(response.status).toBe(200);
    const { frame_id } = (await response.json()) as { frame_id: string };
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    const push = commands.find((command) => command.type === "set_settings");
    // The tzdata slice rides along when the lookup succeeds (network); the
    // zone name itself is what the test pins.
    expect((push?.payload as { settings: Record<string, unknown> }).settings.timezone).toBe(
      "Europe/Brussels",
    );
  });
});

describe("claim token settings", () => {
  // The flasher's pick of a USB disk device (docs/usb-disk.md): the board is
  // told the display's folder and size over its console, and the frame starts
  // with the same settings, so the workspace shows what the board does.
  const em32dx = { usb_folder: "SAMSUNG_E-Paper", usb_height: 2560, usb_inks: "spectra6", usb_width: 1440 };
  const usbDisk = {
    frameos_version: "2026.12.2",
    hardware: { height: 2560, panel: "USB_DISK", platform: "ESP32-S3", width: 1440 },
  };

  async function mintWith(body: Record<string, unknown>) {
    return mintClaimToken(postJson("/api/frames/claim-tokens", body, { origin: baseUrl }));
  }

  // A paid plan the way "Sync plans" writes one.
  async function subscribe(accountId: string, cloudRendered: number) {
    const code = `usb-disk-render-${cloudRendered}`;
    await db
      .insert(billingPlans)
      .values({
        code,
        entitlements: { cloud_rendered_frames: cloudRendered, frames: 40 },
        marginBasisPoints: 3000,
        name: "USB disk",
        priceMicros: BigInt(cloudRendered + 1) * 1_000_000n,
      })
      .onConflictDoNothing();
    await db.insert(subscriptions).values({ accountId, planCode: code });
  }

  it("starts the frame with the display's settings, and pushes the board nothing", async () => {
    await signIn();
    const mint = await mintWith({ name: "EM32DX", settings: em32dx });
    expect(mint.status).toBe(200);
    const { claim_token } = (await mint.json()) as { claim_token: string };
    const response = await enroll(claim_token, deviceKeypair().publicKeyBase64, usbDisk);
    expect(response.status).toBe(200);
    const { frame_id } = (await response.json()) as { frame_id: string };

    const [frame] = await db.select().from(frames).where(eq(frames.id, frame_id));
    expect(frame?.settings).toEqual(em32dx);
    const commands = await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame_id));
    expect(commands.some((command) => command.type === "set_settings")).toBe(false);
  });

  it("refuses a seed that is no USB disk setting, or a value the board would refuse", async () => {
    await signIn();
    for (const settings of [
      { wifi_ssid: "home" },
      { ...em32dx, rotate: 90 },
      { usb_width: 5 },
      { render_mode: "cloud" },
      ["usb_folder"],
    ]) {
      const mint = await mintWith({ settings });
      expect(mint.status, JSON.stringify(settings)).toBe(400);
    }
  });

  it("counts a seed the cloud draws for against the plan's frames drawn by the cloud", async () => {
    const accountId = await signIn();
    const mint = await mintWith({ settings: { ...em32dx, render_mode: "remote" } });
    const { claim_token } = (await mint.json()) as { claim_token: string };

    // The free plan has none: refused, and the token keeps its budget.
    const refused = await enroll(claim_token, deviceKeypair().publicKeyBase64, usbDisk);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe("cloud_rendered_frame_quota_exceeded");
    expect(await claimTokenUseCount(claim_token)).toBe(0);

    await subscribe(accountId, 1);
    const accepted = await enroll(claim_token, deviceKeypair().publicKeyBase64, usbDisk);
    expect(accepted.status).toBe(200);
    const { frame_id } = (await accepted.json()) as { frame_id: string };
    const [frame] = await db.select().from(frames).where(eq(frames.id, frame_id));
    expect(frame?.settings).toEqual({ ...em32dx, render_mode: "remote" });
  });

  it("asks for room at mint when a re-enrollment would have the cloud draw the frame", async () => {
    const accountId = await signIn();
    const first = await mintWith({ name: "EM32DX" });
    const { claim_token } = (await first.json()) as { claim_token: string };
    const enrolled = await enroll(claim_token, deviceKeypair().publicKeyBase64, usbDisk);
    const { frame_id } = (await enrolled.json()) as { frame_id: string };

    const settings = { ...em32dx, render_mode: "remote" };
    const refused = await mintWith({ frame_id, settings });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe("cloud_rendered_frame_quota_exceeded");

    await subscribe(accountId, 1);
    const mint = await mintWith({ frame_id, settings });
    expect(mint.status).toBe(200);
    const bound = (await mint.json()) as { claim_token: string };
    const response = await enroll(bound.claim_token, deviceKeypair().publicKeyBase64, usbDisk);
    expect(response.status).toBe(200);
    const [frame] = await db.select().from(frames).where(eq(frames.id, frame_id));
    expect(frame?.settings).toEqual(settings);
  });

  it("leaves a re-enrolled frame drawing its own scenes when the plan filled since the mint", async () => {
    const accountId = await signIn();
    await subscribe(accountId, 1);
    const first = await mintWith({ name: "EM32DX" });
    const { claim_token } = (await first.json()) as { claim_token: string };
    const enrolled = await enroll(claim_token, deviceKeypair().publicKeyBase64, usbDisk);
    const { frame_id } = (await enrolled.json()) as { frame_id: string };
    const mint = await mintWith({ frame_id, settings: { ...em32dx, render_mode: "remote" } });
    const bound = (await mint.json()) as { claim_token: string };

    // Another frame takes the plan's one place before the board enrolls.
    const other = await mintWith({ name: "C3", settings: { render_mode: "remote" } });
    const otherToken = (await other.json()) as { claim_token: string };
    expect((await enroll(otherToken.claim_token, deviceKeypair().publicKeyBase64, usbDisk)).status).toBe(200);

    const response = await enroll(bound.claim_token, deviceKeypair().publicKeyBase64, usbDisk);
    expect(response.status).toBe(200);
    const [frame] = await db.select().from(frames).where(eq(frames.id, frame_id));
    expect(frame?.settings).toEqual({ ...em32dx, render_mode: "local" });
    // The board was told remote over its console: it is told otherwise.
    const commands = await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame_id));
    const push = commands.find((command) => command.type === "set_settings");
    expect((push?.payload as { settings: Record<string, unknown> }).settings).toMatchObject({ render_mode: "local" });
  });
});

describe("cloud-managed frame enrollment", () => {
  it("enrolls with a single-use claim token, born active (auto-confirmed)", async () => {
    const accountId = await signIn();
    const keys = deviceKeypair();
    const claimToken = await mintToken("Kitchen frame");
    expect(claimToken.startsWith("FRCT_")).toBe(true);

    // The device asserts its own name — a stock ESP32 always sends its
    // default hostname "frameos" — and the owner's mint-time name must win.
    const response = await enroll(claimToken, keys.publicKeyBase64, {
      // Where the device's admin page lives, for the cloud sign-in redirect.
      local_origin: "http://kitchen.local:8787/",
      name: "frameos",
    });
    expect(response.status).toBe(200);
    const payload = (await response.json()) as Record<string, unknown>;
    // Minting the single-use token was the owner's deliberate act; no extra
    // Confirm click.
    expect(payload.status).toBe("active");
    expect(payload.token_type).toBe("Bearer");
    // The FULL grant, not just frame:managed — the device stores this string
    // as its local scope list and gates its telemetry push loops (and its
    // service-settings pull) on it.
    expect(payload.scope).toBe(
      "frame:managed settings:services telemetry:logs telemetry:metrics",
    );
    expect(payload.ws_path).toBe("/api/frames/ws");
    expect(typeof payload.access_token).toBe("string");

    // The linked client is real and carries the claim-token grant.
    const [frame] = await db
      .select()
      .from(frames)
      .where(eq(frames.accountId, accountId));
    expect(frame?.name).toBe("Kitchen frame");
    expect(frame?.publicKey).toBe(keys.publicKeyBase64);
    const [client] = await db
      .select()
      .from(linkedClients)
      .where(eq(linkedClients.id, frame!.linkedClientId));
    expect(client?.clientKind).toBe("frame");
    // Recorded like the device flow records the browser's origin: it is the
    // only redirect target /api/frameos/login/start accepts, so without it
    // "Sign in with FrameOS Cloud" on the device fails invalid_redirect_uri.
    expect(client?.localOrigin).toBe("http://kitchen.local:8787");

    // Single use: replaying the claim token fails.
    const replay = await enroll(claimToken, deviceKeypair().publicKeyBase64);
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { error: string }).error).toBe(
      "invalid_claim_token",
    );

    // Confirm: pending → active.
    const confirm = await confirmFrame(
      postJson(`/api/frames/${frame!.id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame!.id),
    );
    expect(confirm.status).toBe(200);
    const [confirmed] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame!.id));
    expect(confirmed?.status).toBe("active");
  });

  // Confirming is NOT a sudo-mode action. It briefly was (the 2 h approval
  // window), and the workspace's "Confirm frame" button then answered
  it("tells a pending frame nothing of the account it would join", async () => {
    const { access_token, frame_id } = await enrolledPendingFrame();
    const bearer = { authorization: `Bearer ${access_token}` };
    const grants = () => backendGrants(new NextRequest(`${baseUrl}/api/backends/grants`, { headers: bearer }));
    const inventory = () => backendInventory(postJson("/api/backends/inventory", {}, bearer));
    for (const refused of [await grants(), await inventory()]) {
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: "frame_not_active" });
    }
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    expect((await grants()).status).toBe(200);
    expect((await inventory()).status).toBe(200);
  });

  // "Could not confirm the frame (reauth_required) — try again" forever: a
  // new user's very first step, dead until they signed out and back in.
  // Revoke and delete keep their gate; adding a frame is additive.
  it("confirms a pending frame from a session that signed in long ago", async () => {
    const { accountId, frame_id } = await enrolledPendingFrame();
    await db
      .update(sessions)
      .set({
        authenticatedAt: new Date(
          Date.now() - (recentApprovalMaxAgeSeconds + 60 * 60) * 1000,
        ),
      })
      .where(eq(sessions.accountId, accountId));

    const confirm = await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    expect(confirm.status).toBe(200);
    expect(((await confirm.json()) as { status: string }).status).toBe("active");
    const [row] = await db.select().from(frames).where(eq(frames.id, frame_id));
    expect(row?.status).toBe("active");
  });

  // ws_url is the device-side analogue of the SPA's cloud_ws_origin
  // injection (app/frames/[[...path]]/route.test.ts): present only when the
  // management WebSocket lives somewhere other than {cloud_url}{ws_path}.
  it("offers ws_url from FRAME_HUB_PUBLIC_URL, ws-scheme, trailing slash and all", async () => {
    await signIn();
    process.env.FRAME_HUB_PUBLIC_URL = "https://hub.frameos.net/";
    try {
      const claimToken = await mintToken();
      const response = await enroll(claimToken, deviceKeypair().publicKeyBase64);
      expect(response.status).toBe(200);
      const payload = (await response.json()) as Record<string, unknown>;
      expect(payload.ws_path).toBe("/api/frames/ws");
      expect(payload.ws_url).toBe("wss://hub.frameos.net/api/frames/ws");
    } finally {
      delete process.env.FRAME_HUB_PUBLIC_URL;
    }
  });

  it("defaults ws_url to the dev hub port for loopback request hosts", async () => {
    // baseUrl is http://localhost:3000 — a dev server, where nothing on the
    // request origin speaks WebSocket; the hub is a second process on :3100.
    await signIn();
    const claimToken = await mintToken();
    const response = await enroll(claimToken, deviceKeypair().publicKeyBase64);
    expect(response.status).toBe(200);
    const payload = (await response.json()) as Record<string, unknown>;
    expect(payload.ws_url).toBe("ws://localhost:3100/api/frames/ws");
  });

  it("never hands a production device the loopback dev hub", async () => {
    // Behind nginx the standalone server sees every request as localhost
    // (request.url is not rebuilt from the forwarded Host), so the dev
    // default above would ship `ws://localhost:3100` to real frames. In
    // production the hub is same-origin; only FRAME_HUB_PUBLIC_URL overrides.
    await signIn();
    vi.stubEnv("NODE_ENV", "production");
    try {
      const claimToken = await mintToken();
      const response = await enroll(claimToken, deviceKeypair().publicKeyBase64);
      expect(response.status).toBe(200);
      const payload = (await response.json()) as Record<string, unknown>;
      expect(payload.ws_path).toBe("/api/frames/ws");
      expect("ws_url" in payload).toBe(false);

      process.env.FRAME_HUB_PUBLIC_URL = "https://hub.frameos.net";
      const second = await enroll(await mintToken(), deviceKeypair().publicKeyBase64);
      expect(second.status).toBe(200);
      const explicit = (await second.json()) as Record<string, unknown>;
      expect(explicit.ws_url).toBe("wss://hub.frameos.net/api/frames/ws");
    } finally {
      vi.unstubAllEnvs();
      delete process.env.FRAME_HUB_PUBLIC_URL;
    }
  });

  it("omits ws_url for a public host without FRAME_HUB_PUBLIC_URL", async () => {
    // In production nginx proxies ws_path on the same origin, so the default
    // contract needs no override — and we never guess a second port there.
    await signIn();
    const claimToken = await mintToken();
    const response = await enrollFrame(
      new NextRequest(new URL("/api/frames/enroll", "https://cloud.frameos.net"), {
        body: JSON.stringify({
          claim_token: claimToken,
          public_key: deviceKeypair().publicKeyBase64,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as Record<string, unknown>;
    expect(payload.ws_path).toBe("/api/frames/ws");
    expect("ws_url" in payload).toBe(false);
  });

  it("uses the device-sent name only when the claim token carries none", async () => {
    // Install-script and SD-image tokens are minted without a name; there
    // the device's own name (baked into the image, or its hostname) is the
    // best available. With neither, the placeholder applies.
    const accountId = await signIn();
    const named = await enroll(await mintToken(), deviceKeypair().publicKeyBase64, {
      name: "Hallway",
    });
    expect(named.status).toBe(200);
    const anonymous = await enroll(await mintToken(), deviceKeypair().publicKeyBase64);
    expect(anonymous.status).toBe(200);

    const rows = await db
      .select()
      .from(frames)
      .where(eq(frames.accountId, accountId));
    expect(rows.map((row) => row.name).sort()).toEqual([
      "FrameOS frame",
      "Hallway",
    ]);
  });

  it("multi-use claim tokens enroll distinct frames until the budget is spent", async () => {
    const accountId = await signIn();
    const mintResponse = await mintClaimToken(
      postJson(
        "/api/frames/claim-tokens",
        { max_uses: 2, name: "SD batch" },
        { origin: baseUrl },
      ),
    );
    expect(mintResponse.status).toBe(200);
    const minted = (await mintResponse.json()) as {
      claim_token: string;
      max_uses: number;
    };
    expect(minted.max_uses).toBe(2);

    // Two cards flashed from the same image: two distinct frames, each with
    // its own device keypair, each individually pending.
    const first = await enroll(minted.claim_token, deviceKeypair().publicKeyBase64);
    expect(first.status).toBe(200);
    const second = await enroll(minted.claim_token, deviceKeypair().publicKeyBase64);
    expect(second.status).toBe(200);
    const firstPayload = (await first.json()) as {
      auto_confirmed?: boolean;
      frame_id: string;
      status: string;
    };
    const secondPayload = (await second.json()) as { frame_id: string };
    expect(firstPayload.frame_id).not.toBe(secondPayload.frame_id);
    // The FIRST card is pending too: the image can be copied or leaked, so
    // whoever boots a card first is not thereby the owner. Being born
    // active used to hand that first redeemer `settings:services` and the
    // provisioning scenes — the account's service keys, in effect.
    expect(firstPayload.status).toBe("pending");
    expect(firstPayload.auto_confirmed).toBeUndefined();

    const rows = await db
      .select()
      .from(frames)
      .where(eq(frames.accountId, accountId));
    expect(rows).toHaveLength(2);
    const byFrameId = new Map(rows.map((row) => [row.id, row.status]));
    expect(byFrameId.get(firstPayload.frame_id)).toBe("pending");
    expect(byFrameId.get(secondPayload.frame_id)).toBe("pending");
    expect(rows[0]?.publicKey).not.toBe(rows[1]?.publicKey);

    // The budget is spent: the third card gets invalid_claim_token.
    const third = await enroll(minted.claim_token, deviceKeypair().publicKeyBase64);
    expect(third.status).toBe(400);
    expect(((await third.json()) as { error: string }).error).toBe(
      "invalid_claim_token",
    );

    // Bad budgets are refused.
    const badMint = await mintClaimToken(
      postJson("/api/frames/claim-tokens", { max_uses: 0 }, { origin: baseUrl }),
    );
    expect(badMint.status).toBe(400);
  });

  it("ttl_days stretches the claim code expiry for SD images, within bounds", async () => {
    await signIn();
    const mintResponse = await mintClaimToken(
      postJson(
        "/api/frames/claim-tokens",
        { multi_use: true, ttl_days: 90 },
        { origin: baseUrl },
      ),
    );
    expect(mintResponse.status).toBe(200);
    const minted = (await mintResponse.json()) as { expires_at: string };
    const days =
      (new Date(minted.expires_at).getTime() - Date.now()) / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(89);
    expect(days).toBeLessThanOrEqual(90);

    // "forever" mints a code ~100 years out — effectively never expiring,
    // without a nullable expires_at special case in sweep/redeem.
    const foreverMint = await mintClaimToken(
      postJson(
        "/api/frames/claim-tokens",
        { multi_use: true, ttl_days: "forever" },
        { origin: baseUrl },
      ),
    );
    expect(foreverMint.status).toBe(200);
    const forever = (await foreverMint.json()) as { expires_at: string };
    expect(new Date(forever.expires_at).getFullYear()).toBeGreaterThan(
      new Date().getFullYear() + 90,
    );

    for (const bad of [0, 366, 1.5, "90"]) {
      const badMint = await mintClaimToken(
        postJson(
          "/api/frames/claim-tokens",
          { multi_use: true, ttl_days: bad },
          { origin: baseUrl },
        ),
      );
      expect(badMint.status).toBe(400);
      expect(((await badMint.json()) as { error: string }).error).toBe(
        "invalid_ttl_days",
      );
    }
  });

  it("recycles the oldest unused claim code at the cap instead of locking the account out", async () => {
    const accountId = await signIn();
    // Codes are stored hashed, so an outstanding one can never be shown again.
    // Filling the cap with unused single-use codes must not block minting.
    const minted: string[] = [];
    for (let index = 0; index < maxClaimTokensPerAccount; index += 1) {
      minted.push(await mintToken(`code ${index}`));
    }
    const before = await db
      .select()
      .from(frameEnrollmentTokens)
      .where(eq(frameEnrollmentTokens.accountId, accountId));
    expect(before).toHaveLength(maxClaimTokensPerAccount);

    const next = await mintToken("one more");
    expect(next.startsWith("FRCT_")).toBe(true);

    // Still bounded, and it is the OLDEST code that gave way.
    const after = await db
      .select()
      .from(frameEnrollmentTokens)
      .where(eq(frameEnrollmentTokens.accountId, accountId));
    expect(after).toHaveLength(maxClaimTokensPerAccount);
    const survivingHashes = new Set(after.map((row) => row.tokenHash));
    expect(survivingHashes.has(hashSecret(minted[0]!))).toBe(false);
    expect(survivingHashes.has(hashSecret(minted[1]!))).toBe(true);
    expect(survivingHashes.has(hashSecret(next))).toBe(true);

    // The recycled code is genuinely dead.
    const stale = await enroll(minted[0]!, deviceKeypair().publicKeyBase64);
    expect(stale.status).toBe(400);
    expect(((await stale.json()) as { error: string }).error).toBe(
      "invalid_claim_token",
    );
  });

  it("never recycles a multi-use SD-image code, and says so when the cap is all images", async () => {
    await signIn();
    // A flashed card may still be waiting to enrol; those codes are the
    // enrollment path, so they are held even at the cap.
    for (let index = 0; index < maxClaimTokensPerAccount; index += 1) {
      const response = await mintClaimToken(
        postJson(
          "/api/frames/claim-tokens",
          { max_uses: 2, name: `image ${index}` },
          { origin: baseUrl },
        ),
      );
      expect(response.status).toBe(200);
    }

    const refused = await mintClaimToken(
      postJson("/api/frames/claim-tokens", {}, { origin: baseUrl }),
    );
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe(
      "claim_token_quota_exceeded",
    );
  });

  it("rejects garbage public keys and unknown claim tokens", async () => {
    await signIn();
    const claimToken = await mintToken();
    const badKey = await enroll(claimToken, "not-a-key");
    expect(badKey.status).toBe(400);
    expect(((await badKey.json()) as { error: string }).error).toBe(
      "invalid_public_key",
    );
    // The bad-key attempt must NOT have burned the token: key validation
    // happens before redemption, and a use is spent only by an enrollment
    // that actually commits.
    const good = await enroll(claimToken, deviceKeypair().publicKeyBase64);
    expect(good.status).toBe(200);

    const unknown = await enroll(
      "FRCT_doesnotexist",
      deviceKeypair().publicKeyBase64,
    );
    expect(unknown.status).toBe(400);
  });

  it("keeps the device the only holder of the private key (signature roundtrip)", async () => {
    const { keys } = await enrolledFrame();
    const nonce = Buffer.from("nonce-bytes-for-challenge-response!!");
    const signature = keys.sign(nonce);
    expect(verifyFrameSignature(keys.publicKeyBase64, nonce, signature)).toBe(
      true,
    );
    expect(
      verifyFrameSignature(
        deviceKeypair().publicKeyBase64,
        nonce,
        signature,
      ),
    ).toBe(false);
  });

  it("registers a device-flow linked frame as active (flow B) and pins the key", async () => {
    const accountId = await signIn();
    const keys = deviceKeypair();
    const token = `fc_link_${"a".repeat(40)}`;
    const { hashSecret } = await import("../../lib/secrets");
    await db.insert(linkedClients).values({
      accountId,
      clientKind: "frame",
      providerClientMetadata: {
        requestedScopes: ["frame:link", "frame:managed"],
      },
      publicDisplayName: "Hallway frame",
      tokenReference: hashSecret(token),
    });

    const response = await enrollFrame(
      postJson(
        "/api/frames/enroll",
        {
          hardware: { platform: "pi-zero2w" },
          public_key: keys.publicKeyBase64,
        },
        { authorization: `Bearer ${token}` },
      ),
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as Record<string, unknown>;
    expect(payload.status).toBe("active");
    expect(payload.access_token).toBeUndefined();

    // A device-reported local_origin only fills an empty field (the device
    // flow normally records the browser's own origin at /api/device/start),
    // and a non-local host is dropped rather than refused.
    const [before] = await db
      .select({ localOrigin: linkedClients.localOrigin })
      .from(linkedClients)
      .where(eq(linkedClients.tokenReference, hashSecret(token)));
    expect(before?.localOrigin).toBeNull();
    const publicHost = await enrollFrame(
      postJson(
        "/api/frames/enroll",
        { local_origin: "https://evil.example.com", public_key: keys.publicKeyBase64 },
        { authorization: `Bearer ${token}` },
      ),
    );
    expect(publicHost.status).toBe(200);
    const fill = await enrollFrame(
      postJson(
        "/api/frames/enroll",
        { local_origin: "http://hallway.local:8787", public_key: keys.publicKeyBase64 },
        { authorization: `Bearer ${token}` },
      ),
    );
    expect(fill.status).toBe(200);
    const keep = await enrollFrame(
      postJson(
        "/api/frames/enroll",
        { local_origin: "http://10.0.0.9:8787", public_key: keys.publicKeyBase64 },
        { authorization: `Bearer ${token}` },
      ),
    );
    expect(keep.status).toBe(200);
    const [after] = await db
      .select({ localOrigin: linkedClients.localOrigin })
      .from(linkedClients)
      .where(eq(linkedClients.tokenReference, hashSecret(token)));
    expect(after?.localOrigin).toBe("http://hallway.local:8787");

    // Re-registering with a different key is refused — a stolen bearer token
    // must not be able to swap the device identity.
    const swap = await enrollFrame(
      postJson(
        "/api/frames/enroll",
        { public_key: deviceKeypair().publicKeyBase64 },
        { authorization: `Bearer ${token}` },
      ),
    );
    expect(swap.status).toBe(409);
  });

  it("does not spend a claim-token use when the account is over quota", async () => {
    // A device treats the 4xx as permanent and erases its claim token, so an
    // enrollment that never created a frame must leave the budget intact —
    // otherwise the SD card is permanently unenrollable.
    const accountId = await signIn();
    // Minted first: "Add frame" refuses to mint at quota, but a token minted
    // earlier (or an SD card flashed weeks ago) still shows up at the door.
    const claimToken = await mintToken("Over quota");
    await seedFrames(accountId, maxFramesPerAccount);

    const refused = await enroll(claimToken, deviceKeypair().publicKeyBase64);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe(
      "frame_quota_exceeded",
    );
    expect(await claimTokenUseCount(claimToken)).toBe(0);
    expect(
      await db.select().from(frames).where(eq(frames.accountId, accountId)),
    ).toHaveLength(maxFramesPerAccount);

    // Free a slot and the very same token still enrolls.
    const [victim] = await db
      .select()
      .from(frames)
      .where(eq(frames.accountId, accountId))
      .limit(1);
    await db.delete(frames).where(eq(frames.id, victim!.id));

    const accepted = await enroll(claimToken, deviceKeypair().publicKeyBase64);
    expect(accepted.status).toBe(200);
    expect(await claimTokenUseCount(claimToken)).toBe(1);
  });

  it("a board the cloud would have to render for needs the plan's cloud-rendered entitlement", async () => {
    // The free plan entitles zero cloud-rendered frames (§0.2): an ESP32-C3
    // — no PSRAM, no on-device renderer — is refused at creation, the claim
    // token keeps its budget, and the same token still enrolls an S3.
    await signIn();
    const claimToken = await mintToken("Hallway frame");
    const refused = await enroll(claimToken, deviceKeypair().publicKeyBase64, {
      hardware: { height: 480, platform: "esp32-c3", width: 800 },
    });
    expect(refused.status).toBe(403);
    const body = (await refused.json()) as { error: string; max_cloud_rendered_frames: number };
    expect(body.error).toBe("cloud_rendered_frame_quota_exceeded");
    expect(body.max_cloud_rendered_frames).toBe(0);
    expect(await claimTokenUseCount(claimToken)).toBe(0);

    const pico = await enroll(claimToken, deviceKeypair().publicKeyBase64, {
      hardware: { height: 300, platform: "pico-w", width: 400 },
    });
    expect(pico.status).toBe(403);
    expect(await claimTokenUseCount(claimToken)).toBe(0);

    const accepted = await enroll(claimToken, deviceKeypair().publicKeyBase64, {
      hardware: { height: 480, platform: "esp32-s3", width: 800 },
    });
    expect(accepted.status).toBe(200);
    expect(await claimTokenUseCount(claimToken)).toBe(1);
  });

  it("a frame re-enrolled as such a board takes no place the plan does not have", async () => {
    // A token minted for a frame re-keys it and takes the board's own report
    // with it. One that would have the cloud draw for the frame is not kept
    // on a plan with no place for it: an account over its plan is drawn
    // nothing, every frame of it, and no board's word may take it there.
    const { accountId, frame_id } = await enrolledFrame();
    const mint = await mintClaimToken(postJson("/api/frames/claim-tokens", { frame_id }, { origin: baseUrl }));
    expect(mint.status).toBe(200);
    const { claim_token } = (await mint.json()) as { claim_token: string };
    const rekeyed = deviceKeypair().publicKeyBase64;
    const response = await enroll(claim_token, rekeyed, {
      frameos_version: "2026.12.8",
      hardware: { height: 480, localRenderSupported: false, platform: "esp32-c3", width: 800 },
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { frame_id: string }).frame_id).toBe(frame_id);
    const [frame] = await db.select().from(frames).where(eq(frames.id, frame_id));
    // Re-keyed, with its version, and the hardware the plane had it as.
    expect(frame?.publicKey).toBe(rekeyed);
    expect(frame?.frameosVersion).toBe("2026.12.8");
    expect(frame?.hardware).toEqual({ height: 480, platform: "pi-zero2w", width: 800 });
    expect(await countCloudRenderedFramesForAccount(db, accountId)).toBe(0);
    // Its settings are as they were, and the board is pushed none: only a
    // seed that had the cloud draw is taken back ("claim token settings").
    expect((frame?.settings as Record<string, unknown> | null)?.render_mode).toBeUndefined();
    const commands = await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame_id));
    expect(commands.some((command) => command.type === "set_settings")).toBe(false);
  });

  it("concurrent enrollments on a multi-use token cannot exceed the quota", async () => {
    const accountId = await signIn();
    await seedFrames(accountId, maxFramesPerAccount - 1);
    const mintResponse = await mintClaimToken(
      postJson(
        "/api/frames/claim-tokens",
        { max_uses: 3, name: "Race" },
        { origin: baseUrl },
      ),
    );
    expect(mintResponse.status).toBe(200);
    const { claim_token: claimToken } = (await mintResponse.json()) as {
      claim_token: string;
    };

    const responses = await Promise.all([
      enroll(claimToken, deviceKeypair().publicKeyBase64),
      enroll(claimToken, deviceKeypair().publicKeyBase64),
      enroll(claimToken, deviceKeypair().publicKeyBase64),
    ]);
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([200, 403, 403]);

    const rows = await db
      .select()
      .from(frames)
      .where(eq(frames.accountId, accountId));
    expect(rows).toHaveLength(maxFramesPerAccount);
    // Only the enrollment that committed spent a use.
    expect(await claimTokenUseCount(claimToken)).toBe(1);
  });

  it("is idempotent on (claim token, public key) when the response is lost", async () => {
    const accountId = await signIn();
    const keys = deviceKeypair();
    const claimToken = await mintToken("Retry frame");

    const first = await enroll(claimToken, keys.publicKeyBase64);
    expect(first.status).toBe(200);
    const firstPayload = (await first.json()) as {
      access_token: string;
      frame_id: string;
    };

    // Meanwhile the owner switched a scope off. The retry must report the
    // link's CURRENT grant, not the mint-time one: the device stores the
    // string it gets here as its local scope list.
    const [link] = await db
      .select()
      .from(linkedClients)
      .where(eq(linkedClients.accountId, accountId));
    await db
      .update(linkedClients)
      .set({
        providerClientMetadata: {
          ...(link!.providerClientMetadata as Record<string, unknown>),
          requestedScopes: ["frame:managed", "telemetry:logs"],
        },
      })
      .where(eq(linkedClients.id, link!.id));

    // The device never saw that response and retries the exact same call.
    const retry = await enroll(claimToken, keys.publicKeyBase64);
    expect(retry.status).toBe(200);
    const retryPayload = (await retry.json()) as {
      access_token: string;
      frame_id: string;
      scope: string;
      status: string;
    };
    expect(retryPayload.frame_id).toBe(firstPayload.frame_id);
    expect(retryPayload.scope).toBe("frame:managed telemetry:logs");
    // Single-use enrollments are born active; the replay window still hands
    // the same frame back for a lost response.
    expect(retryPayload.status).toBe("active");
    // No orphan frame, no orphan linked client, no extra use spent.
    expect(
      await db.select().from(frames).where(eq(frames.accountId, accountId)),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(linkedClients)
        .where(eq(linkedClients.accountId, accountId)),
    ).toHaveLength(1);
    expect(await claimTokenUseCount(claimToken)).toBe(1);

    // The token handed back actually works…
    const withRetryToken = await enrollFrame(
      postJson(
        "/api/frames/enroll",
        { public_key: keys.publicKeyBase64 },
        { authorization: `Bearer ${retryPayload.access_token}` },
      ),
    );
    expect(withRetryToken.status).toBe(200);
    expect(
      ((await withRetryToken.json()) as { frame_id: string }).frame_id,
    ).toBe(firstPayload.frame_id);

    // …and pinning still holds: a different key on the same bearer is 409.
    const swap = await enrollFrame(
      postJson(
        "/api/frames/enroll",
        { public_key: deviceKeypair().publicKeyBase64 },
        { authorization: `Bearer ${retryPayload.access_token}` },
      ),
    );
    expect(swap.status).toBe(409);

    // A *different* device replaying a spent single-use token gets nothing.
    const otherDevice = await enroll(
      claimToken,
      deviceKeypair().publicKeyBase64,
    );
    expect(otherDevice.status).toBe(400);
    expect(((await otherDevice.json()) as { error: string }).error).toBe(
      "invalid_claim_token",
    );
  });

  it("replays only a frame the same claim token enrolled", async () => {
    const accountId = await signIn();
    const kitchen = deviceKeypair();
    const kitchenToken = await mintToken("Kitchen");
    const kitchenEnrolled = await enroll(kitchenToken, kitchen.publicKeyBase64);
    expect(kitchenEnrolled.status).toBe(200);
    const kitchenFrameId = ((await kitchenEnrolled.json()) as { frame_id: string }).frame_id;
    const [kitchenLinkBefore] = await db
      .select()
      .from(linkedClients)
      .innerJoin(frames, eq(frames.linkedClientId, linkedClients.id))
      .where(eq(frames.id, kitchenFrameId));

    // A second token of the same account, spent by its own device.
    const hallwayToken = await mintToken("Hallway");
    expect((await enroll(hallwayToken, deviceKeypair().publicKeyBase64)).status).toBe(200);

    // The hallway token plus the kitchen frame's public key is not a
    // lost-response retry of anything: it must not rotate the kitchen
    // frame's credentials.
    const crossed = await enroll(hallwayToken, kitchen.publicKeyBase64);
    expect(crossed.status).toBe(400);
    expect(((await crossed.json()) as { error: string }).error).toBe("invalid_claim_token");
    const [kitchenLinkAfter] = await db
      .select()
      .from(linkedClients)
      .innerJoin(frames, eq(frames.linkedClientId, linkedClients.id))
      .where(eq(frames.id, kitchenFrameId));
    expect(kitchenLinkAfter?.linked_clients.tokenReference).toBe(
      kitchenLinkBefore?.linked_clients.tokenReference,
    );
    expect(kitchenLinkAfter?.linked_clients.previousTokenReference).toBeNull();

    // A multi-use token's EARLIER card still replays, although the token's
    // own frame_id names only its last enrollment.
    const minted = (await (
      await mintClaimToken(
        postJson("/api/frames/claim-tokens", { max_uses: 2, name: "SD batch" }, { origin: baseUrl }),
      )
    ).json()) as { claim_token: string };
    const firstCard = deviceKeypair();
    const firstEnrolled = await enroll(minted.claim_token, firstCard.publicKeyBase64);
    const firstFrameId = ((await firstEnrolled.json()) as { frame_id: string }).frame_id;
    expect((await enroll(minted.claim_token, deviceKeypair().publicKeyBase64)).status).toBe(200);
    const firstRetry = await enroll(minted.claim_token, firstCard.publicKeyBase64);
    expect(firstRetry.status).toBe(200);
    expect(((await firstRetry.json()) as { frame_id: string }).frame_id).toBe(firstFrameId);
    expect(
      await db.select().from(frames).where(eq(frames.accountId, accountId)),
    ).toHaveLength(4);
  });

  it("flow B's first enrollment survives racing itself", async () => {
    // A device that retries before the first response lands (or two boots
    // of one card) used to hit frames_linked_client_unique from the second
    // insert and get a 500 for a frame that does exist.
    const accountId = await signIn();
    const keys = deviceKeypair();
    const token = `fc_link_${"r".repeat(40)}`;
    await db.insert(linkedClients).values({
      accountId,
      clientKind: "frame",
      providerClientMetadata: {
        requestedScopes: ["frame:link", "frame:managed"],
      },
      publicDisplayName: "Racing frame",
      tokenReference: hashSecret(token),
    });
    const attempt = () =>
      enrollFrame(
        postJson(
          "/api/frames/enroll",
          { hardware: { platform: "pi-zero2w" }, public_key: keys.publicKeyBase64 },
          { authorization: `Bearer ${token}` },
        ),
      );
    const responses = await Promise.all([attempt(), attempt(), attempt()]);
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
    const frameIds = new Set(
      await Promise.all(
        responses.map(
          async (response) =>
            ((await response.json()) as { frame_id: string }).frame_id,
        ),
      ),
    );
    expect(frameIds.size).toBe(1);
    expect(
      await db.select().from(frames).where(eq(frames.accountId, accountId)),
    ).toHaveLength(1);
  });

  it("refuses flow B without the frame:managed scope", async () => {
    const accountId = await signIn();
    const token = `fc_link_${"b".repeat(40)}`;
    const { hashSecret } = await import("../../lib/secrets");
    await db.insert(linkedClients).values({
      accountId,
      clientKind: "frame",
      providerClientMetadata: { requestedScopes: ["frame:link"] },
      publicDisplayName: "Unmanaged frame",
      tokenReference: hashSecret(token),
    });
    const response = await enrollFrame(
      postJson(
        "/api/frames/enroll",
        { public_key: deviceKeypair().publicKeyBase64 },
        { authorization: `Bearer ${token}` },
      ),
    );
    expect(response.status).toBe(403);
  });
});

// Re-enrollment: a claim token minted for an EXISTING frame re-keys that row
// instead of forking a duplicate. The scenario is a board that lost its NVS
// (factory reset, full 0x0 flash) or one being pointed at a frame the account
// already has: the device shows up with a brand new keypair and no link
// token, and the workspace must end up with the SAME frame, scenes included.
describe("frame re-enrollment (frame-bound claim tokens)", () => {
  async function mintBoundToken(
    frameId: string,
    body: Record<string, unknown> = {},
  ) {
    return mintClaimToken(
      postJson(
        "/api/frames/claim-tokens",
        { frame_id: frameId, ...body },
        { origin: baseUrl },
      ),
    );
  }

  it("takes the bound token's time zone onto the existing frame and pushes it", async () => {
    // A re-flashed SD card: the builder mints a token FOR this frame with the
    // browser's zone, the card applies it on the device, and the record here
    // has to follow (it stayed null on a real re-flash, 2026-09-04).
    const frame = await enrolledFrame();
    const mint = await mintBoundToken(frame.frame_id, { timezone: "Europe/Brussels" });
    expect(mint.status).toBe(200);
    const minted = (await mint.json()) as { claim_token: string };
    const replacement = deviceKeypair();
    const response = await enroll(minted.claim_token, replacement.publicKeyBase64);
    expect(response.status).toBe(200);
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.frame_id));
    expect(row?.settings).toEqual({ timezone: "Europe/Brussels" });
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame.frame_id));
    const push = commands.find((command) => command.type === "set_settings");
    expect(push?.payload).toEqual({ settings: { timezone: "Europe/Brussels" } });
  });

  it("a push names the scene to show and carries its field values in the same set_scenes", async () => {
    // The scene drawer's "Push & activate": one push, never a second command
    // racing it (the frame opens the scene with these values, fos_cloud.c).
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const scene = await createStoreScene(accountId, { name: "Weather" });
    const push = (body: Record<string, unknown>) =>
      assignFrameScenes(
        postJson(`/api/frames/${frame_id}/scenes`, body, { origin: baseUrl }),
        routeParams(frame_id),
      );
    const latestPush = async () => {
      const [command] = await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.frameId, frame_id))
        .orderBy(desc(frameCommands.createdAt))
        .limit(1);
      return command;
    };

    const shown = await push({
      scenes: [{ scene_id: scene.id }],
      scene_id: scene.id,
      state: { city: "Brussels" },
    });
    expect(shown.status).toBe(200);
    const command = await latestPush();
    expect(command?.type).toBe("set_scenes");
    expect(command?.payload).toMatchObject({ scene_id: scene.id, state: { city: "Brussels" } });

    // Values without a scene to open, or values that are not an object, or
    // too big to be form fields, are refused before anything is queued.
    const before = command?.id;
    expect((await push({ scenes: [{ scene_id: scene.id }], state: { city: "Ghent" } })).status).toBe(400);
    expect((await push({ scenes: [{ scene_id: scene.id }], scene_id: scene.id, state: ["x"] })).status).toBe(400);
    expect(
      (
        await push({
          scenes: [{ scene_id: scene.id }],
          scene_id: scene.id,
          state: { text: "x".repeat(17 * 1024) },
        })
      ).status,
    ).toBe(400);
    expect((await latestPush())?.id).toBe(before);

    // Empty values are no values: the push is the plain one.
    expect((await push({ scenes: [{ scene_id: scene.id }], scene_id: scene.id, state: {} })).status).toBe(200);
    expect((await latestPush())?.payload).not.toHaveProperty("state");
  });

  it("a push keeps a Linux frame on its scene; older ESP32 firmware gets the values as a switch", async () => {
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const first = await createStoreScene(accountId, { name: "First" });
    const shown = await createStoreScene(accountId, { name: "Shown" });
    const push = (body: Record<string, unknown>) =>
      assignFrameScenes(
        postJson(`/api/frames/${frame_id}/scenes`, body, { origin: baseUrl }),
        routeParams(frame_id),
      );
    const queued = async () =>
      db.select().from(frameCommands).where(eq(frameCommands.frameId, frame_id)).orderBy(asc(frameCommands.createdAt));
    const both = [{ scene_id: first.id }, { scene_id: shown.id }];

    // A Linux frame shows the first scene of a push that names none: the push
    // names the one it says it shows (an install, a reorder, a Discard).
    await db
      .update(frames)
      .set({ hardware: { platform: "pi-zero2w" }, lastState: { active_scene: shown.id } })
      .where(eq(frames.id, frame_id));
    expect((await push({ scenes: both })).status).toBe(200);
    expect((await queued()).at(-1)?.payload).toMatchObject({ scene_id: shown.id });
    expect((await queued()).at(-1)?.payload).not.toHaveProperty("state");

    // An ESP32 keeps its scene by itself, and a scene_id costs it a render.
    await db
      .update(frames)
      .set({ hardware: { platform: "esp32-s3" }, frameosVersion: "2026.11.5" })
      .where(eq(frames.id, frame_id));
    expect((await push({ scenes: both })).status).toBe(200);
    expect((await queued()).at(-1)?.payload).not.toHaveProperty("scene_id");

    // Firmware that drops a push's state: the values follow as a switch.
    const before = (await queued()).length;
    expect((await push({ scenes: both, scene_id: first.id, state: { city: "Ghent" } })).status).toBe(200);
    const older = (await queued()).slice(before);
    expect(older.map((command) => command.type)).toEqual(["set_scenes", "set_current_scene"]);
    expect(older[1]?.payload).toEqual({ scene_id: first.id, state: { city: "Ghent" } });

    // Firmware that opens the pushed scene with them: the push alone.
    await db.update(frames).set({ frameosVersion: "2026.11.6" }).where(eq(frames.id, frame_id));
    const count = (await queued()).length;
    expect((await push({ scenes: both, scene_id: first.id, state: { city: "Ghent" } })).status).toBe(200);
    expect((await queued()).slice(count).map((command) => command.type)).toEqual(["set_scenes"]);
  });

  it("installs a store scene and shows it in the same push (Install & activate)", async () => {
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const kept = await createStoreScene(accountId, { name: "Kept" });
    const added = await createStoreScene(accountId, { name: "Added" });
    const add = (body: Record<string, unknown>) =>
      addFrameScene(postJson(`/api/frames/${frame_id}/scenes/add`, body, { origin: baseUrl }), routeParams(frame_id));
    const latest = async () =>
      (
        await db
          .select()
          .from(frameCommands)
          .where(eq(frameCommands.frameId, frame_id))
          .orderBy(desc(frameCommands.createdAt))
          .limit(1)
      )[0];

    expect((await add({ scene_id: kept.id })).status).toBe(200);
    expect((await add({ scene_id: added.id, activate: true })).status).toBe(200);
    const command = await latest();
    expect(command?.type).toBe("set_scenes");
    // The store scene's runtime scene, resolved from this very push (the
    // fixture's runtime id is the store id), and both scenes in it.
    expect(command?.payload).toMatchObject({ scene_id: added.id });
    const ids = ((command?.payload as { scenes: { id: string }[] }).scenes ?? []).map((scene) => scene.id);
    expect(ids).toEqual([kept.id, added.id]);
    expect((await add({ scene_id: added.id, activate: "yes" })).status).toBe(400);
  });

  it("re-keys the frame in place, keeping its id, name and scenes", async () => {
    const frame = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame.frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame.frame_id),
    );
    const scene = await createStoreScene(frame.accountId, { name: "Clock" });
    const assign = await assignFrameScenes(
      postJson(
        `/api/frames/${frame.frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id }] },
        { origin: baseUrl },
      ),
      routeParams(frame.frame_id),
    );
    expect(assign.status).toBe(200);

    const mint = await mintBoundToken(frame.frame_id);
    expect(mint.status).toBe(200);
    const minted = (await mint.json()) as {
      claim_token: string;
      expires_at: string;
      frame_id: string;
      max_uses: number;
    };
    // Echoed back so the flasher knows which row it is provisioning, and
    // single-use. The lifetime follows ttl_days like any other code (the
    // default here: a day, not the one hour that left SD images dead by the
    // time the card was in the Pi).
    expect(minted.frame_id).toBe(frame.frame_id);
    expect(minted.max_uses).toBe(1);
    const boundLifetimeMs = Date.parse(minted.expires_at) - Date.now();
    expect(boundLifetimeMs).toBeGreaterThan(60 * 60 * 1000);
    expect(boundLifetimeMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000);

    // The board comes back with a NEW keypair, as it would after a reset.
    const replacement = deviceKeypair();
    const response = await enroll(
      minted.claim_token,
      replacement.publicKeyBase64,
      { name: "frameos" },
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as Record<string, unknown>;
    expect(payload.frame_id).toBe(frame.frame_id);
    expect(payload.status).toBe("active");
    expect(typeof payload.access_token).toBe("string");
    expect(payload.access_token).not.toBe(frame.access_token);

    // Same row: id, name and scene assignments all survive; only the device
    // key changed.
    const [row] = await db
      .select()
      .from(frames)
      .where(eq(frames.accountId, frame.accountId));
    expect(row?.id).toBe(frame.frame_id);
    expect(row?.name).toBe("Kitchen frame");
    expect(row?.publicKey).toBe(replacement.publicKeyBase64);
    expect(
      await db
        .select()
        .from(frameSceneAssignments)
        .where(eq(frameSceneAssignments.frameId, frame.frame_id)),
    ).toHaveLength(1);
    // Exactly one frame for the account — the duplicate-row bug this exists
    // to prevent.
    expect(
      await db.select().from(frames).where(eq(frames.accountId, frame.accountId)),
    ).toHaveLength(1);
  });

  it("kills the old link token immediately and hands out a working new one", async () => {
    const frame = await enrolledFrame();
    const before = await db
      .select()
      .from(linkedClients)
      .where(eq(linkedClients.id, (await frameRow(frame.frame_id)).linkedClientId));

    const mint = await mintBoundToken(frame.frame_id);
    const { claim_token } = (await mint.json()) as { claim_token: string };
    const response = await enroll(
      claim_token,
      deviceKeypair().publicKeyBase64,
    );
    const { access_token } = (await response.json()) as { access_token: string };

    const [after] = await db
      .select()
      .from(linkedClients)
      .where(eq(linkedClients.id, before[0]!.id));
    expect(after?.tokenReference).not.toBe(before[0]!.tokenReference);
    // No grace window: a re-enrollment REPLACES the credential, so the old
    // one cannot be presented afterwards even for a few minutes.
    expect(after?.previousTokenReference).toBeNull();
    expect(after?.previousTokenExpiresAt).toBeNull();
    expect(typeof access_token).toBe("string");
    // Scopes are untouched — re-keying is not a fresh consent.
    expect(after?.providerClientMetadata).toEqual(
      before[0]!.providerClientMetadata,
    );
  });

  it("is single-use, and replayable only by the device that spent it", async () => {
    const frame = await enrolledFrame();
    const mint = await mintBoundToken(frame.frame_id);
    const { claim_token } = (await mint.json()) as { claim_token: string };
    const device = deviceKeypair();

    expect((await enroll(claim_token, device.publicKeyBase64)).status).toBe(200);

    // The same device retrying a lost response gets a fresh token back.
    const retry = await enroll(claim_token, device.publicKeyBase64);
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as { frame_id: string }).frame_id).toBe(
      frame.frame_id,
    );

    // Anyone else holding the same string gets nothing.
    const stranger = await enroll(claim_token, deviceKeypair().publicKeyBase64);
    expect(stranger.status).toBe(400);
    expect(((await stranger.json()) as { error: string }).error).toBe(
      "invalid_claim_token",
    );
  });

  it("refuses to bind to another account's frame, a revoked one, or multiple uses", async () => {
    const frame = await enrolledFrame();

    // Someone else's frame is invisible, not forbidden.
    await signIn();
    const foreign = await mintBoundToken(frame.frame_id);
    expect(foreign.status).toBe(404);

    const own = await enrolledFrame();
    const multi = await mintBoundToken(own.frame_id, { multi_use: true });
    expect(multi.status).toBe(400);
    expect(((await multi.json()) as { error: string }).error).toBe(
      "invalid_max_uses",
    );

    const revoke = await revokeFrameRoute(
      postJson(`/api/frames/${own.frame_id}/revoke`, {}, { origin: baseUrl }),
      routeParams(own.frame_id),
    );
    expect(revoke.status).toBe(200);
    const revoked = await mintBoundToken(own.frame_id);
    expect(revoked.status).toBe(409);
    expect(((await revoked.json()) as { error: string }).error).toBe(
      "frame_revoked",
    );
  });

  it("works when the account is already at its frame quota", async () => {
    const frame = await enrolledFrame();
    // Re-keying creates nothing, so the quota that stops "Add frame" must not
    // stop a rescue.
    await seedFrames(frame.accountId, maxFramesPerAccount - 1);

    const mint = await mintBoundToken(frame.frame_id);
    expect(mint.status).toBe(200);
    const { claim_token } = (await mint.json()) as { claim_token: string };
    const response = await enroll(claim_token, deviceKeypair().publicKeyBase64);
    expect(response.status).toBe(200);
    expect(
      await db.select().from(frames).where(eq(frames.accountId, frame.accountId)),
    ).toHaveLength(maxFramesPerAccount);
  });
});

describe("frame management API", () => {
  it("assigns scenes, enqueues set_scenes, and blocks shell-flagged scenes", async () => {
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const scene = await createStoreScene(accountId, { name: "Clock" });

    const assign = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(assign.status).toBe(200);
    const assignPayload = (await assign.json()) as Record<string, unknown>;
    expect(assignPayload.status).toBe("queued");
    expect(typeof assignPayload.assigned_checksum).toBe("string");

    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    expect(commands).toHaveLength(1);
    expect(commands[0]?.type).toBe("set_scenes");
    const commandPayload = commands[0]?.payload as {
      checksum: string;
      scenes: unknown[];
    };
    expect(commandPayload.checksum).toBe(assignPayload.assigned_checksum);
    expect(commandPayload.scenes).toHaveLength(1);

    // The per-scene ledger: one slice per assigned store scene, stamped with
    // the version that produced the bytes. deployed_scene_state stays empty
    // until the hub sees the device ack this checksum.
    const [frameRow] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame_id));
    const sceneStates = frameRow?.assignedSceneState as Record<
      string,
      { version: number; checksum: string }
    >;
    expect(Object.keys(sceneStates ?? {})).toEqual([scene.id]);
    expect(sceneStates[scene.id]?.version).toBe(1);
    expect(sceneStates[scene.id]?.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(frameRow?.deployedSceneState).toBeNull();

    const listed = await getFrameScenes(
      getRequest(`/api/frames/${frame_id}/scenes`),
      routeParams(frame_id),
    );
    expect(listed.status).toBe(200);
    const listedPayload = (await listed.json()) as { scenes: unknown[] };
    expect(listedPayload.scenes).toHaveLength(1);

    // Shell-flagged scenes are refused outright.
    const shellScene = await createStoreScene(accountId, {
      name: "Shell scene",
      riskFlags: ["shell"],
    });
    const refused = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: shellScene.id }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe(
      "scene_not_allowed",
    );

    // Someone else's private scene is invisible.
    const ownerCookie = cookieJar.get(sessionCookieName);
    const otherAccount = await signIn();
    const otherScene = await createStoreScene(otherAccount, {
      name: "Private scene",
    });
    cookieJar.set(sessionCookieName, ownerCookie!);
    const invisible = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: otherScene.id }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(invisible.status).toBe(400);
  });

  it("keeps an install's button map beside the scene: in the payload, across a save that omits it, gone on null", async () => {
    // docs/events.md "Event map": the owner's remap of a frame's keys onto
    // the scene's is the INSTALL's, not the scene's. It rides the assignment
    // row, is written onto the pushed scene as `eventMap`, and a replace of
    // the list that says nothing about it (a reorder, a grant, a scene
    // update) leaves it alone.
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const scene = await createStoreScene(accountId, { name: "Buttons" });
    const rule = {
      event: "button",
      match: { label: "REFRESH", action: "longPress" },
      as: { label: "B", role: "next", action: "press" },
    };
    const assign = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id, event_maps: { [scene.id]: [rule] } }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(assign.status).toBe(200);
    const pushedScenes = async () => {
      const [command] = await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.frameId, frame_id))
        .orderBy(desc(frameCommands.createdAt))
        .limit(1);
      return (command?.payload as { scenes: Record<string, unknown>[] }).scenes;
    };
    const listedMaps = async () => {
      const listed = await getFrameScenes(
        getRequest(`/api/frames/${frame_id}/scenes`),
        routeParams(frame_id),
      );
      const { scenes } = (await listed.json()) as { scenes: { event_maps?: unknown }[] };
      return scenes[0]?.event_maps;
    };
    // The runtime scene of this store scene is `scene.id` (sceneZip), so the
    // map lands on it by id; it is the scene's only non-content key.
    expect((await pushedScenes())[0]?.eventMap).toEqual([rule]);
    expect(await listedMaps()).toEqual({ [scene.id]: [rule] });

    // A save that omits event_maps keeps them — what a scene update and a
    // reorder do — and the next push carries them again.
    const kept = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id, settings_groups: [] }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(kept.status).toBe(200);
    expect((await pushedScenes())[0]?.eventMap).toEqual([rule]);
    expect(await listedMaps()).toEqual({ [scene.id]: [rule] });

    // Malformed maps are refused before anything is written.
    const refused = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id, event_maps: { [scene.id]: [{ event: "button" }] } }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(refused.status).toBe(400);

    // null clears them, and the pushed scene loses the key.
    const cleared = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id, event_maps: null }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(cleared.status).toBe(200);
    expect((await pushedScenes())[0]).not.toHaveProperty("eventMap");
    expect(await listedMaps()).toBeUndefined();
  });

  it("carries an install's layout like its button map (docs/scene-layouts.md)", async () => {
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const scene = await createStoreScene(accountId, { name: "Layouts" });
    const layout = { sceneId: "bar", state: { height: 40 } };
    const assign = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id, layouts: { [scene.id]: layout } }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(assign.status).toBe(200);
    const pushedScenes = async () => {
      const [command] = await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.frameId, frame_id))
        .orderBy(desc(frameCommands.createdAt))
        .limit(1);
      return (command?.payload as { scenes: Record<string, unknown>[] }).scenes;
    };
    const listedLayouts = async () => {
      const listed = await getFrameScenes(
        getRequest(`/api/frames/${frame_id}/scenes`),
        routeParams(frame_id),
      );
      const { scenes } = (await listed.json()) as { scenes: { layouts?: unknown }[] };
      return scenes[0]?.layouts;
    };
    expect((await pushedScenes())[0]?.layout).toEqual(layout);
    expect(await listedLayouts()).toEqual({ [scene.id]: layout });

    // Omitted keeps it, what a scene update and a reorder do.
    await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id, settings_groups: [] }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect((await pushedScenes())[0]?.layout).toEqual(layout);

    const refused = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id, layouts: { [scene.id]: { nope: true } } }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(refused.status).toBe(400);

    const cleared = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id, layouts: null }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(cleared.status).toBe(200);
    expect((await pushedScenes())[0]).not.toHaveProperty("layout");
    expect(await listedLayouts()).toBeUndefined();
  });

  it("gates on the PINNED version's risk flags, not the latest version's", async () => {
    // Publish shell-flagged v1, publish clean v2 (which overwrites
    // store_scenes.risk_flags), then pin v1: the old gate read the scene row
    // and happily pushed shell-flagged bytes.
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const scene = await createStoreScene(accountId, {
      name: "Two faced",
      riskFlags: ["shell"],
    });
    await publishSceneVersion(scene.id, 2, []);

    const [sceneRow] = await db
      .select()
      .from(storeScenes)
      .where(eq(storeScenes.id, scene.id));
    expect(sceneRow?.riskFlags).toEqual([]);

    const pinnedOld = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id, scene_version: 1 }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(pinnedOld.status).toBe(403);
    expect(((await pinnedOld.json()) as { error: string }).error).toBe(
      "scene_not_allowed",
    );
    expect(
      await db
        .select()
        .from(frameSceneAssignments)
        .where(eq(frameSceneAssignments.frameId, frame_id)),
    ).toHaveLength(0);

    // The clean version is still pushable, pinned or tracking latest.
    const pinnedNew = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id, scene_version: 2 }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(pinnedNew.status).toBe(200);

    const latest = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(latest.status).toBe(200);
  });

  it("rolls the assignment back when the pinned version does not exist", async () => {
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const good = await createStoreScene(accountId, { name: "Good" });
    const assigned = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: good.id }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(assigned.status).toBe(200);
    const { assigned_checksum: originalChecksum } = (await assigned.json()) as {
      assigned_checksum: string;
    };

    const missing = await createStoreScene(accountId, { name: "Missing" });
    const refused = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: missing.id, scene_version: 999 }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe(
      "scene_version_missing",
    );

    // The previous assignment survives untouched and still matches the
    // checksum the device was actually pushed.
    const listed = await getFrameScenes(
      getRequest(`/api/frames/${frame_id}/scenes`),
      routeParams(frame_id),
    );
    const listedPayload = (await listed.json()) as {
      assigned_checksum: string;
      scenes: { scene_id: string }[];
    };
    expect(listedPayload.scenes.map((row) => row.scene_id)).toEqual([good.id]);
    expect(listedPayload.assigned_checksum).toBe(originalChecksum);
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    expect(commands).toHaveLength(1);
  });

  it("sends an ESP32 250 scenes of 6 MB in their order, and older firmware the 32 it holds", async () => {
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const runs = (frameosVersion: string) =>
      db
        .update(frames)
        .set({ frameosVersion, hardware: { platform: "esp32-s3" } })
        .where(eq(frames.id, frame_id));
    const ids: string[] = [];
    for (let index = 0; index < 250; index += 1) {
      const scene = await createStoreScene(accountId, { name: `Scene ${index}` });
      ids.push(scene.id);
      const document = [
        { edges: [], id: scene.id, name: `Scene ${index}`, nodes: [{ data: { blob: "x".repeat(25_000) } }] },
      ];
      await db
        .update(storeSceneVersions)
        .set({
          content: Buffer.from(
            zipSync({ "scene/scenes.json": new TextEncoder().encode(JSON.stringify(document)) }),
          ),
        })
        .where(eq(storeSceneVersions.sceneId, scene.id));
    }
    const assign = () =>
      assignFrameScenes(
        postJson(
          `/api/frames/${frame_id}/scenes`,
          { scenes: ids.map((scene_id) => ({ scene_id })) },
          { origin: baseUrl },
        ),
        routeParams(frame_id),
      );

    await runs("2026.11.6");
    const old = await assign();
    expect(old.status).toBe(409);
    expect(await old.json()).toMatchObject({ error: "too_many_scenes", max: 32 });

    await runs("2026.12.7");
    expect((await assign()).status).toBe(200);
    const [push] = await db
      .select()
      .from(frameCommands)
      .where(and(eq(frameCommands.frameId, frame_id), eq(frameCommands.type, "set_scenes")));
    const { scenes } = push!.payload as { scenes: { id: string }[] };
    expect(scenes.map((scene) => scene.id)).toEqual(ids);
    expect(JSON.stringify(scenes).length).toBeGreaterThan(maxScenesPayloadBytes * 2);
  }, 60_000);

  it("refuses an assembled set_scenes payload larger than the device can take", async () => {
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const scene = await createStoreScene(accountId, { name: "Huge" });
    // Replace the version payload with one whose scenes.json alone blows the
    // cap: the hub pushes this in a single WebSocket frame to a Pi Zero.
    const huge = [
      {
        edges: [],
        id: scene.id,
        name: "Huge",
        nodes: [{ data: { blob: "x".repeat(maxScenesPayloadBytes + 1024) } }],
      },
    ];
    await db
      .update(storeSceneVersions)
      .set({
        content: Buffer.from(
          zipSync({
            "scene/scenes.json": new TextEncoder().encode(
              JSON.stringify(huge),
            ),
          }),
        ),
      })
      .where(eq(storeSceneVersions.sceneId, scene.id));

    const refused = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe(
      "scenes_payload_too_large",
    );
    // Rolled back: nothing assigned, nothing queued.
    expect(
      await db
        .select()
        .from(frameSceneAssignments)
        .where(eq(frameSceneAssignments.frameId, frame_id)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.frameId, frame_id)),
    ).toHaveLength(0);
  });

  it("refuses scene pushes while the frame is pending", async () => {
    const { accountId, frame_id } = await enrolledPendingFrame();
    const scene = await createStoreScene(accountId, { name: "Early" });
    const refused = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(refused.status).toBe(409);
  });

  it("takes no refresh interval for a cloud-rendered frame: an old app's is dropped", async () => {
    // Seeded straight into the table: enrollment refuses such a board on the
    // free plan, but a frame that exists (a paid plan that lapsed, an
    // operator override) still must not be pushed below the floor.
    const accountId = await signIn();
    const [client] = await db
      .insert(linkedClients)
      .values({
        accountId,
        clientKind: "frame",
        providerClientMetadata: { requestedScopes: ["frame:managed"] },
        publicDisplayName: "Thin client",
        tokenReference: hashSecret(`fc_link_thin_${accountId}`),
      })
      .returning();
    const [thin] = await db
      .insert(frames)
      .values({
        accountId,
        frameosVersion: "2026.9.9",
        hardware: { height: 480, platform: "esp32-c3", width: 800 },
        linkedClientId: client!.id,
        name: "Thin client",
        publicKey: deviceKeypair().publicKeyBase64,
        status: "active",
      })
      .returning();
    // A frame has no interval to hold to a floor any more (the render route
    // holds the scene's): one sent by an app from before changes nothing.
    const fromBefore = await pushFrameSettings(
      postJson(`/api/frames/${thin!.id}/settings`, { settings: { interval: 60 } }, { origin: baseUrl }),
      routeParams(thin!.id),
    );
    expect(fromBefore.status).toBe(200);
    expect(await fromBefore.json()).toMatchObject({ command_id: null, status: "applied" });
  });

  it("enforces the settings allowlist and command types", async () => {
    const { frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    const ok = await pushFrameSettings(
      postJson(
        `/api/frames/${frame_id}/settings`,
        { settings: { interval: 300, rotate: 90 } },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(ok.status).toBe(200);

    const badKey = await pushFrameSettings(
      postJson(
        `/api/frames/${frame_id}/settings`,
        { settings: { rotate: 90, ssh_user: "root" } },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(badKey.status).toBe(400);
    expect(((await badKey.json()) as { error: string }).error).toBe(
      "setting_not_allowed",
    );

    const render = await sendCommand(
      postJson(
        `/api/frames/${frame_id}/command`,
        { type: "render" },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(render.status).toBe(200);

    const shell = await sendCommand(
      postJson(
        `/api/frames/${frame_id}/command`,
        { cmd: "rm -rf /", type: "shell" },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(shell.status).toBe(400);
    expect(((await shell.json()) as { error: string }).error).toBe(
      "invalid_command",
    );
  });

  // A frame asleep for fifteen minutes cannot see a five-minute command: a
  // scene switch queued for a battery E1004 expired unseen on every wake
  // (2026-10-12). The lifetime counts from the announced wake, like the
  // self-hosted backend's command_ttl_for_frame.
  it("measures a queued command's lifetime from the frame's announced wake", async () => {
    const { frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const queue = (type: string) =>
      sendCommand(
        postJson(`/api/frames/${frame_id}/command`, { type }, { origin: baseUrl }),
        routeParams(frame_id),
      );
    const newestExpiry = async () => {
      const [row] = await db
        .select({ expiresAt: frameCommands.expiresAt })
        .from(frameCommands)
        .where(eq(frameCommands.frameId, frame_id))
        .orderBy(desc(frameCommands.createdAt))
        .limit(1);
      expect(row?.expiresAt).toBeInstanceOf(Date);
      return (row!.expiresAt as Date).getTime() - Date.now();
    };
    const fiveMinutes = 5 * 60 * 1000;

    // Awake, or no forecast: the base lifetime.
    expect((await queue("render")).status).toBe(200);
    const awake = await newestExpiry();
    expect(awake).toBeGreaterThan(fiveMinutes - 10_000);
    expect(awake).toBeLessThanOrEqual(fiveMinutes);

    // Asleep for an hour: the base lifetime past the wake.
    const wakeInMs = 60 * 60 * 1000;
    await db
      .update(frames)
      .set({ nextWakeAt: new Date(Date.now() + wakeInMs) })
      .where(eq(frames.id, frame_id));
    expect((await queue("render")).status).toBe(200);
    const asleep = await newestExpiry();
    expect(asleep).toBeGreaterThan(wakeInMs + fiveMinutes - 10_000);
    expect(asleep).toBeLessThanOrEqual(wakeInMs + fiveMinutes);

    // A forecast in the past is no forecast.
    await db
      .update(frames)
      .set({ nextWakeAt: new Date(Date.now() - 1000) })
      .where(eq(frames.id, frame_id));
    expect((await queue("render")).status).toBe(200);
    expect(await newestExpiry()).toBeLessThanOrEqual(fiveMinutes);
  });

  // The canonical verb routes the shared SPA calls with no cloud branch
  // (docs/api-triality.md): /restart and /reboot alias the queue verbs,
  // POST /api/frames/{id} renames.
  it("serves the canonical restart and reboot routes as queue verbs", async () => {
    const { frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    const restarted = await restartFrameRoute(
      postJson(`/api/frames/${frame_id}/restart`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    expect(restarted.status).toBe(200);
    expect(((await restarted.json()) as { status: string }).status).toBe(
      "queued",
    );

    const rebooted = await rebootFrameRoute(
      postJson(`/api/frames/${frame_id}/reboot`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    expect(rebooted.status).toBe(200);

    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    expect(commands.map((command) => command.type).sort()).toEqual([
      "reboot",
      "restart_runtime",
    ]);
    // "Now"-commands expire like the /command route's — a reboot queued on
    // Monday must not fire on Friday.
    for (const command of commands) {
      expect(command.expiresAt).not.toBeNull();
    }
    // The queue started the workspace's bar (docs/deploy-progress-contract.json):
    // the later verb replaced the earlier one's record, keyed by its command id.
    const reboot = commands.find((command) => command.type === "reboot");
    expect((await frameRow(frame_id)).deployProgress).toMatchObject({
      id: reboot?.id,
      kind: "reboot",
      stage: "queued",
      status: "running",
    });
    const detail = await getFrameDetail(
      getRequest(`/api/frames/${frame_id}`),
      routeParams(frame_id),
    );
    expect(
      ((await detail.json()) as { frame: { deploy_progress?: { kind?: string } } }).frame
        .deploy_progress?.kind,
    ).toBe("reboot");

    // Another account's frame is invisible, not forbidden.
    await enrolledFrame();
    const refused = await restartFrameRoute(
      postJson(`/api/frames/${frame_id}/restart`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    expect(refused.status).toBe(404);
  });

  it("renames a frame through the canonical POST /api/frames/{id}", async () => {
    const { frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    const renamed = await renameFrameRoute(
      postJson(`/api/frames/${frame_id}`, { name: "Hallway" }, { origin: baseUrl }),
      routeParams(frame_id),
    );
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as { status: string }).status).toBe(
      "queued",
    );
    expect((await frameRow(frame_id)).name).toBe("Hallway");

    // Pi frames get the set_settings push so local config stays in sync.
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    expect(commands).toHaveLength(1);
    expect(commands[0]?.type).toBe("set_settings");
    expect(commands[0]?.payload).toEqual({ settings: { name: "Hallway" } });

    // Saving the same name again is a no-op, not another push.
    const unchanged = await renameFrameRoute(
      postJson(`/api/frames/${frame_id}`, { name: "Hallway" }, { origin: baseUrl }),
      routeParams(frame_id),
    );
    expect(unchanged.status).toBe(200);
    expect(((await unchanged.json()) as { status: string }).status).toBe(
      "applied",
    );

    // Only `name` is accepted: a caller sending other backend fields here
    // must hear "no" rather than have them silently dropped.
    const extraKey = await renameFrameRoute(
      postJson(
        `/api/frames/${frame_id}`,
        { interval: 300, name: "Kitchen" },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(extraKey.status).toBe(400);
    expect(((await extraKey.json()) as { error: string }).error).toBe(
      "unsupported_field",
    );

    const emptyName = await renameFrameRoute(
      postJson(`/api/frames/${frame_id}`, { name: "" }, { origin: baseUrl }),
      routeParams(frame_id),
    );
    expect(emptyName.status).toBe(400);
    expect(((await emptyName.json()) as { error: string }).error).toBe(
      "invalid_name",
    );
  });

  it("skips the device push when renaming an esp32 frame", async () => {
    await signIn();
    const keys = deviceKeypair();
    const claimToken = await mintToken("Desk board");
    const enrolled = await enroll(claimToken, keys.publicKeyBase64, {
      hardware: { height: 480, platform: "esp32", width: 800 },
    });
    expect(enrolled.status).toBe(200);
    const { frame_id } = (await enrolled.json()) as { frame_id: string };
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    const renamed = await renameFrameRoute(
      postJson(`/api/frames/${frame_id}`, { name: "Desk" }, { origin: baseUrl }),
      routeParams(frame_id),
    );
    expect(renamed.status).toBe(200);
    const payload = (await renamed.json()) as {
      command_id: string | null;
      status: string;
    };
    // The display name is provider data; older esp32 firmware without
    // set_settings would refuse a name-only push for nothing.
    expect(payload.status).toBe("applied");
    expect(payload.command_id).toBeNull();
    expect((await frameRow(frame_id)).name).toBe("Desk");
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    expect(commands).toHaveLength(0);
  });

  it("refuses power commands and renames for a pending frame", async () => {
    const { frame_id } = await enrolledPendingFrame();
    const restarted = await restartFrameRoute(
      postJson(`/api/frames/${frame_id}/restart`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    expect(restarted.status).toBe(409);
    const renamed = await renameFrameRoute(
      postJson(`/api/frames/${frame_id}`, { name: "Nope" }, { origin: baseUrl }),
      routeParams(frame_id),
    );
    expect(renamed.status).toBe(409);
  });

  it("copies the chosen frame's scenes onto a new frame when the owner confirms it", async () => {
    // "Start it with the scenes from …" in the add-frame panel: the choice
    // rides the claim code (the browser that built the SD image is long gone
    // by the time the card is flashed) and is applied at confirmation.
    const source = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${source.frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(source.frame_id),
    );
    const scene = await createStoreScene(source.accountId, { name: "Kitchen clock" });
    const assigned = await assignFrameScenes(
      postJson(
        `/api/frames/${source.frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id }] },
        { origin: baseUrl },
      ),
      routeParams(source.frame_id),
    );
    expect(assigned.status).toBe(200);

    const minted = await mintClaimToken(
      postJson(
        "/api/frames/claim-tokens",
        { multi_use: true, scene_source_frame_id: source.frame_id },
        { origin: baseUrl },
      ),
    );
    expect(minted.status).toBe(200);
    const { claim_token: claimToken } = (await minted.json()) as {
      claim_token: string;
    };

    const enrolled = await enroll(claimToken, deviceKeypair().publicKeyBase64);
    expect(enrolled.status).toBe(200);
    const { frame_id: newFrameId, status: newStatus } =
      (await enrolled.json()) as { frame_id: string; status: string };

    // Every card off a multi-use image is pending — the first one included —
    // and a board nobody confirmed has been sent nothing: the intent waits
    // on the frame row until the owner's click.
    expect(newStatus).toBe("pending");
    expect(
      await db
        .select()
        .from(frameSceneAssignments)
        .where(eq(frameSceneAssignments.frameId, newFrameId)),
    ).toHaveLength(0);
    expect((await frameRow(newFrameId)).sceneSourceFrameId).toBe(source.frame_id);

    await confirmFrame(
      postJson(`/api/frames/${newFrameId}/confirm`, {}, { origin: baseUrl }),
      routeParams(newFrameId),
    );

    const copied = await db
      .select()
      .from(frameSceneAssignments)
      .where(eq(frameSceneAssignments.frameId, newFrameId));
    expect(copied.map((row) => row.sceneId)).toEqual([scene.id]);
    // And the push is queued, so it lands the moment the board connects.
    const queued = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, newFrameId));
    expect(queued.map((row) => row.type)).toContain("set_scenes");
    // Consumed exactly once — a re-confirm must not fight the owner's own
    // later edits.
    expect((await frameRow(newFrameId)).sceneSourceFrameId).toBeNull();
  });

  it("copies the chosen scenes at enrollment for a single-use token (no confirm)", async () => {
    const source = await enrolledFrame();
    const scene = await createStoreScene(source.accountId, { name: "Hall clock" });
    const assigned = await assignFrameScenes(
      postJson(
        `/api/frames/${source.frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id }] },
        { origin: baseUrl },
      ),
      routeParams(source.frame_id),
    );
    expect(assigned.status).toBe(200);

    const minted = await mintClaimToken(
      postJson(
        "/api/frames/claim-tokens",
        { scene_source_frame_id: source.frame_id },
        { origin: baseUrl },
      ),
    );
    expect(minted.status).toBe(200);
    const { claim_token: claimToken } = (await minted.json()) as {
      claim_token: string;
    };

    const enrolled = await enroll(claimToken, deviceKeypair().publicKeyBase64);
    expect(enrolled.status).toBe(200);
    const { frame_id: newFrameId, status } = (await enrolled.json()) as {
      frame_id: string;
      status: string;
    };
    // Born active, scenes copied right away — no Confirm click in between.
    expect(status).toBe("active");
    const copied = await db
      .select()
      .from(frameSceneAssignments)
      .where(eq(frameSceneAssignments.frameId, newFrameId));
    expect(copied.map((row) => row.sceneId)).toEqual([scene.id]);
    // Consumed exactly once.
    expect((await frameRow(newFrameId)).sceneSourceFrameId).toBeNull();
  });

  it("starts a new frame with the scenes picked in the flasher, in their order, without what cannot be installed", async () => {
    const accountId = await signIn();
    const clock = await createStoreScene(accountId, { name: "Clock", visibility: "public" });
    const weather = await createStoreScene(accountId, { name: "Weather" });
    const pulled = await createStoreScene(accountId, { name: "Pulled", visibility: "public" });
    const mint = (body: Record<string, unknown>) =>
      mintClaimToken(postJson("/api/frames/claim-tokens", body, { origin: baseUrl }));
    const minted = await mint({ scene_ids: [weather.id, pulled.id, clock.id] });
    expect(minted.status).toBe(200);
    const { claim_token: claimToken } = (await minted.json()) as { claim_token: string };
    // Pulled between the pick and the board's first connection.
    await db.update(storeScenes).set({ status: "pulled" }).where(eq(storeScenes.id, pulled.id));

    const enrolled = await enroll(claimToken, deviceKeypair().publicKeyBase64);
    expect(enrolled.status).toBe(200);
    const { frame_id: frameId } = (await enrolled.json()) as { frame_id: string };
    const assigned = await db
      .select()
      .from(frameSceneAssignments)
      .where(eq(frameSceneAssignments.frameId, frameId))
      .orderBy(frameSceneAssignments.position);
    expect(assigned.map((row) => row.sceneId)).toEqual([weather.id, clock.id]);
    const queued = await db.select().from(frameCommands).where(eq(frameCommands.frameId, frameId));
    expect(queued.map((row) => row.type)).toContain("set_scenes");
    // Consumed exactly once.
    expect((await frameRow(frameId)).starterSceneIds).toBeNull();
  });

  it("leaves a board that holds scenes of its own as it is, and calls that no error", async () => {
    const accountId = await signIn();
    const clock = await createStoreScene(accountId, { name: "Clock", visibility: "public" });
    const minted = await mintClaimToken(
      postJson("/api/frames/claim-tokens", { scene_ids: [clock.id] }, { origin: baseUrl }),
    );
    const { claim_token: claimToken } = (await minted.json()) as { claim_token: string };
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failed = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const enrolled = await enroll(claimToken, deviceKeypair().publicKeyBase64, {
        frameos_version: "2026.12.9",
        hardware: {
          height: 480,
          platform: "esp32-s3",
          storage: { sceneBytes: { mine: 512, other: 512 }, sceneCount: 2 },
          width: 800,
        },
      });
      expect(enrolled.status).toBe(200);
      const { frame_id: frameId } = (await enrolled.json()) as { frame_id: string };
      const queued = await db.select().from(frameCommands).where(eq(frameCommands.frameId, frameId));
      expect(queued.map((row) => row.type)).not.toContain("set_scenes");
      const lines = warned.mock.calls.map(([line]) => String(line));
      expect(lines.find((line) => line.includes("frames.provisioning_scenes_left_out"))).toContain('"ownScenes":2');
      expect(failed.mock.calls.flat().join("\n")).not.toContain("provisioning");
    } finally {
      warned.mockRestore();
      failed.mockRestore();
    }
  });

  it("refuses scenes the account could not install, at mint time", async () => {
    const stranger = await signIn();
    const theirs = await createStoreScene(stranger, { name: "Their private scene" });
    const accountId = await signIn();
    const mine = await createStoreScene(accountId, { name: "Mine" });
    for (const scene_ids of [
      [theirs.id],
      [mine.id, theirs.id],
      [mine.id, mine.id],
      ["not-a-uuid"],
      "Clock",
      Array.from({ length: 251 }, () => crypto.randomUUID()),
    ]) {
      const refused = await mintClaimToken(
        postJson("/api/frames/claim-tokens", { scene_ids }, { origin: baseUrl }),
      );
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toBe("invalid_scenes");
    }
    // None is no list.
    const none = await mintClaimToken(postJson("/api/frames/claim-tokens", { scene_ids: [] }, { origin: baseUrl }));
    expect(none.status).toBe(200);
  });

  it("refuses a scene source that is not the caller's frame", async () => {
    await signIn();
    const stranger = await enrolledFrame();
    // A fresh session: `stranger` belongs to the account signed in above it.
    await signIn();
    const refused = await mintClaimToken(
      postJson(
        "/api/frames/claim-tokens",
        { scene_source_frame_id: stranger.frame_id },
        { origin: baseUrl },
      ),
    );
    // Invisible, not forbidden — the same shape frameForAccount gives every
    // other cross-account frame reference.
    expect(refused.status).toBe(404);
    expect(((await refused.json()) as { error: string }).error).toBe(
      "invalid_scene_source_frame",
    );
  });

  it("lists what is still waiting for the frame, and cancels one before it lands", async () => {
    const { frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    const queued = await sendCommand(
      postJson(
        `/api/frames/${frame_id}/command`,
        { type: "reboot" },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(queued.status).toBe(200);
    const { command_id: commandId } = (await queued.json()) as {
      command_id: string;
    };

    const listed = await listPendingCommands(
      getRequest(`/api/frames/${frame_id}/commands`),
      routeParams(frame_id),
    );
    expect(listed.status).toBe(200);
    const { commands } = (await listed.json()) as {
      commands: { expires_at: string | null; id: string; type: string }[];
    };
    expect(commands.map((command) => command.type)).toEqual(["reboot"]);
    // The TTL is the load-bearing part of the view: a battery frame that
    // sleeps longer than it will never see this command, and the panel says
    // so only if the deadline travels.
    expect(commands[0]?.expires_at).toBeTruthy();

    const cancelled = await cancelPendingCommand(
      deleteRequest(`/api/frames/${frame_id}/commands/${commandId}`, {
        origin: baseUrl,
      }),
      commandRouteParams(frame_id, commandId),
    );
    expect(cancelled.status).toBe(200);

    const after = await listPendingCommands(
      getRequest(`/api/frames/${frame_id}/commands`),
      routeParams(frame_id),
    );
    expect(((await after.json()) as { commands: unknown[] }).commands).toEqual(
      [],
    );
    // Terminal state the hub's drain already ignores — the row stays as the
    // record of what was asked for, it is not deleted.
    const [row] = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.id, commandId));
    expect(row?.status).toBe("expired");
    expect(row?.error).toBe("cancelled");

    // Nothing left to cancel is a 404, never a pretend success — the panel
    // must not claim it stopped something the device already ran.
    const again = await cancelPendingCommand(
      deleteRequest(`/api/frames/${frame_id}/commands/${commandId}`, {
        origin: baseUrl,
      }),
      commandRouteParams(frame_id, commandId),
    );
    expect(again.status).toBe(404);

    // A malformed id is a 404 too, not a Postgres uuid cast blowing up as a
    // 500.
    const malformed = await cancelPendingCommand(
      deleteRequest(`/api/frames/${frame_id}/commands/not-a-uuid`, {
        origin: baseUrl,
      }),
      commandRouteParams(frame_id, "not-a-uuid"),
    );
    expect(malformed.status).toBe(404);
  });

  it("keeps a cancelled asset write's record, not its body", async () => {
    const { frame_id } = await enrolledFrame();
    const command = await enqueueFrameCommand(db, {
      frameId: frame_id,
      payload: { data: Buffer.from("bytes").toString("base64"), path: "photo.jpg" },
      ttlMs: 60_000,
      type: "asset_put",
    });
    const cancelled = await cancelPendingCommand(
      deleteRequest(`/api/frames/${frame_id}/commands/${command!.id}`, {
        origin: baseUrl,
      }),
      commandRouteParams(frame_id, command!.id),
    );
    expect(cancelled.status).toBe(200);
    const [row] = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.id, command!.id));
    expect(row?.error).toBe("cancelled");
    expect(row?.payload).toEqual({ path: "photo.jpg" });
  });

  it("accepts exactly the device's settings allowlist, in the device's spelling", async () => {
    // Authoritative lists: CLOUD_SETTINGS_ALLOWLIST in
    // frameos/src/frameos/cloud/hub_client.nim (the base five plus the
    // 2026.8.30 Pi/Linux batch) plus the power keys only
    // ws_handle_set_settings in embedded/esp32/main/fos_cloud.c applies,
    // mirrored in docs/cloud-frames.md. The hub forwards keys verbatim and
    // each device refuses the whole verb on one unknown key, so this must
    // match exactly (the SPA only sends power keys to esp32, and the
    // extended batch only to Pi frames whose firmware reports ≥ 2026.8.30).
    expect([...allowedFrameSettings.keys()].sort()).toEqual(
      [
        "debug",
        "name",
        "rotate",
        "scaling_mode",
        "timezone",
        "flip",
        "error_behavior",
        "control_code",
        "metrics_interval",
        "max_http_response_bytes",
        "save_assets",
        "timezone_updater",
        "palette",
        "device_config",
        "gpio_buttons",
        "event_map",
        "device",
        "input_settings",
        "colors",
        "render_scale",
        "frame_settings_on_screen",
        "deep_sleep",
        "deep_sleep_on_battery",
        "wake_check_seconds",
        "awake_after_input_seconds",
        "sleep_mark",
        "battery_pin",
        "battery_divider",
        "battery_enable_pin",
        "buzzer_pin",
        "buzzer_tone_hz",
        "touch_beep",
        "click_sounds",
        "auto_rotate",
        "usb_folder",
        "usb_file",
        "usb_replug_ms",
        "usb_inks",
        "usb_width",
        "usb_height",
        "picture_via",
        "emdx_host",
        "emdx_pin",
        "emdx_standby",
        "brightness",
        "dim_after_seconds",
        "dim_brightness",
        "dim_render_seconds",
        "partial_refresh",
        "cpu_mode",
        "epaper_waveform",
        "epaper_waveform_options",
        "render_mode",
        "voice_chat",
        "mic_clk_pin",
        "mic_data_pin",
        "mic_pwr_pin",
        "led_pin",
        "led_type",
        // The sound (2026.12.7, docs/audio.md): both profiles but
        // sound_route, a Pi's.
        "volume",
        "muted",
        "sound_route",
        "microphone_off",
        "input_gain",
      ].sort(),
    );
    // The ESP32 profile: exactly what ws_handle_set_settings applies.
    expect([...esp32SettableKeys].sort()).toEqual(
      [
        "name",
        "rotate",
        "scaling_mode",
        "deep_sleep",
        "deep_sleep_on_battery",
        "wake_check_seconds",
        "awake_after_input_seconds",
        "sleep_mark",
        "battery_pin",
        "battery_divider",
        "battery_enable_pin",
        "buzzer_pin",
        "buzzer_tone_hz",
        "touch_beep",
        "click_sounds",
        "auto_rotate",
        "usb_folder",
        "usb_file",
        "usb_replug_ms",
        "usb_inks",
        "usb_width",
        "usb_height",
        "picture_via",
        "emdx_host",
        "emdx_pin",
        "emdx_standby",
        "brightness",
        "dim_after_seconds",
        "dim_brightness",
        "dim_render_seconds",
        "partial_refresh",
        "cpu_mode",
        "epaper_waveform",
        "epaper_waveform_options",
        "render_mode",
        "debug",
        "max_http_response_bytes",
        "gpio_buttons",
        "event_map",
        "timezone",
        "colors",
        "render_scale",
        "frame_settings_on_screen",
        "palette",
        "voice_chat",
        "mic_clk_pin",
        "mic_data_pin",
        "mic_pwr_pin",
        "led_pin",
        "led_type",
        "volume",
        "muted",
        "microphone_off",
        "input_gain",
      ].sort(),
    );
    for (const key of esp32SettableKeys) {
      expect(allowedFrameSettings.has(key)).toBe(true);
    }

    const { frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    const push = (settings: Record<string, unknown>) =>
      pushFrameSettings(
        postJson(
          `/api/frames/${frame_id}/settings`,
          { settings },
          { origin: baseUrl },
        ),
        routeParams(frame_id),
      );

    const snake = await push({ scaling_mode: "cover" });
    expect(snake.status).toBe(200);

    // The camelCase spelling the device has never heard of is refused here
    // rather than silently voiding the whole push on the device.
    const camel = await push({ scalingMode: "cover" });
    expect(camel.status).toBe(400);
    expect(((await camel.json()) as { error: string }).error).toBe(
      "setting_not_allowed",
    );

    // brightness is an ESP32 key from 2026.11.16: refused for a frame that
    // never reported its firmware.
    const brightness = await push({ brightness: 50 });
    expect(brightness.status).toBe(400);

    // The extended batch is gated on the frame's reported firmware: this
    // frame has never connected, so nothing is known about it and a push
    // that older firmware would refuse whole is refused here first, with a
    // code the SPA can turn into "update the frame".
    const extendedTooEarly = await push({ interval: 300, flip: "horizontal" });
    expect(extendedTooEarly.status).toBe(400);
    expect(((await extendedTooEarly.json()) as { error: string }).error).toBe(
      "settings_need_newer_firmware",
    );
    await db
      .update(frames)
      .set({ frameosVersion: "2026.8.29" })
      .where(eq(frames.id, frame_id));
    const stillTooOld = await push({ flip: "horizontal" });
    expect(stillTooOld.status).toBe(400);
    await db
      .update(frames)
      .set({ frameosVersion: "2026.8.30" })
      .where(eq(frames.id, frame_id));
    const extended = await push({
      flip: "horizontal",
      error_behavior: { mode: "silent_retry", silent_retry_forever: true },
      control_code: { enabled: true, position: "top-left", qrCodeColor: "#000000" },
      metrics_interval: 0,
      max_http_response_bytes: 4 * 1024 * 1024,
      save_assets: { unsplash: true },
      timezone_updater: { enabled: false, hour: 4 },
    });
    expect(extended.status).toBe(200);
    // Values are shape-checked, not just keyed: the URL is never a
    // provider's to set, and one bad sub-key refuses the whole push.
    const smuggledUrl = await push({
      timezone_updater: { enabled: true, url: "https://evil.example/tz.json.gz" },
    });
    expect(smuggledUrl.status).toBe(400);
    const badControlCode = await push({ control_code: { enabled: "true" } });
    expect(badControlCode.status).toBe(400);
    // The hardware batch has its own floor, one release later.
    const hardwareTooEarly = await push({ palette: { colors: ["#000000"] } });
    expect(hardwareTooEarly.status).toBe(400);
    expect((await hardwareTooEarly.json()) as { error: string; min_frameos_version?: string }).toMatchObject({
      error: "settings_need_newer_firmware",
      min_frameos_version: "2026.8.31",
    });
    await db
      .update(frames)
      .set({ frameosVersion: "2026.8.31" })
      .where(eq(frames.id, frame_id));
    const hardware = await push({
      palette: { name: "Desaturated", colors: ["#000000", "#ffffff"], colorNames: ["Black", "White"] },
      device_config: { partial: true, partialMaxAreaPercent: 15, partialMaxRefreshesBeforeFull: 30 },
      gpio_buttons: [{ pin: 5, label: "A" }],
    });
    expect(hardware.status).toBe(200);
    // Only the partial-refresh subset of device_config: wiring never rides a push.
    const wiring = await push({ device_config: { partial: true, pins: { rst: 17 } } });
    expect(wiring.status).toBe(400);
    const vcom = await push({ device_config: { vcom: -1.5 } });
    expect(vcom.status).toBe(400);
    const badPalette = await push({ palette: { colors: ["red"] } });
    expect(badPalette.status).toBe(400);
    const duplicatePin = await push({ gpio_buttons: [{ pin: 5, label: "A" }, { pin: 5, label: "B" }] });
    expect(duplicatePin.status).toBe(400);
    // The display driver has its own floor again: the frame persists the key
    // and runs driver setup, which firmware before 2026.9.22 cannot do.
    const driverTooEarly = await push({ device: "pimoroni.hyperpixel4sq_touch" });
    expect(driverTooEarly.status).toBe(400);
    expect((await driverTooEarly.json()) as { error: string; min_frameos_version?: string }).toMatchObject({
      error: "settings_need_newer_firmware",
      min_frameos_version: "2026.9.22",
    });
    await db
      .update(frames)
      .set({ frameosVersion: "2026.9.22" })
      .where(eq(frames.id, frame_id));
    const driver = await push({ device: "pimoroni.hyperpixel4sq_touch" });
    expect(driver.status).toBe(200);
    // A driver key is a name, never something a shell or a path could read.
    const shellDriver = await push({ device: "framebuffer; reboot" });
    expect(shellDriver.status).toBe(400);
    // The input batch (2026.9.23) has its own floor, and so does a button
    // `role` — a sub-key of the older gpio_buttons that firmware in between
    // refuses the whole push on.
    const inputTooEarly = await push({ input_settings: { keyboardLayout: "de", grabKeyboard: true } });
    expect(inputTooEarly.status).toBe(400);
    expect((await inputTooEarly.json()) as { error: string; min_frameos_version?: string }).toMatchObject({
      error: "settings_need_newer_firmware",
      min_frameos_version: "2026.9.23",
    });
    const roleTooEarly = await push({ gpio_buttons: [{ pin: 5, label: "A", role: "next" }] });
    expect(roleTooEarly.status).toBe(400);
    expect((await roleTooEarly.json()) as { error: string; min_frameos_version?: string }).toMatchObject({
      error: "settings_need_newer_firmware",
      min_frameos_version: "2026.9.23",
    });
    await db
      .update(frames)
      .set({ frameosVersion: "2026.9.23" })
      .where(eq(frames.id, frame_id));
    const input = await push({
      input_settings: { keyboardLayout: "de", grabKeyboard: true },
      gpio_buttons: [{ pin: 5, label: "A", role: "next" }],
    });
    expect(input.status).toBe(200);
    const badLayout = await push({ input_settings: { keyboardLayout: "qwertz" } });
    expect(badLayout.status).toBe(400);
    const badRole = await push({ gpio_buttons: [{ pin: 5, label: "A", role: "jump" }] });
    expect(badRole.status).toBe(400);
    // …and round-trip through the frame summary in the device's spelling.
    const [pushed] = await db.select().from(frames).where(eq(frames.id, frame_id));
    expect(pushed?.settings).toMatchObject({
      flip: "horizontal",
      metrics_interval: 0,
      timezone_updater: { enabled: false, hour: 4 },
      device: "pimoroni.hyperpixel4sq_touch",
      input_settings: { keyboardLayout: "de", grabKeyboard: true },
      gpio_buttons: [{ pin: 5, label: "A", role: "next" }],
    });
  });

  // The frame's name is provider-side data (frames.name, what frameSummary
  // returns) — the device never has to accept it, and older firmware without
  // the set_settings verb would refuse the push for nothing. So the route
  // applies a name-only payload directly to the row and skips the enqueue
  // for esp32 platforms; anything outside the device's subset is refused up
  // front so nothing is half-applied.
  it("renames an esp32 frame in the DB without enqueueing set_settings", async () => {
    const accountId = await signIn();
    const keys = deviceKeypair();
    const claimToken = await mintToken("Desk esp32");
    const enrolled = await enroll(claimToken, keys.publicKeyBase64, {
      hardware: { height: 480, platform: "esp32", width: 800 },
    });
    expect(enrolled.status).toBe(200);
    const { frame_id } = (await enrolled.json()) as { frame_id: string };
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    const renamed = await pushFrameSettings(
      postJson(
        `/api/frames/${frame_id}/settings`,
        { settings: { name: "Hallway epaper" } },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as { status: string }).status).toBe(
      "applied",
    );

    const [frame] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame_id));
    expect(frame?.accountId).toBe(accountId);
    expect(frame?.name).toBe("Hallway epaper");

    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    expect(commands.filter((c) => c.type === "set_settings")).toHaveLength(0);
  });

  it("queues set_settings toward an esp32 for its settable subset", async () => {
    // The firmware's set_settings applies name (hostname), rotate (renderer canvas, deferred reboot) and scaling_mode
    // (per-decode fallback fit, applied live); the provider enqueues those
    // and refuses the rest.
    const keys = deviceKeypair();
    await signIn();
    const claimToken = await mintToken("Desk esp32");
    const enrolled = await enroll(claimToken, keys.publicKeyBase64, {
      hardware: { height: 480, platform: "ESP32-S3", width: 800 },
    });
    const { frame_id } = (await enrolled.json()) as { frame_id: string };
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    const response = await pushFrameSettings(
      postJson(
        `/api/frames/${frame_id}/settings`,
        // `interval` from an app from before frames lost theirs: dropped.
        { settings: { interval: 600, name: "Desk, renamed", rotate: 90, scaling_mode: "contain" } },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      command_id: string | null;
      status: string;
    };
    expect(payload.status).toBe("queued");
    expect(payload.command_id).toBeTruthy();

    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    const settingsCommands = commands.filter((c) => c.type === "set_settings");
    expect(settingsCommands).toHaveLength(1);
    expect(settingsCommands[0]?.payload).toEqual({
      settings: { name: "Desk, renamed", rotate: 90, scaling_mode: "contain" },
    });
    // The rename also applied provider-side, and the device-side keys are
    // mirrored into frames.settings (never the name — frames.name owns it).
    const [frame] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame_id));
    expect(frame?.name).toBe("Desk, renamed");
    expect(frame?.settings).toEqual({ rotate: 90, scaling_mode: "contain" });

    // …and GET /api/frames/{id} hands them back as top-level fields, which
    // is what the Settings panel hydrates from. Without this the Rotation
    // control rendered blank after every reload.
    const detail = await getFrameDetail(
      new NextRequest(`${baseUrl}/api/frames/${frame_id}`),
      routeParams(frame_id),
    );
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as {
      frame: { interval?: number; name?: string; rotate?: number };
    };
    expect(detailBody.frame.interval).toBeUndefined();
    expect(detailBody.frame.rotate).toBe(90);
    expect(detailBody.frame.name).toBe("Desk, renamed");

    // A later one-key push merges rather than blanking the rest.
    const again = await pushFrameSettings(
      postJson(
        `/api/frames/${frame_id}/settings`,
        { settings: { rotate: 270 } },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(again.status).toBe(200);
    const [merged] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame_id));
    expect(merged?.settings).toEqual({ rotate: 270, scaling_mode: "contain" });
  });

  it("never hands back a display's PIN, and takes its mask for no change", async () => {
    const { accountId, frame_id } = await enrolledFrame();
    await db
      .update(frames)
      .set({ frameosVersion: "2026.12.10", hardware: { height: 480, platform: "esp32-s3", width: 800 } })
      .where(eq(frames.id, frame_id));
    const push = async (settings: Record<string, unknown>) => {
      const response = await pushFrameSettings(
        postJson(`/api/frames/${frame_id}/settings`, { settings }, { origin: baseUrl }),
        routeParams(frame_id),
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { command_id: string | null }).command_id;
    };
    const first = await push({ emdx_host: "192.168.1.50", emdx_pin: "654321" });
    // The device's own copy goes out whole.
    const command = async (id: string | null) =>
      (await db.select().from(frameCommands).where(eq(frameCommands.id, id!)))[0];
    expect((await command(first))?.payload).toMatchObject({ settings: { emdx_pin: "654321" } });

    const detail = await (
      await getFrameDetail(new NextRequest(`${baseUrl}/api/frames/${frame_id}`), routeParams(frame_id))
    ).text();
    const list = await (await listFrames(getRequest("/api/frames"))).text();
    const exported = JSON.stringify(await buildAccountExport(db, accountId));
    for (const said of [detail, list, exported]) {
      expect(said).toContain("192.168.1.50");
      expect(said).not.toContain("654321");
    }
    const mask = (JSON.parse(detail) as { frame: { emdx_pin: string } }).frame.emdx_pin;

    // A form that sends back what it was given changes the rest alone.
    const second = await push({ emdx_pin: mask, emdx_host: "192.168.1.51" });
    expect((await command(second))?.payload).toEqual({ settings: { emdx_host: "192.168.1.51" } });
    expect(await push({ emdx_pin: mask })).toBeNull();
    const [frame] = await db.select().from(frames).where(eq(frames.id, frame_id));
    expect(frame?.settings).toMatchObject({ emdx_host: "192.168.1.51", emdx_pin: "654321" });
    // The first push is superseded: its row keeps no PIN.
    expect((await command(first))?.payload).toEqual({ settings: { emdx_host: "192.168.1.50" } });
  });

  it("refuses the settings an esp32 has no consumer for", async () => {
    // Partial refresh and flip have no firmware consumer at all. The
    // firmware refuses the whole verb on any of them; the route says so
    // first, so nothing is half-applied. (scaling_mode joined the settable
    // set when the firmware grew a consumer for it, debug in 2026.8.31,
    // timezone in 2026.8.34, palette in 2026.10.4 — gated on the reported
    // version below.)
    const keys = deviceKeypair();
    await signIn();
    const claimToken = await mintToken("Desk esp32");
    const enrolled = await enroll(claimToken, keys.publicKeyBase64, {
      hardware: { height: 480, platform: "ESP32-S3", width: 800 },
    });
    const { frame_id } = (await enrolled.json()) as { frame_id: string };
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    for (const settings of [{ device_config: { partial: true } }, { flip: "horizontal" }]) {
      const refused = await pushFrameSettings(
        postJson(
          `/api/frames/${frame_id}/settings`,
          { settings },
          { origin: baseUrl },
        ),
        routeParams(frame_id),
      );
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toBe(
        "settings_not_supported_by_device",
      );
    }

    const [frame] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame_id));
    expect(frame?.settings).toBeNull();
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    expect(commands).toHaveLength(0);

    // timezone: a real key since 2026.8.34, refused with the floor on a
    // frame that has not reported a version that supports it.
    const tooEarly = await pushFrameSettings(
      postJson(
        `/api/frames/${frame_id}/settings`,
        { settings: { timezone: "Europe/Tallinn" } },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(tooEarly.status).toBe(400);
    expect((await tooEarly.json()) as { error: string; min_frameos_version?: string }).toMatchObject({
      error: "settings_need_newer_firmware",
      min_frameos_version: "2026.8.34",
    });
    // Past the floor, the value still has to be an IANA name: the length
    // cap alone used to let anything through to the device.
    await db.update(frames).set({ frameosVersion: "2026.8.34" }).where(eq(frames.id, frame_id));
    const junkZone = await pushFrameSettings(
      postJson(
        `/api/frames/${frame_id}/settings`,
        { settings: { timezone: "not a zone; drop table" } },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(junkZone.status).toBe(400);
    expect(((await junkZone.json()) as { error: string }).error).toBe("setting_not_allowed");

    // palette: the colour list the ESP32 packer dithers to since 2026.10.4,
    // behind its own floor like the keys above.
    await db.update(frames).set({ frameosVersion: "2026.10.3" }).where(eq(frames.id, frame_id));
    const paletteTooEarly = await pushFrameSettings(
      postJson(
        `/api/frames/${frame_id}/settings`,
        { settings: { palette: { colors: ["#000000", "#ffffff"] } } },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(paletteTooEarly.status).toBe(400);
    expect((await paletteTooEarly.json()) as { error: string; min_frameos_version?: string }).toMatchObject({
      error: "settings_need_newer_firmware",
      min_frameos_version: "2026.10.4",
    });
    await db.update(frames).set({ frameosVersion: "2026.10.4" }).where(eq(frames.id, frame_id));
    const paletteOk = await pushFrameSettings(
      postJson(
        `/api/frames/${frame_id}/settings`,
        { settings: { palette: { colors: ["#000000", "#ffffff"] } } },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(paletteOk.status).toBe(200);
  });

  it("refuses a mixed esp32 settings payload without applying the name", async () => {
    const keys = deviceKeypair();
    await signIn();
    const claimToken = await mintToken("Desk esp32");
    const enrolled = await enroll(claimToken, keys.publicKeyBase64, {
      hardware: { height: 480, platform: "ESP32-S3", width: 800 },
    });
    expect(enrolled.status).toBe(200);
    const { frame_id } = (await enrolled.json()) as { frame_id: string };
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const [before] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame_id));

    const refused = await pushFrameSettings(
      postJson(
        `/api/frames/${frame_id}/settings`,
        { settings: { name: "Half-applied", flip: "horizontal" } },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe(
      "settings_not_supported_by_device",
    );

    // Nothing was applied: not the name, and no command either.
    const [after] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame_id));
    expect(after?.name).toBe(before?.name);
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    expect(commands).toHaveLength(0);
  });

  it("gates the esp32 firmware's 2026.8.31 keys on the reported version and its button table", async () => {
    const keys = deviceKeypair();
    await signIn();
    const claimToken = await mintToken("Desk esp32");
    const enrolled = await enroll(claimToken, keys.publicKeyBase64, {
      hardware: { height: 480, platform: "ESP32-S3", width: 800 },
    });
    const { frame_id } = (await enrolled.json()) as { frame_id: string };
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const push = (settings: Record<string, unknown>) =>
      pushFrameSettings(
        postJson(`/api/frames/${frame_id}/settings`, { settings }, { origin: baseUrl }),
        routeParams(frame_id),
      );
    // Never connected: nothing known about the firmware, so refused.
    const tooEarly = await push({ debug: true });
    expect(tooEarly.status).toBe(400);
    expect((await tooEarly.json()) as { error: string; min_frameos_version?: string }).toMatchObject({
      error: "settings_need_newer_firmware",
      min_frameos_version: "2026.8.31",
    });
    await db.update(frames).set({ frameosVersion: "2026.8.30" }).where(eq(frames.id, frame_id));
    expect((await push({ max_http_response_bytes: 2 * 1024 * 1024 })).status).toBe(400);
    await db.update(frames).set({ frameosVersion: "2026.8.31" }).where(eq(frames.id, frame_id));
    const accepted = await push({
      debug: true,
      max_http_response_bytes: 2 * 1024 * 1024,
      gpio_buttons: [{ pin: 0, label: "BOOT" }],
    });
    expect(accepted.status).toBe(200);
    // FOS_GPIO_BUTTONS_MAX is 8 on the chip; the Pi takes 16.
    const tooMany = await push({
      gpio_buttons: Array.from({ length: 9 }, (_, index) => ({ pin: index, label: `B${index}` })),
    });
    expect(tooMany.status).toBe(400);
    expect(((await tooMany.json()) as { error: string }).error).toBe("invalid_settings");

    // The 2026.8.39 battery enable pin: its own floor, refused whole below it
    // (the firmware would refuse the entire push, battery_pin included).
    const enableTooEarly = await push({ battery_pin: 1, battery_enable_pin: 21 });
    expect(enableTooEarly.status).toBe(400);
    expect((await enableTooEarly.json()) as { error: string; min_frameos_version?: string }).toMatchObject({
      error: "settings_need_newer_firmware",
      min_frameos_version: "2026.8.39",
    });
    await db.update(frames).set({ frameosVersion: "2026.8.39" }).where(eq(frames.id, frame_id));
    const enableAccepted = await push({ battery_pin: 1, battery_enable_pin: 21 });
    expect(enableAccepted.status).toBe(200);
    const [withEnablePin] = await db.select().from(frames).where(eq(frames.id, frame_id));
    expect(withEnablePin?.settings).toMatchObject({ battery_enable_pin: 21, battery_pin: 1 });
    // -1 = always on; anything past the chip's GPIO range is not a pin.
    expect((await push({ battery_enable_pin: -1 })).status).toBe(200);
    expect((await push({ battery_enable_pin: 49 })).status).toBe(400);

    // The 2026.10.12 button beep: its own floor too.
    const buzzerTooEarly = await push({ buzzer_pin: 45 });
    expect(buzzerTooEarly.status).toBe(400);
    expect((await buzzerTooEarly.json()) as { error: string; min_frameos_version?: string }).toMatchObject({
      error: "settings_need_newer_firmware",
      min_frameos_version: "2026.10.12",
    });
    await db.update(frames).set({ frameosVersion: "2026.10.12" }).where(eq(frames.id, frame_id));
    expect((await push({ buzzer_pin: 45 })).status).toBe(200);
    const [withBuzzer] = await db.select().from(frames).where(eq(frames.id, frame_id));
    expect(withBuzzer?.settings).toMatchObject({ buzzer_pin: 45 });
    // -1 silences it; past the chip's GPIO range is not a pin.
    expect((await push({ buzzer_pin: -1 })).status).toBe(200);
    expect((await push({ buzzer_pin: 49 })).status).toBe(400);
    // Its pitch, same floor.
    expect((await push({ buzzer_tone_hz: 2700 })).status).toBe(200);
    expect((await push({ buzzer_tone_hz: 99 })).status).toBe(400);
  });

  it("renames a non-esp32 frame in the DB AND pushes set_settings to the device", async () => {
    // enrolledFrame() enrolls with platform "pi-zero2w".
    const { frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    const renamed = await pushFrameSettings(
      postJson(
        `/api/frames/${frame_id}/settings`,
        { settings: { name: "Kitchen, renamed" } },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(renamed.status).toBe(200);
    const payload = (await renamed.json()) as {
      command_id: string | null;
      status: string;
    };
    expect(payload.status).toBe("queued");
    expect(payload.command_id).toBeTruthy();

    const [frame] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame_id));
    expect(frame?.name).toBe("Kitchen, renamed");

    // The device's local config stays in sync: the push carries the name.
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    const setSettings = commands.filter((c) => c.type === "set_settings");
    expect(setSettings).toHaveLength(1);
    expect(setSettings[0]!.payload).toEqual({
      settings: { name: "Kitchen, renamed" },
    });
  });

  it("refuses JS prototype keys cleanly instead of crashing or passing them", async () => {
    const { frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    // "toString" resolves through Object.prototype to a truthy callable that
    // returns a truthy string; "__proto__"/"valueOf"/"hasOwnProperty" resolve
    // to values that make the check throw. Both must be plain 4xx refusals.
    for (const key of [
      "toString",
      "constructor",
      "__proto__",
      "valueOf",
      "hasOwnProperty",
      "isPrototypeOf",
    ]) {
      const response = await pushFrameSettings(
        postJson(
          `/api/frames/${frame_id}/settings`,
          { settings: { [key]: 1 } },
          { origin: baseUrl },
        ),
        routeParams(frame_id),
      );
      expect([key, response.status]).toEqual([key, 400]);
      expect([key, ((await response.json()) as { error: string }).error]).toEqual(
        [key, "setting_not_allowed"],
      );
    }

    // Nothing was enqueued by any of them.
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    expect(commands).toHaveLength(0);
  });

  // The Schedule panel's write path. The full schedule — disabled events
  // included — is provider-side state the panel round-trips via
  // GET /api/frames/{id}; the device push carries only the events it should
  // actually fire (devices fire everything they are given), and gets no TTL:
  // a schedule is declarative, and a battery frame that connects tomorrow
  // should still receive today's schedule.
  const scheduleEvent = (overrides: Record<string, unknown> = {}) => ({
    event: "setCurrentScene",
    hour: 8,
    id: "on",
    minute: 30,
    payload: { sceneId: "scene-1", state: {} },
    weekday: 0,
    ...overrides,
  });

  // Schedules name scenes the way the workspace does — by store scene uuid.
  // The device only knows the ids inside the deployed scenes.json, so the
  // push translates them; the stored schedule keeps the uuid for the panel.
  it("sends the device runtime scene ids in the schedule, keeps store uuids in the stored copy", async () => {
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const scene = await createStoreScene(accountId, { name: "Agenda" });
    // v2's scenes.json carries `${scene.id}-v2` as its runtime id.
    await publishSceneVersion(scene.id, 2);
    const assign = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(assign.status).toBe(200);

    const onEvent = scheduleEvent({ payload: { sceneId: scene.id, state: {} } });
    const response = await pushFrameSchedule(
      postJson(
        `/api/frames/${frame_id}/schedule`,
        { schedule: { events: [onEvent] } },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(response.status).toBe(200);

    const detail = await getFrameDetail(
      getRequest(`/api/frames/${frame_id}`),
      routeParams(frame_id),
    );
    const { frame } = (await detail.json()) as {
      frame: { schedule?: unknown };
    };
    expect(frame.schedule).toEqual({ events: [onEvent] });

    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    const push = commands.find((command) => command.type === "set_schedule");
    expect(push?.payload).toEqual({
      schedule: {
        events: [{ ...onEvent, payload: { sceneId: `${scene.id}-v2`, state: {} } }],
      },
    });
  });

  // The device holds the scenes.json of the version it ACKED, not the one
  // the assignment now points at: a schedule (or activate) naming the newer
  // version's runtime id lands `apply-failed` until the next set_scenes push
  // is acked. The per-frame deploy ledger (frames.deployed_scene_state,
  // promoted by the hub on checksum ack) is what says which version that is.
  it("names the scene ids of the version the device acked, not the newer assignment", async () => {
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const scene = await createStoreScene(accountId, { name: "Agenda" });
    const assign = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: scene.id }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(assign.status).toBe(200);
    // The device acked v1 (what the hub writes on a matching checksum) …
    const [assigned] = await db.select().from(frames).where(eq(frames.id, frame_id));
    expect(assigned?.assignedSceneState).toMatchObject({ [scene.id]: { version: 1 } });
    await db
      .update(frames)
      .set({
        deployedSceneState: assigned?.assignedSceneState,
        scenesChecksum: assigned?.assignedChecksum ?? null,
      })
      .where(eq(frames.id, frame_id));
    // … and v2 was published since, so the latest non-yanked version (what
    // the next push would ship) no longer matches what the device holds.
    await publishSceneVersion(scene.id, 2);

    const onEvent = scheduleEvent({ payload: { sceneId: scene.id, state: {} } });
    const response = await pushFrameSchedule(
      postJson(
        `/api/frames/${frame_id}/schedule`,
        { schedule: { events: [onEvent] } },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(response.status).toBe(200);
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    const push = commands.find((command) => command.type === "set_schedule");
    // createStoreScene's v1 scenes.json carries the store id as its runtime id.
    expect(push?.payload).toEqual({
      schedule: {
        events: [{ ...onEvent, payload: { sceneId: scene.id, state: {} } }],
      },
    });

    // Activate goes through the same lookup.
    const activate = await postFrameEvent(
      postJson(`/api/frames/${frame_id}/event/setCurrentScene`, { sceneId: scene.id }, { origin: baseUrl }),
      { params: Promise.resolve({ eventName: "setCurrentScene", frameId: frame_id }) },
    );
    expect(activate.status).toBe(200);
    const sceneCommand = (
      await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame_id))
    ).find((command) => command.type === "set_current_scene");
    expect(sceneCommand?.payload).toEqual({ scene_id: scene.id });
  });

  it("queues set_display_power for the turnOn / turnOff events", async () => {
    // The frame menu's Turn display off / on. The verb carries the flag, so
    // the device has one payload to refuse rather than two verbs to know;
    // which displays can act on it is the workspace's per-device gate.
    const { frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    for (const [eventName, on] of [
      ["turnOff", false],
      ["turnOn", true],
    ] as const) {
      const response = await postFrameEvent(
        postJson(`/api/frames/${frame_id}/event/${eventName}`, {}, { origin: baseUrl }),
        { params: Promise.resolve({ eventName, frameId: frame_id }) },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ type: "set_display_power" });
      const commands = await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.frameId, frame_id));
      const queued = commands.filter((command) => command.type === "set_display_power");
      expect(queued.at(-1)?.payload).toEqual({ on });
      // A power flip queued on Monday must not fire on Friday, like the
      // other now-events.
      expect(queued.at(-1)?.expiresAt).not.toBeNull();
    }
  });

  it("refuses turnOn / turnOff for an esp32 frame instead of queueing a verb it cannot serve", async () => {
    await signIn();
    const keys = deviceKeypair();
    const mint = await mintClaimToken(
      postJson("/api/frames/claim-tokens", { name: "E-paper" }, { origin: baseUrl }),
    );
    const { claim_token } = (await mint.json()) as { claim_token: string };
    const enrolled = await enroll(claim_token, keys.publicKeyBase64, {
      hardware: { height: 480, platform: "ESP32-S3", width: 800 },
    });
    const { frame_id } = (await enrolled.json()) as { frame_id: string };
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    const response = await postFrameEvent(
      postJson(`/api/frames/${frame_id}/event/turnOff`, {}, { origin: baseUrl }),
      { params: Promise.resolve({ eventName: "turnOff", frameId: frame_id }) },
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "unsupported_event" });
    const commands = await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame_id));
    expect(commands.some((command) => command.type === "set_display_power")).toBe(false);
  });

  // A frame whose FrameOS predates scene_event (enrolledFrame reports
  // 2026.8.1): on the full runtime a set_current_scene that names the scene
  // already showing IS "apply this state and render"
  // (src/lib/frame-events.ts), so that is what is queued.
  it("queues setSceneState as set_current_scene on the scene an older frame is showing", async () => {
    const { frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    // Nothing reported yet: no scene to aim at, and guessing would switch.
    const unknown = await postFrameEvent(
      postJson(`/api/frames/${frame_id}/event/setSceneState`, { state: { city: "Tartu" } }, { origin: baseUrl }),
      { params: Promise.resolve({ eventName: "setSceneState", frameId: frame_id }) },
    );
    expect(unknown.status).toBe(409);
    expect(await unknown.json()).toMatchObject({ error: "active_scene_unknown" });

    await db
      .update(frames)
      .set({ lastState: { active_scene: "uploaded/clock" } })
      .where(eq(frames.id, frame_id));

    const missing = await postFrameEvent(
      postJson(`/api/frames/${frame_id}/event/setSceneState`, {}, { origin: baseUrl }),
      { params: Promise.resolve({ eventName: "setSceneState", frameId: frame_id }) },
    );
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: "invalid_state" });

    const response = await postFrameEvent(
      postJson(
        `/api/frames/${frame_id}/event/setSceneState`,
        { render: true, state: { city: "Tartu" } },
        { origin: baseUrl },
      ),
      { params: Promise.resolve({ eventName: "setSceneState", frameId: frame_id }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "queued", type: "set_current_scene" });
    const commands = await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame_id));
    const queued = commands.filter((command) => command.type === "set_current_scene");
    expect(queued).toHaveLength(1);
    expect(queued[0]?.payload).toEqual({ scene_id: "uploaded/clock", state: { city: "Tartu" } });
    expect(queued[0]?.expiresAt).not.toBeNull();
  });

  // scene_event, the one generic verb (FrameOS 2026.9.21): button and
  // setSceneState ride it as the events they are, and so does a custom event
  // — when a scene on the frame declares it with the `cloud` origin, which is
  // the device's own rule asked where the person can still be told.
  it("queues button, setSceneState and a declared custom event as scene_event", async () => {
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const event = (eventName: string, body: Record<string, unknown>) =>
      postFrameEvent(postJson(`/api/frames/${frame_id}/event/${eventName}`, body, { origin: baseUrl }), {
        params: Promise.resolve({ eventName, frameId: frame_id }),
      });
    const sceneEvents = async () =>
      (
        await db
          .select()
          .from(frameCommands)
          .where(eq(frameCommands.frameId, frame_id))
          .orderBy(asc(frameCommands.createdAt))
      ).filter((command) => command.type === "scene_event");

    // The firmware the frame enrolled with does not know the verb: button
    // has no stand-in, so the update is named instead of queueing a command
    // the device would answer unknown_verb to.
    const tooOld = await event("button", { label: "A", pin: 5 });
    expect(tooOld.status).toBe(409);
    expect(await tooOld.json()).toMatchObject({
      error: "frame_update_required",
      min_frameos_version: "2026.9.21",
    });

    await db.update(frames).set({ frameosVersion: "2026.9.21" }).where(eq(frames.id, frame_id));

    const button = await event("button", { label: "A", level: 0, pin: 5, sceneId: "ignored" });
    expect(button.status).toBe(200);
    expect(await button.json()).toMatchObject({ status: "queued", type: "scene_event" });
    expect((await event("button", {})).status).toBe(400);

    // No active scene needed any more: the event goes to whatever is showing.
    const state = await event("setSceneState", { state: { city: "Tartu" } });
    expect(state.status).toBe(200);
    expect(await state.json()).toMatchObject({ status: "queued", type: "scene_event" });
    expect((await event("setSceneState", {})).status).toBe(400);

    // A custom event nothing on the frame declares.
    const undeclared = await event("nextPage", {});
    expect(undeclared.status).toBe(404);
    expect(await undeclared.json()).toMatchObject({ error: "unsupported_event" });

    const pager = await createStoreScene(accountId, { name: "Pager" });
    await db
      .update(storeSceneVersions)
      .set({
        content: Buffer.from(
          zipSync({
            "scene/scenes.json": new TextEncoder().encode(
              JSON.stringify([
                {
                  customEvents: [
                    { name: "nextPage", origins: ["cloud"] },
                    { name: "chime", origins: ["schedule"] },
                  ],
                  edges: [],
                  id: pager.id,
                  name: "Pager",
                  nodes: [],
                },
              ]),
            ),
            "scene/template.json": new TextEncoder().encode(JSON.stringify({ name: "Pager" })),
          }),
        ),
      })
      .where(eq(storeSceneVersions.sceneId, pager.id));
    const assign = await assignFrameScenes(
      postJson(`/api/frames/${frame_id}/scenes`, { scenes: [{ scene_id: pager.id }] }, { origin: baseUrl }),
      routeParams(frame_id),
    );
    expect(assign.status).toBe(200);

    const declared = await event("nextPage", { by: 2 });
    expect(declared.status).toBe(200);
    expect(await declared.json()).toMatchObject({ status: "queued", type: "scene_event" });
    // Declared, but for the schedule only.
    expect((await event("chime", {})).status).toBe(404);
    // The scene showing decides when the cloud knows it.
    await db
      .update(frames)
      .set({ lastState: { active_scene: `uploaded/${pager.id}` } })
      .where(eq(frames.id, frame_id));
    expect((await event("nextPage", {})).status).toBe(200);

    // The raw command route is held to the same questions.
    const command = (body: Record<string, unknown>) =>
      sendCommand(postJson(`/api/frames/${frame_id}/command`, body, { origin: baseUrl }), routeParams(frame_id));
    const deviceCommand = await command({ name: "reboot", type: "scene_event" });
    expect(deviceCommand.status).toBe(400);
    expect(await deviceCommand.json()).toMatchObject({ error: "event_not_allowed" });
    expect((await command({ name: "chime", type: "scene_event" })).status).toBe(404);
    expect((await command({ name: "nextPage", payload: [1], type: "scene_event" })).status).toBe(400);
    expect((await command({ name: "nextPage", payload: { by: 3 }, type: "scene_event" })).status).toBe(200);

    const queued = await sceneEvents();
    expect(queued.map((row) => row.payload)).toEqual([
      { name: "button", payload: { label: "A", level: 0, pin: 5 } },
      { name: "setSceneState", payload: { render: true, state: { city: "Tartu" } } },
      { name: "nextPage", payload: { by: 2 } },
      { name: "nextPage" },
      { name: "nextPage", payload: { by: 3 } },
    ]);
    // An event pressed on Monday must not fire on Friday.
    expect(queued.every((row) => row.expiresAt !== null)).toBe(true);

    // Declared and too old: only the update is missing, on both routes.
    await db.update(frames).set({ frameosVersion: "2026.9.20" }).where(eq(frames.id, frame_id));
    const oldCustom = await event("nextPage", {});
    expect(oldCustom.status).toBe(409);
    expect(await oldCustom.json()).toMatchObject({
      error: "frame_update_required",
      min_frameos_version: "2026.9.21",
    });
    // …and the raw route does not reach for setSceneState's stand-in.
    const oldState = await command({
      name: "setSceneState",
      payload: { state: { city: "Tartu" } },
      type: "scene_event",
    });
    expect(oldState.status).toBe(409);
    expect(await sceneEvents()).toHaveLength(5);
  });

  // A scene the device does not hold cannot be selected: it answers
  // set_current_scene with `apply-failed` while the queue says delivered
  // (seen on an E1002 on 2026-08-27: a preview had replaced the device's
  // set with one scene, and every Activate of another assigned scene was
  // silently lost). The device's reported checksum is the truth of what it
  // holds; when it differs from the assignment, Activate re-pushes the
  // assigned set with the wanted scene active instead.
  it("re-pushes the assigned set when activating a scene the device does not hold", async () => {
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const stars = await createStoreScene(accountId, { name: "GitHub stars" });
    const clock = await createStoreScene(accountId, { name: "Word clock" });
    const assign = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: stars.id }, { scene_id: clock.id }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(assign.status).toBe(200);
    const [assigned] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame_id));
    expect(assigned?.assignedChecksum).toBeTruthy();
    const activateEvent = (body: Record<string, unknown>) =>
      postFrameEvent(
        postJson(`/api/frames/${frame_id}/event/setCurrentScene`, body, {
          origin: baseUrl,
        }),
        {
          params: Promise.resolve({
            eventName: "setCurrentScene",
            frameId: frame_id,
          }),
        },
      );
    const commandsInOrder = () =>
      db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.frameId, frame_id))
        .orderBy(asc(frameCommands.createdAt));

    // The device reported some other set (a preview's checksum, or nothing
    // yet): activating an assigned scene must deploy, not select.
    await db
      .update(frames)
      .set({ scenesChecksum: "preview-of-one-scene" })
      .where(eq(frames.id, frame_id));
    const activate = await activateEvent({ sceneId: stars.id, state: { a: 1 } });
    expect(activate.status).toBe(200);
    expect(await activate.json()).toMatchObject({
      status: "queued",
      type: "set_scenes",
    });
    let commands = await commandsInOrder();
    expect(commands.map((command) => [command.type, command.status])).toEqual([
      // The assignment's own push, superseded by the redeploy.
      ["set_scenes", "expired"],
      ["set_scenes", "pending"],
    ]);
    const redeploy = commands[1]?.payload as {
      checksum: string;
      scene_id: string;
      scenes: unknown[];
      state: unknown;
    };
    expect(redeploy.checksum).toBe(assigned?.assignedChecksum);
    expect(redeploy.scenes).toHaveLength(2);
    // createStoreScene's scenes.json carries the store id as its runtime id.
    expect(redeploy.scene_id).toBe(stars.id);
    expect(redeploy.state).toEqual({ a: 1 });

    // Once the device acks the assigned set, Activate is a plain select again.
    await db
      .update(frames)
      .set({ scenesChecksum: assigned?.assignedChecksum ?? null })
      .where(eq(frames.id, frame_id));
    const select = await activateEvent({ sceneId: clock.id });
    expect(select.status).toBe(200);
    expect(await select.json()).toMatchObject({
      status: "queued",
      type: "set_current_scene",
    });
    commands = await commandsInOrder();
    expect(commands.at(-1)?.type).toBe("set_current_scene");
    expect(commands.at(-1)?.payload).toEqual({ scene_id: clock.id });

    // An id that is not assigned at all (a previewed scene's runtime id)
    // keeps the plain select even while out of sync — nothing to deploy.
    await db
      .update(frames)
      .set({ scenesChecksum: "preview-of-one-scene" })
      .where(eq(frames.id, frame_id));
    const unassigned = await activateEvent({ sceneId: "adhoc-runtime-id" });
    expect(await unassigned.json()).toMatchObject({
      type: "set_current_scene",
    });
    expect((await commandsInOrder()).at(-1)?.payload).toEqual({
      scene_id: "adhoc-runtime-id",
    });
  });

  it("keeps the assigned scenes in a preview's push, the preview in them", async () => {
    // docs/scene-previews.md: sent alone, the preview replaced the frame's
    // set (an ESP32's patch named only it, so every other scene went, and an
    // Activate while it stood had to send the list again).
    const { accountId, frame_id } = await enrolledFrame();
    await confirmFrame(postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }), routeParams(frame_id));
    const stars = await createStoreScene(accountId, { name: "GitHub stars" });
    const clock = await createStoreScene(accountId, { name: "Word clock" });
    const assign = await assignFrameScenes(
      postJson(`/api/frames/${frame_id}/scenes`, { scenes: [{ scene_id: stars.id }, { scene_id: clock.id }] }, { origin: baseUrl }),
      routeParams(frame_id),
    );
    expect(assign.status).toBe(200);
    const pushes = () =>
      db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.frameId, frame_id))
        .orderBy(asc(frameCommands.createdAt));
    const assignedScenes = ((await pushes()).at(-1)?.payload as { scenes: { id: string; name?: string }[] }).scenes;
    expect(assignedScenes).toHaveLength(2);
    const preview = (scenes: unknown[], sceneId: string) =>
      postFrameEvent(
        postJson(`/api/frames/${frame_id}/event/uploadScenes`, { scenes, sceneId }, { origin: baseUrl }),
        { params: Promise.resolve({ eventName: "uploadScenes", frameId: frame_id }) },
      );

    // A new scene: after the assigned ones.
    const newScene = { id: "preview-me", name: "Preview me", nodes: [], edges: [] };
    expect((await preview([newScene], "preview-me")).status).toBe(200);
    let payload = (await pushes()).at(-1)?.payload as { scenes: unknown[]; scene_id: string; preview: { scene_id: string } };
    expect(payload.scenes).toEqual([...assignedScenes, newScene]);
    expect(payload.scene_id).toBe("preview-me");
    expect(payload.preview.scene_id).toBe("preview-me");

    // An assigned scene edited in the editor: the edit in its place.
    const edited = { ...assignedScenes[1], name: "Word clock, edited" };
    expect((await preview([edited], assignedScenes[1]!.id)).status).toBe(200);
    payload = (await pushes()).at(-1)?.payload as typeof payload;
    expect(payload.scenes).toEqual([assignedScenes[0], edited]);
  });

  it("persists the schedule, round-trips it, and enqueues a durable set_schedule", async () => {
    const { frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    const onEvent = scheduleEvent();
    const offEvent = scheduleEvent({ disabled: true, id: "off" });
    const response = await pushFrameSchedule(
      postJson(
        `/api/frames/${frame_id}/schedule`,
        { schedule: { events: [onEvent, offEvent] }, utcOffsetMinutes: 120 },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      command_id: string | null;
      status: string;
    };
    expect(body.status).toBe("queued");
    expect(body.command_id).toBeTruthy();

    // The panel reads its truth back from the detail route, disabled event
    // and all.
    const detail = await getFrameDetail(
      getRequest(`/api/frames/${frame_id}`),
      routeParams(frame_id),
    );
    const { frame } = (await detail.json()) as {
      frame: { schedule?: unknown };
    };
    expect(frame.schedule).toEqual({ events: [onEvent, offEvent] });

    // The device push: disabled events resolved away, the offset alongside
    // (the hub flattens the payload, so this IS the wire shape minus
    // id/type), and no expiry.
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    expect(commands).toHaveLength(1);
    expect(commands[0]?.type).toBe("set_schedule");
    expect(commands[0]?.payload).toEqual({
      schedule: { events: [onEvent] },
      utcOffsetMinutes: 120,
    });
    expect(commands[0]?.expiresAt).toBeNull();
    expect(commands[0]?.status).toBe("pending");
  });

  it("supersedes an undelivered set_schedule instead of stacking pushes", async () => {
    const { frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    for (const minute of [10, 20]) {
      const response = await pushFrameSchedule(
        postJson(
          `/api/frames/${frame_id}/schedule`,
          { schedule: { events: [scheduleEvent({ minute })] } },
          { origin: baseUrl },
        ),
        routeParams(frame_id),
      );
      expect(response.status).toBe(200);
    }

    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frame_id));
    expect(commands.map((c) => c.status).sort()).toEqual([
      "expired",
      "pending",
    ]);
    const superseded = commands.find((c) => c.status === "expired");
    expect(superseded?.error).toBe("superseded");
    const [frameRow] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame_id));
    expect(frameRow?.schedule).toEqual({
      events: [scheduleEvent({ minute: 20 })],
    });
  });

  it("refuses malformed schedules without persisting or enqueueing anything", async () => {
    const { frame_id } = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );

    const push = (body: Record<string, unknown>) =>
      pushFrameSchedule(
        postJson(`/api/frames/${frame_id}/schedule`, body, {
          origin: baseUrl,
        }),
        routeParams(frame_id),
      );

    const cases: [Record<string, unknown>, string][] = [
      [{}, "invalid_schedule"],
      [{ schedule: { events: "soon" } }, "invalid_schedule"],
      [
        { schedule: { events: [scheduleEvent({ minute: 75 })] } },
        "invalid_schedule",
      ],
      [
        { schedule: { events: [scheduleEvent({ id: "" })] } },
        "invalid_schedule",
      ],
      [
        {
          schedule: {
            events: Array.from({ length: 65 }, (_, i) =>
              scheduleEvent({ id: `id-${i}` }),
            ),
          },
        },
        "schedule_too_large",
      ],
      [
        { schedule: { events: [] }, utcOffsetMinutes: "120" },
        "invalid_utc_offset",
      ],
      [
        { schedule: { events: [] }, utcOffsetMinutes: 30 * 60 },
        "invalid_utc_offset",
      ],
    ];
    for (const [body, error] of cases) {
      const response = await push(body);
      expect([response.status, ((await response.json()) as { error: string }).error]).toEqual([
        400,
        error,
      ]);
    }

    const [frameRow] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame_id));
    expect(frameRow?.schedule).toBeNull();
    expect(
      await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.frameId, frame_id)),
    ).toHaveLength(0);
  });

  it("refuses schedule pushes while the frame is pending, and without an app origin", async () => {
    const { frame_id } = await enrolledPendingFrame();

    const pending = await pushFrameSchedule(
      postJson(
        `/api/frames/${frame_id}/schedule`,
        { schedule: { events: [] } },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(pending.status).toBe(409);

    const noOrigin = await pushFrameSchedule(
      postJson(`/api/frames/${frame_id}/schedule`, {
        schedule: { events: [] },
      }),
      routeParams(frame_id),
    );
    expect(noOrigin.status).toBe(403);
  });

  it("answers 404, not 500, for frame ids that are not uuids", async () => {
    await signIn();
    const bogus = "not-a-uuid";
    const responses = await Promise.all([
      getFrameDetail(getRequest(`/api/frames/${bogus}`), routeParams(bogus)),
      getFrameLogs(
        getRequest(`/api/frames/${bogus}/logs`),
        routeParams(bogus),
      ),
      getFrameScenes(
        getRequest(`/api/frames/${bogus}/scenes`),
        routeParams(bogus),
      ),
      confirmFrame(
        postJson(`/api/frames/${bogus}/confirm`, {}, { origin: baseUrl }),
        routeParams(bogus),
      ),
      revokeFrameRoute(
        postJson(`/api/frames/${bogus}/revoke`, {}, { origin: baseUrl }),
        routeParams(bogus),
      ),
      sendCommand(
        postJson(
          `/api/frames/${bogus}/command`,
          { type: "render" },
          { origin: baseUrl },
        ),
        routeParams(bogus),
      ),
      pushFrameSettings(
        postJson(
          `/api/frames/${bogus}/settings`,
          { settings: { rotate: 90 } },
          { origin: baseUrl },
        ),
        routeParams(bogus),
      ),
      pushFrameSchedule(
        postJson(
          `/api/frames/${bogus}/schedule`,
          { schedule: { events: [] } },
          { origin: baseUrl },
        ),
        routeParams(bogus),
      ),
      assignFrameScenes(
        postJson(
          `/api/frames/${bogus}/scenes`,
          { scenes: [] },
          { origin: baseUrl },
        ),
        routeParams(bogus),
      ),
    ]);
    expect(responses.map((response) => response.status)).toEqual(
      responses.map(() => 404),
    );
  });

  it("serves retained logs incrementally and lists frames", async () => {
    const { frame_id } = await enrolledFrame();
    await db.insert(frameLogs).values(
      Array.from({ length: 3 }, (_, index) => ({
        frameId: frame_id,
        payload: { event: "render", line: `line ${index}` },
        sizeBytes: 40,
        timestamp: new Date(),
      })),
    );

    const all = await getFrameLogs(
      getRequest(`/api/frames/${frame_id}/logs`),
      routeParams(frame_id),
    );
    expect(all.status).toBe(200);
    const allPayload = (await all.json()) as {
      has_more: boolean;
      logs: { id: number; line: string; type: string }[];
    };
    expect(allPayload.logs).toHaveLength(3);
    // Structured payloads ship as backend-style webhook lines: the whole
    // object as JSON, which the SPA pretty-renders (event + key=value).
    expect(allPayload.logs[0]?.type).toBe("webhook");
    expect(JSON.parse(allPayload.logs[0]!.line)).toEqual({
      event: "render",
      line: "line 0",
    });
    expect(allPayload.has_more).toBe(false);

    const after = await getFrameLogs(
      getRequest(
        `/api/frames/${frame_id}/logs?after_id=${allPayload.logs[1]!.id}`,
      ),
      routeParams(frame_id),
    );
    const afterPayload = (await after.json()) as { logs: unknown[] };
    expect(afterPayload.logs).toHaveLength(1);

    // after_id=0 is a cursor meaning "from the beginning", not an absent one.
    const fromZero = await getFrameLogs(
      getRequest(`/api/frames/${frame_id}/logs?after_id=0`),
      routeParams(frame_id),
    );
    const fromZeroPayload = (await fromZero.json()) as { logs: unknown[] };
    expect(fromZeroPayload.logs).toHaveLength(3);

    // limit / search / since narrow the page in the database: a caller
    // after "the newest matching line" gets one row, and has_more says the
    // window holds more.
    const limited = await getFrameLogs(
      getRequest(`/api/frames/${frame_id}/logs?limit=2`),
      routeParams(frame_id),
    );
    const limitedPayload = (await limited.json()) as { has_more: boolean; logs: { line: string }[] };
    expect(limitedPayload.logs.map((entry) => JSON.parse(entry.line).line)).toEqual(["line 1", "line 2"]);
    expect(limitedPayload.has_more).toBe(true);

    const searched = await getFrameLogs(
      getRequest(`/api/frames/${frame_id}/logs?search=LINE%201`),
      routeParams(frame_id),
    );
    const searchedPayload = (await searched.json()) as { has_more: boolean; logs: { line: string }[] };
    expect(searchedPayload.logs.map((entry) => JSON.parse(entry.line).line)).toEqual(["line 1"]);
    expect(searchedPayload.has_more).toBe(false);

    const wildcard = await getFrameLogs(
      getRequest(`/api/frames/${frame_id}/logs?search=line%25`),
      routeParams(frame_id),
    );
    expect(((await wildcard.json()) as { logs: unknown[] }).logs).toHaveLength(0);

    const future = await getFrameLogs(
      getRequest(`/api/frames/${frame_id}/logs?since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`),
      routeParams(frame_id),
    );
    expect(((await future.json()) as { logs: unknown[] }).logs).toHaveLength(0);

    const list = await listFrames(getRequest("/api/frames"));
    expect(list.status).toBe(200);
    const listPayload = (await list.json()) as { frames: unknown[] };
    expect(listPayload.frames).toHaveLength(1);
  });

  it("lists which verbs are still queued for each frame", async () => {
    // The frames list says "upgrade queued" on a sleeping frame whose
    // notify_update_available is already waiting, so the owner is not
    // offered the same upgrade twice. One grouped query for the account.
    const { accountId, frame_id } = await enrolledFrame();
    await enqueueFrameCommand(db, {
      createdByAccountId: accountId,
      frameId: frame_id,
      payload: {},
      type: "notify_update_available",
    });
    // An expired one is not "still queued".
    await enqueueFrameCommand(db, {
      createdByAccountId: accountId,
      frameId: frame_id,
      payload: {},
      ttlMs: -1,
      type: "reboot",
    });

    const list = await listFrames(getRequest("/api/frames"));
    const listPayload = (await list.json()) as { frames: { id: string; pending_command_types: string[] }[] };
    expect(listPayload.frames.find((frame) => frame.id === frame_id)?.pending_command_types).toEqual([
      "notify_update_available",
    ]);

    const single = await getFrameDetail(getRequest(`/api/frames/${frame_id}`), routeParams(frame_id));
    const singlePayload = (await single.json()) as { frame: { pending_command_types: string[] } };
    expect(singlePayload.frame.pending_command_types).toEqual(["notify_update_available"]);
  });

  it("opens the log page on the NEWEST rows when the window overflows a page", async () => {
    // Without a cursor the panel shows the first page it gets — ascending
    // from a 5000-row retention window that used to be the oldest, stalest
    // logs. It must mirror the backend: newest page, chronological order.
    const { frame_id } = await enrolledFrame();
    const total = 1001; // maxLogsPerPage + 1
    const batch = 250;
    for (let offset = 0; offset < total; offset += batch) {
      await db.insert(frameLogs).values(
        Array.from({ length: Math.min(batch, total - offset) }, (_, index) => ({
          frameId: frame_id,
          payload: { event: "log", line: `line ${offset + index}` },
          sizeBytes: 40,
          timestamp: new Date(),
        })),
      );
    }

    const response = await getFrameLogs(
      getRequest(`/api/frames/${frame_id}/logs`),
      routeParams(frame_id),
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      has_more: boolean;
      logs: { id: number; line: string }[];
    };
    expect(payload.logs).toHaveLength(1000);
    expect(payload.has_more).toBe(true);
    // The oldest row fell off the page; the newest is last (chronological).
    expect(JSON.parse(payload.logs[0]!.line).line).toBe("line 1");
    expect(JSON.parse(payload.logs.at(-1)!.line).line).toBe("line 1000");
    // Ids ascend within the page, so ?after_id incremental catch-up works.
    expect(payload.logs[0]!.id).toBeLessThan(payload.logs.at(-1)!.id);
  });

  it("downloads the full retained log as text", async () => {
    const { frame_id } = await enrolledFrame();
    await db.insert(frameLogs).values(
      Array.from({ length: 2 }, (_, index) => ({
        frameId: frame_id,
        payload: { event: "render", line: `full line ${index}` },
        sizeBytes: 40,
        timestamp: new Date("2026-08-01T00:00:00Z"),
      })),
    );

    const response = await getFrameLogsFull(
      getRequest(`/api/frames/${frame_id}/logs/full`),
      routeParams(frame_id),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(response.headers.get("content-disposition")).toContain("full-logs");
    const body = await response.text();
    expect(body).toBe(
      "[2026-08-01T00:00:00.000Z] (render) full line 0\n" +
        "[2026-08-01T00:00:00.000Z] (render) full line 1\n",
    );
  });

  it("revokes a frame: linked client dies, queue drains, bearer stops working", async () => {
    const { access_token, frame_id } = await enrolledFrame();
    const revoke = await revokeFrameRoute(
      postJson(`/api/frames/${frame_id}/revoke`, {}, { origin: baseUrl }),
      routeParams(frame_id),
    );
    expect(revoke.status).toBe(200);

    const [frame] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame_id));
    expect(frame?.status).toBe("revoked");
    const [client] = await db
      .select()
      .from(linkedClients)
      .where(eq(linkedClients.id, frame!.linkedClientId));
    expect(client?.revokedAt).not.toBeNull();

    // The device's bearer token is dead (flow-B style re-registration 401s).
    const dead = await enrollFrame(
      postJson(
        "/api/frames/enroll",
        { public_key: deviceKeypair().publicKeyBase64 },
        { authorization: `Bearer ${access_token}` },
      ),
    );
    expect(dead.status).toBe(401);
  });

  it("requires a session and an app origin for mutations", async () => {
    const { frame_id } = await enrolledFrame();
    // CSRF: wrong origin refused.
    const badOrigin = await sendCommand(
      postJson(
        `/api/frames/${frame_id}/command`,
        { type: "render" },
        { origin: "https://evil.example" },
      ),
      routeParams(frame_id),
    );
    expect(badOrigin.status).toBe(403);

    // No session: 401.
    cookieJar.clear();
    const noSession = await listFrames(getRequest("/api/frames"));
    expect(noSession.status).toBe(401);
  });

  it("cross-account access is invisible, not forbidden", async () => {
    const { frame_id } = await enrolledFrame();
    await signIn(); // a different account
    const detail = await getFrameLogs(
      getRequest(`/api/frames/${frame_id}/logs`),
      routeParams(frame_id),
    );
    expect(detail.status).toBe(404);
  });
});

describe("device scenes: what a frame was running when it joined", () => {
  const report = Buffer.from(
    JSON.stringify({
      active_scene: "clock",
      scenes: [
        { edges: [], id: "clock", name: "Clock", nodes: [] },
        { edges: [], id: "photos", name: "Photos", nodes: [] },
      ],
      skipped_compiled: 0,
    }),
  );

  async function confirmedFrameWithReport() {
    const enrolled = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${enrolled.frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(enrolled.frame_id),
    );
    await storeFrameDeviceScenes(db, enrolled.frame_id, report);
    return enrolled;
  }

  const act = (frameId: string, body: Record<string, unknown>) =>
    postDeviceScenes(
      postJson(`/api/frames/${frameId}/device-scenes`, body, { origin: baseUrl }),
      routeParams(frameId),
    );

  it("lists the report on both GETs, imports it, and then lists the scenes", async () => {
    const { frame_id } = await confirmedFrameWithReport();
    const summary = await getDeviceScenes(
      getRequest(`/api/frames/${frame_id}/device-scenes`),
      routeParams(frame_id),
    );
    expect(summary.status).toBe(200);
    expect(await summary.json()).toMatchObject({
      device_scenes: {
        scene_count: 2,
        scenes: [
          { id: "clock", name: "Clock" },
          { id: "photos", name: "Photos" },
        ],
        status: "ready",
      },
    });
    const before = await getFrameScenes(
      getRequest(`/api/frames/${frame_id}/scenes`),
      routeParams(frame_id),
    );
    expect(await before.json()).toMatchObject({
      device_scenes: { scene_count: 2, status: "ready" },
      scenes: [],
    });

    const imported = await act(frame_id, {});
    expect(imported.status).toBe(200);
    expect(await imported.json()).toMatchObject({ assigned: 2, status: "imported" });

    const after = (await (
      await getFrameScenes(getRequest(`/api/frames/${frame_id}/scenes`), routeParams(frame_id))
    ).json()) as { device_scenes: { status: string }; scenes: { name: string }[] };
    expect(after.scenes.map((scene) => scene.name)).toEqual(["Clock", "Photos"]);
    expect(after.device_scenes.status).toBe("imported");
    // Spent: a second import has nothing to work from.
    expect((await act(frame_id, { action: "import" })).status).toBe(404);
  });

  it("dismisses, refuses unknown actions, and is invisible across accounts", async () => {
    const { frame_id } = await confirmedFrameWithReport();
    expect((await act(frame_id, { action: "publish" })).status).toBe(400);
    // Cross-origin POSTs never reach the importer.
    const crossOrigin = await postDeviceScenes(
      postJson(`/api/frames/${frame_id}/device-scenes`, {}, { origin: "https://evil.example" }),
      routeParams(frame_id),
    );
    expect(crossOrigin.status).toBe(403);

    const dismissed = await act(frame_id, { action: "dismiss" });
    expect(await dismissed.json()).toEqual({ status: "dismissed" });
    expect((await act(frame_id, { action: "dismiss" })).status).toBe(404);

    await signIn(); // a different account
    const foreign = await getDeviceScenes(
      getRequest(`/api/frames/${frame_id}/device-scenes`),
      routeParams(frame_id),
    );
    expect(foreign.status).toBe(404);
    expect((await act(frame_id, {})).status).toBe(404);
  });

  it("answers null for a frame that reported nothing", async () => {
    const { frame_id } = await enrolledFrame();
    const summary = await getDeviceScenes(
      getRequest(`/api/frames/${frame_id}/device-scenes`),
      routeParams(frame_id),
    );
    expect(await summary.json()).toEqual({ device_scenes: null });
  });
});

describe("scene updates: a newer store version of an assigned scene", () => {
  type SceneRow = {
    assigned_version: number | null;
    latest_version: number;
    scene_id: string;
    scene_version: number | null;
    update_available: boolean;
  };

  async function sceneRows(frameId: string): Promise<SceneRow[]> {
    const response = await getFrameScenes(
      getRequest(`/api/frames/${frameId}/scenes`),
      routeParams(frameId),
    );
    expect(response.status).toBe(200);
    return ((await response.json()) as { scenes: SceneRow[] }).scenes;
  }

  async function confirmedFrame() {
    const enrolled = await enrolledFrame();
    await confirmFrame(
      postJson(`/api/frames/${enrolled.frame_id}/confirm`, {}, { origin: baseUrl }),
      routeParams(enrolled.frame_id),
    );
    return enrolled;
  }

  function update(frameId: string, body: Record<string, unknown>) {
    return updateFrameScene(
      postJson(`/api/frames/${frameId}/scenes/update`, body, { origin: baseUrl }),
      routeParams(frameId),
    );
  }

  async function setScenesCommands(frameId: string) {
    const commands = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.frameId, frameId));
    return commands.filter((command) => command.type === "set_scenes");
  }

  it("reports the version the frame was SENT, and offers the newer one", async () => {
    // An assignment that follows the latest is not AT the latest: it moves
    // only on a push. Before this the listing had no way to say so.
    const { accountId, frame_id } = await confirmedFrame();
    const following = await createStoreScene(accountId, { name: "Following" });
    const pinned = await createStoreScene(accountId, { name: "Pinned" });
    const assigned = await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: following.id }, { scene_id: pinned.id, scene_version: 1 }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    expect(assigned.status).toBe(200);
    expect((await sceneRows(frame_id)).map((row) => row.update_available)).toEqual([false, false]);

    await publishSceneVersion(following.id, 2);
    await publishSceneVersion(pinned.id, 2);

    expect(await sceneRows(frame_id)).toMatchObject([
      { assigned_version: 1, latest_version: 2, scene_id: following.id, scene_version: null, update_available: true },
      { assigned_version: 1, latest_version: 2, scene_id: pinned.id, scene_version: 1, update_available: true },
    ]);
  });

  describe("a version that needs a newer FrameOS than the frame runs", () => {
    // store_scene_versions.frameos_version is the version's declared minimum
    // (template.json). The store's JSX scenes need 2026.10.21+; a frame on an
    // older runtime would show nothing, so the cloud neither offers nor
    // pushes such a version to it.
    async function frameRunning(frameId: string, version: string | null) {
      await db.update(frames).set({ frameosVersion: version }).where(eq(frames.id, frameId));
    }

    function add(frameId: string, body: Record<string, unknown>) {
      return addFrameScene(
        postJson(`/api/frames/${frameId}/scenes/add`, body, { origin: baseUrl }),
        routeParams(frameId),
      );
    }

    it("is not offered as an update, and the update route refuses it until the frame runs it", async () => {
      const { accountId, frame_id } = await confirmedFrame();
      await frameRunning(frame_id, "2026.10.12");
      const scene = await createStoreScene(accountId, { name: "Clock" });
      const assigned = await assignFrameScenes(
        postJson(`/api/frames/${frame_id}/scenes`, { scenes: [{ scene_id: scene.id }] }, { origin: baseUrl }),
        routeParams(frame_id),
      );
      expect(assigned.status).toBe(200);
      await publishSceneVersion(scene.id, 2, [], "2026.11.0");

      expect(await sceneRows(frame_id)).toMatchObject([
        { assigned_version: 1, latest_version: 2, update_available: false, update_requires_frameos_version: "2026.11.0" },
      ]);
      const pushesBefore = (await setScenesCommands(frame_id)).length;
      const refused = await update(frame_id, { scene_id: scene.id });
      expect(refused.status).toBe(409);
      const body = (await refused.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        error: "frame_update_required",
        frameos_version: "2026.10.12",
        min_frameos_version: "2026.11.0",
        scene_id: scene.id,
        scene_version: 2,
      });
      expect(body.detail).toBe(
        "Clock needs FrameOS 2026.11.0 or later, and this frame runs 2026.10.12. Update FrameOS on the frame first.",
      );
      expect(await setScenesCommands(frame_id)).toHaveLength(pushesBefore);

      await frameRunning(frame_id, "2026.11.3");
      const [row] = await sceneRows(frame_id);
      expect(row).toMatchObject({ update_available: true });
      expect(row).not.toHaveProperty("update_requires_frameos_version");
      const updated = await update(frame_id, { scene_id: scene.id });
      expect(updated.status).toBe(200);
      expect(await sceneRows(frame_id)).toMatchObject([{ assigned_version: 2, update_available: false }]);
    });

    it("installs and updates to the newest version the frame runs, saying what a newer one needs", async () => {
      const { accountId, frame_id } = await confirmedFrame();
      await frameRunning(frame_id, "2026.10.12");
      const scene = await createStoreScene(accountId, { name: "Word clock" });
      await publishSceneVersion(scene.id, 2, [], "2026.10.0");
      await publishSceneVersion(scene.id, 3, [], "2026.11.0");

      // Nobody named a version: the one this frame runs goes out.
      const installed = await add(frame_id, { scene_id: scene.id });
      expect(installed.status).toBe(200);
      expect(await installed.json()).toMatchObject({ scene_version: 2 });
      expect(await sceneRows(frame_id)).toMatchObject([
        { assigned_version: 2, scene_version: null, update_available: false, update_requires_frameos_version: "2026.11.0" },
      ]);

      // A newer one it runs is an update, and the one past it still says
      // what it needs.
      await publishSceneVersion(scene.id, 4, [], "2026.10.12");
      await publishSceneVersion(scene.id, 5, [], "2026.11.0");
      expect(await sceneRows(frame_id)).toMatchObject([
        { assigned_version: 2, latest_version: 4, update_available: true, update_requires_frameos_version: "2026.11.0" },
      ]);
      const updated = await update(frame_id, { scene_id: scene.id });
      expect(updated.status).toBe(200);
      expect(await updated.json()).toMatchObject({ previous_version: 2, scene_version: 4 });
      const push = (await setScenesCommands(frame_id)).find((command) => command.status === "pending");
      expect((push?.payload as { scenes: { id: string }[] }).scenes.map((entry) => entry.id)).toEqual([`${scene.id}-v4`]);

      // A frame whose FrameOS went back keeps the version it holds.
      await frameRunning(frame_id, "2026.10.1");
      expect(await sceneRows(frame_id)).toMatchObject([{ assigned_version: 4, update_available: false }]);
      expect((await update(frame_id, { scene_id: scene.id })).status).toBe(409);
      expect(await sceneRows(frame_id)).toMatchObject([{ assigned_version: 4 }]);
    });

    it("refuses the push of an edit the frame cannot run, instead of sending an older version", async () => {
      const { accountId, frame_id } = await confirmedFrame();
      await frameRunning(frame_id, "2026.10.12");
      const scene = await createStoreScene(accountId, { name: "Mine" });
      expect((await add(frame_id, { scene_id: scene.id })).status).toBe(200);
      await publishSceneVersion(scene.id, 2, [], "2026.11.0");
      const push = (entry: Record<string, unknown>) =>
        assignFrameScenes(
          postJson(`/api/frames/${frame_id}/scenes`, { scenes: [{ scene_id: scene.id, ...entry }] }, { origin: baseUrl }),
          routeParams(frame_id),
        );
      const refused = await push({ latest: true, saved_version: 2 });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: "frame_update_required", scene_version: 2 });
      expect((await push({ latest: true, saved_version: "2" })).status).toBe(400);
      await frameRunning(frame_id, "2026.11.0");
      expect((await push({ latest: true, saved_version: 2 })).status).toBe(200);
      expect(await sceneRows(frame_id)).toMatchObject([{ assigned_version: 2 }]);
    });

    it("refuses a new install when no version runs, takes an older pinned one, and never blocks what the frame already holds", async () => {
      const { accountId, frame_id } = await confirmedFrame();
      await frameRunning(frame_id, "2026.10.12");
      const held = await createStoreScene(accountId, { name: "Held" });
      expect((await add(frame_id, { scene_id: held.id })).status).toBe(200);

      const jsx = await createStoreScene(accountId, { name: "Word clock" });
      await publishSceneVersion(jsx.id, 2, [], "2026.11.0");
      const pinnedTooNew = await add(frame_id, { scene_id: jsx.id, scene_version: 2 });
      expect(pinnedTooNew.status).toBe(409);
      const tooNew = await createStoreScene(accountId, { name: "Too new" });
      await db
        .update(storeSceneVersions)
        .set({ frameosVersion: "2026.10.21" })
        .where(eq(storeSceneVersions.sceneId, tooNew.id));
      await publishSceneVersion(tooNew.id, 2, [], "2026.11.0");
      const refused = await add(frame_id, { scene_id: tooNew.id });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        error: "frame_update_required",
        min_frameos_version: "2026.11.0",
        scene_version: 2,
      });
      // Version 1 declared no minimum: pinning it installs.
      expect((await add(frame_id, { scene_id: jsx.id, scene_version: 1 })).status).toBe(200);

      // The version the frame already holds is not checked again: it went
      // out before (an install from before this rule, here), and a push of
      // the same list must not start failing because of it.
      await db
        .update(storeSceneVersions)
        .set({ frameosVersion: "2026.11.0" })
        .where(eq(storeSceneVersions.sceneId, held.id));
      const resent = await assignFrameScenes(
        postJson(
          `/api/frames/${frame_id}/scenes`,
          { scenes: [{ scene_id: jsx.id, scene_version: 1 }, { scene_id: held.id }] },
          { origin: baseUrl },
        ),
        routeParams(frame_id),
      );
      expect(resent.status).toBe(200);

      // A frame that reports no version is not held back.
      await frameRunning(frame_id, null);
      expect((await add(frame_id, { scene_id: jsx.id })).status).toBe(200);
    });
  });

  it("updates one scene: a pin moves to the latest and stays a pin, and the push carries the new bytes", async () => {
    const { accountId, frame_id } = await confirmedFrame();
    const pinned = await createStoreScene(accountId, { name: "Pinned update" });
    const other = await createStoreScene(accountId, { name: "Bystander" });
    await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: pinned.id, scene_version: 1 }, { scene_id: other.id, scene_version: 1 }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    await publishSceneVersion(pinned.id, 2);
    await publishSceneVersion(other.id, 2);

    const response = await update(frame_id, { scene_id: pinned.id, active_scene_id: "runtime-active" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ previous_version: 1, scene_version: 2, status: "queued" });

    // Only the scene that was asked for moved; the other pin is untouched
    // and still offers its own update.
    expect(await sceneRows(frame_id)).toMatchObject([
      { assigned_version: 2, scene_id: pinned.id, scene_version: 2, update_available: false },
      { assigned_version: 1, scene_id: other.id, scene_version: 1, update_available: true },
    ]);
    const pending = (await setScenesCommands(frame_id)).filter((command) => command.status === "pending");
    expect(pending).toHaveLength(1);
    const payload = pending[0]?.payload as { scene_id?: string; scenes: { id: string }[] };
    expect(payload.scenes.map((scene) => scene.id)).toEqual([`${pinned.id}-v2`, other.id]);
    // The workspace's active scene rides along so the display is not yanked.
    expect(payload.scene_id).toBe("runtime-active");
  });

  it("updates ONE unpinned scene: the others stay at the version the frame holds", async () => {
    // The push carries the whole set, and it used to resolve every unpinned
    // assignment to its newest version: "Update" on one scene updated all of
    // them, and the other "Update" flags vanished with it.
    const { accountId, frame_id } = await confirmedFrame();
    const target = await createStoreScene(accountId, { name: "Asked for" });
    const bystander = await createStoreScene(accountId, { name: "Unpinned bystander" });
    await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        { scenes: [{ scene_id: target.id }, { scene_id: bystander.id }] },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    await publishSceneVersion(target.id, 2);
    await publishSceneVersion(bystander.id, 2);

    const response = await update(frame_id, { scene_id: target.id });
    expect(response.status).toBe(200);

    expect(await sceneRows(frame_id)).toMatchObject([
      { assigned_version: 2, scene_id: target.id, scene_version: null, update_available: false },
      { assigned_version: 1, scene_id: bystander.id, scene_version: null, update_available: true },
    ]);
    const pending = (await setScenesCommands(frame_id)).filter((command) => command.status === "pending");
    expect(pending).toHaveLength(1);
    const payload = pending[0]?.payload as { scenes: { id: string }[] };
    expect(payload.scenes.map((scene) => scene.id)).toEqual([`${target.id}-v2`, bystander.id]);
  });

  it("updates several named scenes in ONE push, and still leaves the rest alone", async () => {
    // The dialog's "Update all scenes (N)".
    const { accountId, frame_id } = await confirmedFrame();
    const unpinned = await createStoreScene(accountId, { name: "All: unpinned" });
    const pinned = await createStoreScene(accountId, { name: "All: pinned" });
    const current = await createStoreScene(accountId, { name: "All: already current" });
    const notNamed = await createStoreScene(accountId, { name: "All: not named" });
    await assignFrameScenes(
      postJson(
        `/api/frames/${frame_id}/scenes`,
        {
          scenes: [
            { scene_id: unpinned.id },
            { scene_id: pinned.id, scene_version: 1 },
            { scene_id: current.id },
            { scene_id: notNamed.id },
          ],
        },
        { origin: baseUrl },
      ),
      routeParams(frame_id),
    );
    await publishSceneVersion(unpinned.id, 2);
    await publishSceneVersion(pinned.id, 2);
    await publishSceneVersion(notNamed.id, 2);
    const before = (await setScenesCommands(frame_id)).length;

    const response = await update(frame_id, { scene_ids: [unpinned.id, pinned.id, current.id] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      scenes: [
        { previous_version: 1, scene_id: unpinned.id, scene_version: 2, updated: true },
        { previous_version: 1, scene_id: pinned.id, scene_version: 2, updated: true },
        { previous_version: 1, scene_id: current.id, scene_version: 1, updated: false },
      ],
      status: "queued",
    });
    expect(await setScenesCommands(frame_id)).toHaveLength(before + 1);
    expect(await sceneRows(frame_id)).toMatchObject([
      { assigned_version: 2, scene_id: unpinned.id, scene_version: null, update_available: false },
      { assigned_version: 2, scene_id: pinned.id, scene_version: 2, update_available: false },
      { assigned_version: 1, scene_id: current.id, update_available: false },
      { assigned_version: 1, scene_id: notNamed.id, update_available: true },
    ]);

    // Nothing left to do for those three: no push.
    const again = await update(frame_id, { scene_ids: [unpinned.id, pinned.id, current.id] });
    expect(await again.json()).toMatchObject({ command_id: null, status: "up_to_date" });
    expect(await setScenesCommands(frame_id)).toHaveLength(before + 1);

    expect((await update(frame_id, { scene_ids: [] })).status).toBe(400);
    expect((await update(frame_id, { scene_ids: [unpinned.id, "nope"] })).status).toBe(400);
  });

  it("re-posting the scene list moves no unpinned scene unless the entry says latest", async () => {
    const { accountId, frame_id } = await confirmedFrame();
    const edited = await createStoreScene(accountId, { name: "Edited in the workspace" });
    const bystander = await createStoreScene(accountId, { name: "Held" });
    const post = (scenes: Record<string, unknown>[]) =>
      assignFrameScenes(
        postJson(`/api/frames/${frame_id}/scenes`, { scenes }, { origin: baseUrl }),
        routeParams(frame_id),
      );
    await post([{ scene_id: edited.id }, { scene_id: bystander.id }]);
    await publishSceneVersion(edited.id, 2);
    await publishSceneVersion(bystander.id, 2);

    // A plain save (a grant change, a reorder): both stay where they are.
    expect((await post([{ scene_id: bystander.id }, { scene_id: edited.id }])).status).toBe(200);
    expect(await sceneRows(frame_id)).toMatchObject([
      { assigned_version: 1, scene_id: bystander.id, update_available: true },
      { assigned_version: 1, scene_id: edited.id, update_available: true },
    ]);

    // The workspace's Save names the scene it just published.
    expect((await post([{ scene_id: bystander.id }, { latest: true, scene_id: edited.id }])).status).toBe(200);
    expect(await sceneRows(frame_id)).toMatchObject([
      { assigned_version: 1, scene_id: bystander.id, update_available: true },
      { assigned_version: 2, scene_id: edited.id, scene_version: null, update_available: false },
    ]);

    expect((await post([{ latest: "yes", scene_id: edited.id }])).status).toBe(400);
  });

  it("updates a scene that follows the latest without pinning it", async () => {
    const { accountId, frame_id } = await confirmedFrame();
    const scene = await createStoreScene(accountId, { name: "Follower update" });
    await assignFrameScenes(
      postJson(`/api/frames/${frame_id}/scenes`, { scenes: [{ scene_id: scene.id }] }, { origin: baseUrl }),
      routeParams(frame_id),
    );
    await publishSceneVersion(scene.id, 2);

    const response = await update(frame_id, { scene_id: scene.id });
    expect(response.status).toBe(200);
    expect(await sceneRows(frame_id)).toMatchObject([
      { assigned_version: 2, scene_version: null, update_available: false },
    ]);
  });

  it("does not wake the frame when it was already sent the newest version", async () => {
    const { accountId, frame_id } = await confirmedFrame();
    const scene = await createStoreScene(accountId, { name: "Already current" });
    await assignFrameScenes(
      postJson(`/api/frames/${frame_id}/scenes`, { scenes: [{ scene_id: scene.id }] }, { origin: baseUrl }),
      routeParams(frame_id),
    );
    const before = (await setScenesCommands(frame_id)).length;

    const response = await update(frame_id, { scene_id: scene.id });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ command_id: null, scene_version: 1, status: "up_to_date" });
    expect(await setScenesCommands(frame_id)).toHaveLength(before);
  });

  it("refuses a scene that is not on the frame, a malformed id and another account's frame", async () => {
    const { accountId, frame_id } = await confirmedFrame();
    const stray = await createStoreScene(accountId, { name: "Not assigned" });

    const notAssigned = await update(frame_id, { scene_id: stray.id });
    expect(notAssigned.status).toBe(404);
    expect(((await notAssigned.json()) as { error: string }).error).toBe("scene_not_assigned");

    expect((await update(frame_id, { scene_id: "nope" })).status).toBe(400);

    await signIn(); // a different account
    expect((await update(frame_id, { scene_id: stray.id })).status).toBe(404);
  });

  it("offers no update for a scene its publisher took private", async () => {
    const publisher = await signIn();
    const { frame_id } = await confirmedFrame(); // signs in as the frame's owner
    const scene = await createStoreScene(publisher, { name: "Was public", visibility: "public" });
    await assignFrameScenes(
      postJson(`/api/frames/${frame_id}/scenes`, { scenes: [{ scene_id: scene.id }] }, { origin: baseUrl }),
      routeParams(frame_id),
    );
    await publishSceneVersion(scene.id, 2);
    expect((await sceneRows(frame_id))[0]?.update_available).toBe(true);

    await db.update(storeScenes).set({ visibility: "private" }).where(eq(storeScenes.id, scene.id));
    expect(await sceneRows(frame_id)).toMatchObject([
      { assigned_version: 1, latest_version: 2, update_available: false },
    ]);
  });
});
