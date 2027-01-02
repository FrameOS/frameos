// A Raspberry Pi Pico W / Pico 2 W (a Pimoroni Inky Frame) on FrameOS Cloud,
// end to end on auth-web (docs/cloud-frames.md "Device profiles", the `pico`
// profile): a real Postgres, the real claim token, enrollment, confirm,
// render pull, settings, event and command routes, with the wasm runtime
// stood in for by a renderer that reports what it was asked. The board's own
// half (the WebSocket check-in) is the frame hub's and the firmware's.
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { zipSync } from "fflate";
import { NextRequest } from "next/server";
import {
  billingPlans,
  createDb,
  frameCommands,
  frames,
  frameSceneAssignments,
  storeScenes,
  storeSceneVersions,
  subscriptions,
  upsertAccountFromIdentity,
} from "@frameos-cloud/db";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOARD_KEYS } from "../../../../../../frontend/src/generated/boardKeys.gen";
import { POST as postCommand } from "../../../app/api/frames/[frameId]/command/route";
import { GET as pullRender, POST as pullRenderWithInput } from "../../../app/api/frames/[frameId]/embedded/render/route";
import { POST as postFrameEvent } from "../../../app/api/frames/[frameId]/event/[eventName]/route";
import { POST as postSettings } from "../../../app/api/frames/[frameId]/settings/route";
import { POST as mintClaimToken } from "../../../app/api/frames/claim-tokens/route";
import { POST as enrollFrame } from "../../../app/api/frames/enroll/route";
import { enqueueFrameCommand, frameContractProfile, frameServesVerb } from "../../lib/frames";
import { resetRateLimitForTests } from "../../lib/rate-limit";
import type { SceneRenderOptions, SceneRenderResult } from "../../lib/scene-render";
import { setServerRendererForTests } from "../../lib/server-render";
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

// What an Inky Frame 7.3" on a Pico 2 W says of itself as it enrolls and at
// every hello (embedded/pico/src/pk_cloud_session.c).
const preset = "pimoroni_inky_frame_7_3_pico2";
const picoHardware = {
  device: "EPD_7in3f",
  hardwarePreset: preset,
  height: 480,
  localRenderSupported: false,
  panel: "EPD_7in3f",
  pixelFormat: 6,
  platform: "pico-2w",
  renderMode: "remote",
  rotate: 0,
  rtc: true,
  width: 800,
};
// The pull the board makes: its panel, as it is and as it is turned.
const panel = "width=800&height=480&format=6&rotate=0";

let renders: SceneRenderOptions[] = [];

function standIn(options: SceneRenderOptions): Promise<SceneRenderResult> {
  renders.push(options);
  return Promise.resolve({
    errors: [],
    height: options.height,
    logs: [],
    png: Buffer.alloc(0),
    // The interval of the scene it ran, as the runtime reports it.
    refreshInterval: 900,
    renderMs: 12,
    rgba: new Uint8Array(options.width * options.height * 4).fill(255),
    state: {},
    width: options.width,
  });
}

beforeEach(async () => {
  resetRateLimitForTests();
  cookieJar.clear();
  renders = [];
  setServerRendererForTests(standIn);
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

afterEach(() => {
  setServerRendererForTests(undefined);
});

afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});

async function signIn() {
  userCounter += 1;
  const providerSubject = `pico-user-${userCounter}`;
  const { accountId } = await upsertAccountFromIdentity(db, {
    displayName: `Pico User ${userCounter}`,
    email: `pico-${userCounter}@example.com`,
    emailVerified: true,
    providerIssuer: issuer,
    providerKey: "google",
    providerSubject,
  });
  const token = await createSession(db, { accountId, providerIssuer: issuer, providerSubject });
  cookieJar.set(sessionCookieName, token);
  return accountId;
}

// A paid plan the way "Sync plans" writes one.
async function subscribe(accountId: string, cloudRendered: number) {
  const code = `private-pico-${cloudRendered}`;
  await db
    .insert(billingPlans)
    .values({
      code,
      entitlements: { cloud_rendered_frames: cloudRendered, frames: 40 },
      marginBasisPoints: 3000,
      name: "Private",
      priceMicros: BigInt(cloudRendered + 1) * 1_000_000n,
    })
    .onConflictDoNothing();
  await db.insert(subscriptions).values({ accountId, planCode: code });
}

function postJson(path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new NextRequest(new URL(path, baseUrl), {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
    method: "POST",
  });
}

const routeParams = (frameId: string) => ({ params: Promise.resolve({ frameId }) });

function devicePublicKey() {
  const { publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  return Buffer.from(spki.subarray(spki.length - 32)).toString("base64");
}

async function mintClaim(name: string) {
  const response = await mintClaimToken(postJson("/api/frames/claim-tokens", { name }, { origin: baseUrl }));
  expect(response.status).toBe(200);
  return ((await response.json()) as { claim_token: string }).claim_token;
}

// What the board posts once it is on Wi-Fi with a claim code (pk_cloud.c).
function enroll(claimToken: string, publicKey = devicePublicKey()) {
  return enrollFrame(
    postJson("/api/frames/enroll", {
      claim_token: claimToken,
      frameos_version: "2026.12.11",
      hardware: picoHardware,
      public_key: publicKey,
    }),
  );
}

// A Pico of the account, enrolled with a claim code its owner made (which
// is the owner's word for it: such a frame is active at once), with one
// assigned scene: the frame id and the board's bearer token.
async function activePico(accountId: string) {
  const response = await enroll(await mintClaim("Hallway"));
  expect(response.status).toBe(200);
  const { access_token: token, frame_id: frameId } = (await response.json()) as {
    access_token: string;
    frame_id: string;
  };
  const [scene] = await db
    .insert(storeScenes)
    .values({
      accountId,
      latestVersion: 1,
      name: "Clock",
      riskFlags: [],
      slug: `clock-${randomUUID().slice(0, 8)}`,
      status: "active",
      visibility: "private",
    })
    .returning();
  await db.insert(storeSceneVersions).values({
    content: Buffer.from(
      zipSync({
        "scene/scenes.json": new TextEncoder().encode(
          JSON.stringify([{ edges: [], fields: [], id: "clock", name: "Clock", nodes: [] }]),
        ),
        "scene/template.json": new TextEncoder().encode(JSON.stringify({ name: "Clock" })),
      }),
    ),
    contentType: "application/zip",
    riskFlags: [],
    sceneId: scene!.id,
    sha256: "test",
    sizeBytes: 1000,
    version: 1,
  });
  await db.insert(frameSceneAssignments).values({ frameId, position: 0, sceneId: scene!.id });
  return { frameId, token };
}

function pull(frameId: string, token: string, headers: Record<string, string> = {}) {
  return pullRender(
    new NextRequest(new URL(`/api/frames/${frameId}/embedded/render?${panel}`, baseUrl), {
      headers: { authorization: `Bearer ${token}`, ...headers },
      method: "GET",
    }),
    routeParams(frameId),
  );
}

function pullWithInput(frameId: string, token: string, body: Record<string, unknown>) {
  return pullRenderWithInput(
    new NextRequest(new URL(`/api/frames/${frameId}/embedded/render?${panel}`, baseUrl), {
      body: JSON.stringify(body),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      method: "POST",
    }),
    routeParams(frameId),
  );
}

function pushSettings(frameId: string, settings: Record<string, unknown>) {
  return postSettings(postJson(`/api/frames/${frameId}/settings`, { settings }, { origin: baseUrl }), routeParams(frameId));
}

function sendEvent(frameId: string, eventName: string, body: Record<string, unknown> = {}) {
  return postFrameEvent(postJson(`/api/frames/${frameId}/event/${eventName}`, body, { origin: baseUrl }), {
    params: Promise.resolve({ eventName, frameId }),
  });
}

function sendCommand(frameId: string, type: string) {
  return postCommand(postJson(`/api/frames/${frameId}/command`, { type }, { origin: baseUrl }), routeParams(frameId));
}

const commandsOf = (frameId: string) =>
  db
    .select({ error: frameCommands.error, status: frameCommands.status, type: frameCommands.type })
    .from(frameCommands)
    .where(eq(frameCommands.frameId, frameId))
    .orderBy(asc(frameCommands.createdAt));

describe("a Pico joining FrameOS Cloud", () => {
  it("needs a plan with a frame the cloud draws for, and keeps its claim code until there is one", async () => {
    const accountId = await signIn();
    const claimToken = await mintClaim("Hallway");
    const publicKey = devicePublicKey();

    // The Free plan draws for no frame: the board is told so, in the answer
    // its firmware reads as "wait and try again" (fos_cloud_enroll_answer).
    const refused = await enroll(claimToken, publicKey);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "cloud_rendered_frame_quota_exceeded" });
    expect(await db.select({ id: frames.id }).from(frames)).toEqual([]);

    // The same code, once the account has the room.
    await subscribe(accountId, 1);
    const enrolled = await enroll(claimToken, publicKey);
    expect(enrolled.status).toBe(200);
    const { frame_id: frameId } = (await enrolled.json()) as { frame_id: string };
    const [frame] = await db.select().from(frames).where(eq(frames.id, frameId));
    expect(frame).toMatchObject({ frameosVersion: "2026.12.11", name: "Hallway", status: "active" });
    expect(frame!.hardware).toMatchObject({ hardwarePreset: preset, localRenderSupported: false, platform: "pico-2w" });

    // It is the plan's one frame drawn by the cloud with nothing set on it:
    // the board cannot draw, so no `render_mode` says so.
    expect(frame!.settings ?? {}).not.toHaveProperty("render_mode");
    expect(await countCloudRenderedFramesForAccount(db, accountId)).toBe(1);
    // And a second Pico has no place on this plan.
    const second = await enroll(await mintClaim("Kitchen"));
    expect(second.status).toBe(403);
    expect(await second.json()).toMatchObject({ error: "cloud_rendered_frame_quota_exceeded" });
  });

  it("speaks the pico profile: the verbs its firmware serves and no other", async () => {
    const pico = { hardware: picoHardware };
    expect(frameContractProfile(pico)).toBe("pico");
    expect(frameContractProfile({ hardware: { ...picoHardware, platform: "pico-w" } })).toBe("pico");
    for (const verb of ["set_scenes", "set_settings", "render", "scene_event", "set_current_scene", "reboot", "restart_runtime"]) {
      expect(frameServesVerb(pico, verb), verb).toBe(true);
    }
    for (const verb of ["notify_update_available", "set_schedule", "get_logs", "get_metrics", "asset_get", "assets_list", "image_get"]) {
      expect(frameServesVerb(pico, verb), verb).toBe(false);
    }
    // The other profiles are as they were.
    expect(frameServesVerb({ hardware: { platform: "esp32-s3" } }, "notify_update_available")).toBe(true);
    expect(frameServesVerb({ hardware: null }, "set_schedule")).toBe(true);
  });
});

describe("a Pico the cloud draws for", () => {
  it("is drawn for with its preset's button map, and a key it relays is run through it", async () => {
    const accountId = await signIn();
    await subscribe(accountId, 1);
    const { frameId, token } = await activePico(accountId);

    const drawn = await pull(frameId, token);
    expect(drawn.status).toBe(200);
    const body = Buffer.from(await drawn.arrayBuffer());
    // FOSB, version 1, format 6 (seven colors, four bits a pixel), 800 x 480:
    // the header pk_fosb.c checks, then exactly the panel's bytes.
    expect(body.subarray(0, 4).toString("latin1")).toBe("FOSB");
    expect([body[4], body[5], body.readUInt16LE(6), body.readUInt16LE(8)]).toEqual([1, 6, 800, 480]);
    expect(body.length).toBe(12 + (800 * 480) / 2);
    // The scene paces the board: its interval is when the next pull is due.
    expect(drawn.headers.get("x-frameos-next-render")).toBe("900");
    const etag = drawn.headers.get("etag");
    expect(etag).toBeTruthy();

    // The board has no button map of its own to report and the owner set
    // none: the render is given the one its hardware preset comes with (the
    // button standard's, docs/buttons.md), as a backend gives a Pico its
    // preset's.
    const eventMap = BOARD_KEYS[preset]!.eventMap;
    expect(eventMap.length).toBeGreaterThan(0);
    expect(renders[0]?.frame).toMatchObject({ eventMap, panel: "EPD_7in3f", pixelFormat: 6 });

    // Nothing changed: the picture on the glass is named, and nothing is sent.
    const same = await pull(frameId, token, { "if-none-match": etag! });
    expect(same.status).toBe(304);

    // A key held on the board comes with the next pull (pk_buttons_json).
    const edges = [
      { action: "down", atMs: 700, label: "E" },
      { action: "up", atMs: 900, label: "E" },
    ];
    const pressed = await pullWithInput(frameId, token, { edges, nowMs: 1000 });
    expect(pressed.status).toBe(200);
    const withInput = renders.at(-1)!;
    expect(withInput.deviceInput).toMatchObject({ edges, nowMs: 1000 });
    expect(withInput.frame).toMatchObject({ eventMap });

    // A map the owner saved wins over the preset's.
    const own = [{ as: {}, emit: "render", event: "button", match: { action: "press", label: "A" } }];
    expect((await pushSettings(frameId, { event_map: own })).status).toBe(200);
    const drawnBefore = renders.length;
    expect((await pullWithInput(frameId, token, { edges, nowMs: 2000 })).status).toBe(200);
    expect(renders.length).toBe(drawnBefore + 1);
    expect(renders.at(-1)?.frame).toMatchObject({ eventMap: own });
  });

  it("takes the settings of its profile and refuses a push that names any other", async () => {
    const accountId = await signIn();
    await subscribe(accountId, 1);
    const { frameId } = await activePico(accountId);

    const taken = await pushSettings(frameId, {
      debug: true,
      deep_sleep_on_battery: true,
      rotate: 90,
      timezone: "Europe/Brussels",
    });
    expect(taken.status).toBe(200);
    expect(await taken.json()).toMatchObject({ status: "queued" });

    // An ESP32's and a Pi's keys: the firmware would refuse the whole push
    // at its next check-in, so the route does at once.
    for (const settings of [{ scaling_mode: "cover" }, { render_mode: "local" }, { cpu_mode: "performance" }, { volume: 50 }]) {
      const refused = await pushSettings(frameId, { ...settings, rotate: 180 });
      expect(refused.status, JSON.stringify(settings)).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "settings_not_supported_by_device" });
    }
    // Every value within its rule, the whole longer than the one message the
    // board keeps: refused at once too, and nothing of it kept as the frame's.
    const long = await pushSettings(frameId, {
      event_map: Array.from({ length: 32 }, (_, i) => ({
        event: "button",
        match: { label: `K${i}`, action: "longPress", note: "x".repeat(160) },
        emit: "setCurrentScene",
        as: { direction: "next" },
      })),
    });
    expect(long.status).toBe(400);
    expect(await long.json()).toMatchObject({ error: "settings_too_large_for_device" });

    const [frame] = await db.select({ settings: frames.settings }).from(frames).where(eq(frames.id, frameId));
    expect(frame!.settings).toMatchObject({ deep_sleep_on_battery: true, rotate: 90 });
    expect((frame!.settings as Record<string, unknown>).event_map).toBeUndefined();
    expect(await commandsOf(frameId)).toEqual([{ error: null, status: "pending", type: "set_settings" }]);
  });

  it("queues what it serves for its next check-in, and answers the rest now", async () => {
    const accountId = await signIn();
    await subscribe(accountId, 1);
    const { frameId } = await activePico(accountId);

    // Served: asked for at the next check-in, a minute or a sleep away.
    expect((await sendEvent(frameId, "render")).status).toBe(200);
    expect((await sendCommand(frameId, "reboot")).status).toBe(200);
    expect((await sendCommand(frameId, "restart_runtime")).status).toBe(200);

    // Not served. A Pico takes no update over the air (its firmware is a file
    // copied onto it), sends its metrics by itself and has no screen to turn
    // off: the routes say so instead of queueing what can only fail.
    const update = await sendCommand(frameId, "notify_update_available");
    expect(update.status).toBe(409);
    expect(await update.json()).toMatchObject({ error: "unsupported_verb" });
    for (const event of ["metrics", "turnOff"]) {
      const refused = await sendEvent(frameId, event);
      expect(refused.status, event).toBe(404);
      expect(await refused.json()).toMatchObject({ error: "unsupported_event" });
    }
    expect((await commandsOf(frameId)).map((row) => [row.type, row.status])).toEqual([
      ["render", "pending"],
      ["reboot", "pending"],
      ["restart_runtime", "pending"],
    ]);
    // No update was begun: the frame's progress is the reboot's, the last
    // thing asked of it.
    const [frame] = await db.select({ deployProgress: frames.deployProgress }).from(frames).where(eq(frames.id, frameId));
    expect(frame!.deployProgress).toMatchObject({ kind: "restart" });

    // Whatever else queues by itself (a schedule saved, a file asked for) is
    // answered the way the board's firmware would, and never waits for it.
    const refused = await enqueueFrameCommand(db, { frameId, payload: { schedule: { events: [] } }, type: "set_schedule" });
    expect(refused).toMatchObject({ error: "unsupported_verb", status: "failed", type: "set_schedule" });
  });
});
