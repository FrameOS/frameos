// The cloud asset surface (cloud/docs/cloud-workspace-gaps.md + the user's
// "make sure we can also access the assets"): GET /assets serves the hub's
// cached listing and queues assets_list; GET /asset serves cached bytes and
// queues asset_get; POST /event/<name> translates the backend's event surface
// onto queue verbs. Wire contract: docs/cloud-frames.md.
import { generateKeyPairSync } from "node:crypto";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { zipSync } from "fflate";
import {
  createDb,
  frameAssetFiles,
  frameCommands,
  frameSceneAssignments,
  frames,
  linkedClients,
  storeScenes,
  storeSceneVersions,
  upsertAccountFromIdentity,
} from "@frameos-cloud/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getFrameAssets } from "../../../app/api/frames/[frameId]/assets/route";
import { GET as getFrameAsset } from "../../../app/api/frames/[frameId]/asset/route";
import { POST as sendCommand } from "../../../app/api/frames/[frameId]/command/route";
import { DELETE as deleteFrame } from "../../../app/api/frames/[frameId]/route";
import {
  enqueueFrameCommand,
  scenePreviewScene,
  scenePreviewsByFrame,
  supersedePendingCommands,
} from "../../lib/frames";
import { DELETE as discardScenePreview } from "../../../app/api/frames/[frameId]/scene-preview/route";
import { POST as postFrameEvent } from "../../../app/api/frames/[frameId]/event/[eventName]/route";
import { POST as uploadFrameAsset } from "../../../app/api/frames/[frameId]/assets/upload/route";
import { POST as mkdirFrameAsset } from "../../../app/api/frames/[frameId]/assets/mkdir/route";
import { POST as deleteFrameAsset } from "../../../app/api/frames/[frameId]/assets/delete/route";
import { POST as renameFrameAsset } from "../../../app/api/frames/[frameId]/assets/rename/route";
import {
  esp32AssetUploadChunkBytes,
  linuxAssetUploadChunkBytes,
  maxAssetUploadBytes,
} from "../../lib/frame-asset-write";
import {
  maxAssetCacheBytesPerFrame,
  maxAssetFileBytes,
  maxAssetFilesPerFrame,
  parseAssetEntries,
  storeFrameAssetFile,
  storeFrameAssetListing,
} from "../../lib/frames";
import { resetRateLimitForTests } from "../../lib/rate-limit";
import { hashSecret } from "../../lib/secrets";
import { createSession, sessionCookieName } from "../../lib/session";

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

function getRequest(path: string) {
  return new NextRequest(new URL(path, baseUrl), { method: "GET" });
}

function postJson(path: string, body: Record<string, unknown>) {
  return new NextRequest(new URL(path, baseUrl), {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", origin: baseUrl },
    method: "POST",
  });
}

const assetsParams = (frameId: string) => ({
  params: Promise.resolve({ frameId }),
});
const eventParams = (frameId: string, eventName: string) => ({
  params: Promise.resolve({ eventName, frameId }),
});

async function signIn() {
  userCounter += 1;
  const providerSubject = `asset-user-${userCounter}`;
  const { accountId } = await upsertAccountFromIdentity(db, {
    displayName: `Asset User ${userCounter}`,
    email: `assets-${userCounter}@example.com`,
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

function rawPublicKeyBase64() {
  const { publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  return Buffer.from(spki.subarray(spki.length - 32)).toString("base64");
}

async function activeFrame(status = "active", connected = true) {
  const accountId = await signIn();
  const [client] = await db
    .insert(linkedClients)
    .values({
      accountId,
      clientKind: "frame",
      providerClientMetadata: { requestedScopes: ["frame:managed"] },
      publicDisplayName: "Asset frame",
      tokenReference: hashSecret(`fc_link_assets_${accountId}`),
    })
    .returning();
  const [frame] = await db
    .insert(frames)
    .values({
      accountId,
      // The listing endpoint only asks a frame that is live on the hub, so
      // the fixture defaults to connected.
      connected,
      linkedClientId: client!.id,
      name: "Asset frame",
      publicKey: rawPublicKeyBase64(),
      status,
    })
    .returning();
  return { accountId, frame: frame! };
}

async function commandsOfType(frameId: string, type: string) {
  return db
    .select()
    .from(frameCommands)
    .where(
      and(eq(frameCommands.frameId, frameId), eq(frameCommands.type, type)),
    )
    .orderBy(frameCommands.createdAt);
}

describe("GET /api/frames/{id}/assets", () => {
  it("queues assets_list on a cold cache and reports refreshing", async () => {
    const { frame } = await activeFrame();
    const response = await getFrameAssets(
      getRequest(`/api/frames/${frame.id}/assets`),
      assetsParams(frame.id),
    );
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.assets).toEqual([]);
    expect(payload.cache).toEqual({ refreshing: true, retry_after: 2 });
    const commands = await commandsOfType(frame.id, "assets_list");
    expect(commands).toHaveLength(1);
    expect(commands[0]!.status).toBe("pending");

    // A second poll rides the outstanding command instead of stacking one.
    await getFrameAssets(
      getRequest(`/api/frames/${frame.id}/assets`),
      assetsParams(frame.id),
    );
    expect(await commandsOfType(frame.id, "assets_list")).toHaveLength(1);
  });

  it("serves the stored listing and refreshes only on request", async () => {
    const { frame } = await activeFrame();
    await storeFrameAssetListing(
      db,
      frame.id,
      [
        { mtime: 1700000000, path: "photos", size: 0, is_dir: true },
        { mtime: 1700000001, path: "photos/cat.jpg", size: 5 },
      ],
      false,
    );
    const response = await getFrameAssets(
      getRequest(`/api/frames/${frame.id}/assets`),
      assetsParams(frame.id),
    );
    const payload = await response.json();
    expect(payload.assets).toHaveLength(2);
    expect(payload.assets[1].path).toBe("photos/cat.jpg");
    expect(payload.cache).toBeUndefined();
    expect(await commandsOfType(frame.id, "assets_list")).toHaveLength(0);

    const refresh = await getFrameAssets(
      getRequest(`/api/frames/${frame.id}/assets?refresh=1`),
      assetsParams(frame.id),
    );
    const refreshed = await refresh.json();
    expect(refreshed.assets).toHaveLength(2);
    expect(refreshed.cache).toEqual({ refreshing: true, retry_after: 2 });
    expect(await commandsOfType(frame.id, "assets_list")).toHaveLength(1);
  });

  it("never queues toward a pending frame", async () => {
    const { frame } = await activeFrame("pending");
    const response = await getFrameAssets(
      getRequest(`/api/frames/${frame.id}/assets`),
      assetsParams(frame.id),
    );
    const payload = await response.json();
    expect(payload.assets).toEqual([]);
    expect(payload.cache).toBeUndefined();
    expect(await commandsOfType(frame.id, "assets_list")).toHaveLength(0);
  });

  it("never queues toward a disconnected frame, and does not report refreshing", async () => {
    // A disconnected frame used to turn the panel into an infinite loop:
    // every poll re-enqueued assets_list (the previous one kept expiring
    // unanswered), every response said refreshing, and the panel refetched
    // every 2 s until the tab closed.
    const { frame } = await activeFrame("active", false);
    const response = await getFrameAssets(
      getRequest(`/api/frames/${frame.id}/assets?refresh=1`),
      assetsParams(frame.id),
    );
    const payload = await response.json();
    expect(payload.assets).toEqual([]);
    expect(payload.cache).toBeUndefined();
    expect(await commandsOfType(frame.id, "assets_list")).toHaveLength(0);
  });
});

describe("GET /api/frames/{id}/asset", () => {
  it("serves cached bytes with the stored content type", async () => {
    const { frame } = await activeFrame();
    await storeFrameAssetFile(db, frame.id, {
      content: Buffer.from("jpeg-bytes"),
      contentType: "image/jpeg",
      path: "photos/cat.jpg",
      thumb: false,
    });
    const response = await getFrameAsset(
      getRequest(
        `/api/frames/${frame.id}/asset?path=photos/cat.jpg&mode=download&filename=cat.jpg`,
      ),
      assetsParams(frame.id),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("content-disposition")).toContain("attachment");
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe(
      "jpeg-bytes",
    );
    // Fresh cache: no fetch queued.
    expect(await commandsOfType(frame.id, "asset_get")).toHaveLength(0);
  });

  it("refreshes a stale copy behind the response only while the frame is connected", async () => {
    const staleUpdatedAt = new Date(Date.now() - 60 * 60 * 1000);
    for (const connected of [true, false]) {
      const { frame } = await activeFrame("active", connected);
      await storeFrameAssetFile(db, frame.id, {
        content: Buffer.from("old-bytes"),
        contentType: "image/jpeg",
        path: "photos/old.jpg",
        thumb: true,
      });
      await db
        .update(frameAssetFiles)
        .set({ updatedAt: staleUpdatedAt })
        .where(eq(frameAssetFiles.frameId, frame.id));
      const response = await getFrameAsset(
        getRequest(`/api/frames/${frame.id}/asset?path=photos/old.jpg&thumb=1`),
        assetsParams(frame.id),
      );
      // The stale bytes serve either way…
      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer()).toString()).toBe(
        "old-bytes",
      );
      // …but only a frame on the socket gets asked for fresh ones. A sleeping
      // battery frame changes nothing on its card, and queueing toward it
      // just parked one asset_get per thumbnail until the wake.
      expect(await commandsOfType(frame.id, "asset_get")).toHaveLength(
        connected ? 1 : 0,
      );
    }
  });

  it("keeps thumb and original cache entries apart", async () => {
    const { frame } = await activeFrame();
    await storeFrameAssetFile(db, frame.id, {
      content: Buffer.from("original"),
      contentType: "image/png",
      path: "a.png",
      thumb: false,
    });
    await storeFrameAssetFile(db, frame.id, {
      content: Buffer.from("thumbnail"),
      contentType: "image/jpeg",
      path: "a.png",
      thumb: true,
    });
    const thumb = await getFrameAsset(
      getRequest(`/api/frames/${frame.id}/asset?path=a.png&thumb=1`),
      assetsParams(frame.id),
    );
    expect(Buffer.from(await thumb.arrayBuffer()).toString()).toBe("thumbnail");
  });

  it("refuses traversal and absolute paths outright", async () => {
    const { frame } = await activeFrame();
    for (const path of [
      "../secrets",
      "a/../../b",
      "",
      "photos\\..\\secrets",
      "photos/cat\u0000.jpg",
    ]) {
      const response = await getFrameAsset(
        getRequest(
          `/api/frames/${frame.id}/asset?path=${encodeURIComponent(path)}`,
        ),
        assetsParams(frame.id),
      );
      expect(response.status).toBe(400);
    }
    expect(await commandsOfType(frame.id, "asset_get")).toHaveLength(0);
  });

  it("answers a cache miss on an offline frame at once, with the fetch queued", async () => {
    // The long poll only makes sense toward a frame on the socket: an
    // offline or sleeping one answers in minutes or hours, and a panel of
    // thumbnails used to pin one 25 s request per <img> for nothing.
    const { frame } = await activeFrame("active", false);
    const started = Date.now();
    const response = await getFrameAsset(
      getRequest(`/api/frames/${frame.id}/asset?path=photos/cat.jpg`),
      assetsParams(frame.id),
    );
    expect(response.status).toBe(503);
    expect((await response.json()).error).toBe("frame_offline");
    expect(response.headers.get("retry-after")).toBe("60");
    expect(Date.now() - started).toBeLessThan(2_000);
    // The device still gets asked on its next session.
    expect(await commandsOfType(frame.id, "asset_get")).toHaveLength(1);

    // A frame that announced a sleep is offline for the same reason.
    const { frame: asleep } = await activeFrame("active", true);
    await db
      .update(frames)
      .set({ nextWakeAt: new Date(Date.now() + 60 * 60 * 1000) })
      .where(eq(frames.id, asleep.id));
    const sleeping = await getFrameAsset(
      getRequest(`/api/frames/${asleep.id}/asset?path=photos/cat.jpg`),
      assetsParams(asleep.id),
    );
    expect(sleeping.status).toBe(503);
  });

  it("surfaces a device refusal instead of waiting out the poll", async () => {
    const { frame } = await activeFrame();
    const pending = getFrameAsset(
      getRequest(`/api/frames/${frame.id}/asset?path=missing.png`),
      assetsParams(frame.id),
    );
    // Simulate the hub acking a device refusal on the queued command.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const [command] = await commandsOfType(frame.id, "asset_get");
      if (command) {
        await db
          .update(frameCommands)
          .set({ error: "not_found", status: "failed" })
          .where(eq(frameCommands.id, command.id));
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const response = await pending;
    expect(response.status).toBe(404);
    const payload = await response.json();
    expect(payload.error).toBe("not_found");
  }, 15_000);
});

describe("POST /api/frames/{id}/event/{event}", () => {
  it("maps uploadScenes onto a checksummed set_scenes push", async () => {
    const { frame } = await activeFrame();
    const scenes = [
      { edges: [], id: "scene1", name: "One", nodes: [] },
      { edges: [], id: "scene2", name: "Two", nodes: [] },
    ];
    const response = await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/uploadScenes`, {
        sceneId: "scene2",
        scenes,
        state: { greeting: "hey" },
      }),
      eventParams(frame.id, "uploadScenes"),
    );
    expect(response.status).toBe(200);
    const commands = await commandsOfType(frame.id, "set_scenes");
    expect(commands).toHaveLength(1);
    const payload = commands[0]!.payload as Record<string, unknown>;
    expect(payload.scenes).toEqual(scenes);
    expect(payload.scene_id).toBe("scene2");
    expect(payload.state).toEqual({ greeting: "hey" });
    expect(payload.checksum).toBe(
      createHash("sha256").update(JSON.stringify(scenes)).digest("hex"),
    );
    // Preview pushes wait for sleeping battery frames like assignment pushes.
    expect(commands[0]!.expiresAt).toBeNull();
    // What the workspace's preview row reads, on the row (it outlives the
    // bundle) and on the frame: the shown scene, named, from the editor.
    expect(payload.preview).toEqual({ name: "Two", scene: scenes[1], scene_id: "scene2", source: "editor" });
    expect((await scenePreviewScene(db, frame.id))?.scene).toEqual(scenes[1]);
    expect((await scenePreviewsByFrame(db, [frame.id])).get(frame.id)).toMatchObject({
      name: "Two",
      scene_id: "scene2",
      source: "editor",
    });

    // A newer push supersedes the older one.
    await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/uploadScenes`, {
        scenes: [scenes[0]],
      }),
      eventParams(frame.id, "uploadScenes"),
    );
    const after = await commandsOfType(frame.id, "set_scenes");
    expect(after).toHaveLength(2);
    expect(after[0]!.status).toBe("expired");
    expect(after[0]!.error).toBe("superseded");
    expect(after[1]!.status).toBe("pending");
    // The superseded row lost its bundle but kept what it previewed; the
    // frame's preview is the newest push's.
    expect((after[0]!.payload as Record<string, unknown>).scenes).toBeUndefined();
    // ...and its kept scene (the "Install" body): only the newest push has one.
    expect((after[0]!.payload as Record<string, unknown>).preview).toEqual({
      name: "Two",
      scene_id: "scene2",
      source: "editor",
    });
    expect((await scenePreviewsByFrame(db, [frame.id])).get(frame.id)?.name).toBe("One");
    expect((await scenePreviewScene(db, frame.id))?.scene).toEqual(scenes[0]);

    // docs/scene-previews.md "A preview rides along": an assignment-shaped
    // push without a preview of its own (the list pushed again, an
    // assignment) carries the preview — the previewed scene joins its bundle
    // so the frame keeps showing the id it holds, and the frame still reports
    // the preview. The route-level callers supersede first, as here.
    const assigned = [{ edges: [], id: "assigned", name: "Assigned", nodes: [] }];
    await supersedePendingCommands(db, frame.id, "set_scenes");
    const carried = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "c1", scenes: assigned },
      type: "set_scenes",
    });
    const carriedPayload = carried!.payload as Record<string, unknown>;
    expect(carriedPayload.scenes).toEqual([...assigned, scenes[0]]);
    expect(carriedPayload.preview).toEqual({
      carried: true,
      name: "One",
      scene: scenes[0],
      scene_id: "scene1",
      source: "editor",
    });
    expect((await scenePreviewsByFrame(db, [frame.id])).get(frame.id)?.name).toBe("One");
    expect((await scenePreviewScene(db, frame.id))?.scene).toEqual(scenes[0]);

    // A push that holds a scene of that id (Install) ends the preview.
    await supersedePendingCommands(db, frame.id, "set_scenes");
    const installed = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "c2", scenes: [...assigned, scenes[0]] },
      type: "set_scenes",
    });
    expect((installed!.payload as Record<string, unknown>).preview).toBeUndefined();
    expect((await scenePreviewsByFrame(db, [frame.id])).get(frame.id)).toBeUndefined();

    // A new preview, then Discard: gone from the frame at once, 404 the
    // second time, and the push after it is bare.
    await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/uploadScenes`, { sceneId: "scene2", scenes: [scenes[1]] }),
      eventParams(frame.id, "uploadScenes"),
    );
    expect((await scenePreviewsByFrame(db, [frame.id])).get(frame.id)?.name).toBe("Two");
    const discardRequest = () =>
      new NextRequest(new URL(`/api/frames/${frame.id}/scene-preview`, baseUrl), {
        headers: { origin: baseUrl },
        method: "DELETE",
      });
    expect((await discardScenePreview(discardRequest(), assetsParams(frame.id))).status).toBe(200);
    expect((await scenePreviewsByFrame(db, [frame.id])).get(frame.id)).toBeUndefined();
    expect(await scenePreviewScene(db, frame.id)).toBeNull();
    expect((await discardScenePreview(discardRequest(), assetsParams(frame.id))).status).toBe(404);
    await supersedePendingCommands(db, frame.id, "set_scenes");
    const bare = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "c3", scenes: assigned },
      type: "set_scenes",
    });
    expect((bare!.payload as Record<string, unknown>).preview).toBeUndefined();
    expect((bare!.payload as Record<string, unknown>).scenes).toEqual(assigned);
  });

  it("refuses shell scenes and scenes that carry Nim on uploadScenes like an assignment would", async () => {
    const { frame } = await activeFrame();
    const shell = await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/uploadScenes`, {
        scenes: [
          {
            edges: [],
            id: "scene1",
            name: "Shelly",
            nodes: [{ data: { keyword: "data/chromiumScreenshot" }, id: "n1", type: "app" }],
          },
        ],
      }),
      eventParams(frame.id, "uploadScenes"),
    );
    expect(shell.status).toBe(422);
    expect(await shell.json()).toMatchObject({
      error: "scene_refused",
      reason: "shell",
    });

    const compiled = await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/uploadScenes`, {
        scenes: [
          {
            edges: [],
            id: "scene1",
            name: "Old Nim",
            nodes: [{ data: { code: 'state{"a"}.getStr' }, id: "c1", type: "code" }],
            settings: { execution: "compiled" },
          },
        ],
      }),
      eventParams(frame.id, "uploadScenes"),
    );
    expect(compiled.status).toBe(422);
    expect(await compiled.json()).toMatchObject({
      error: "scene_refused",
      reason: "compiled",
      scenes: ["Old Nim"],
    });

    const garbage = await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/uploadScenes`, {
        scenes: ["not a scene"],
      }),
      eventParams(frame.id, "uploadScenes"),
    );
    expect(garbage.status).toBe(400);
    expect(await commandsOfType(frame.id, "set_scenes")).toHaveLength(0);
  });

  it("maps setCurrentScene (with state) and render onto their verbs", async () => {
    const { frame } = await activeFrame();
    const activate = await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/setCurrentScene`, {
        sceneId: "uploaded/scene9",
        state: { mood: "calm" },
      }),
      eventParams(frame.id, "setCurrentScene"),
    );
    expect(activate.status).toBe(200);
    const [sceneCommand] = await commandsOfType(frame.id, "set_current_scene");
    expect(sceneCommand!.payload).toEqual({
      scene_id: "uploaded/scene9",
      state: { mood: "calm" },
    });
    expect(sceneCommand!.expiresAt).not.toBeNull();

    const render = await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/render`, {}),
      eventParams(frame.id, "render"),
    );
    expect(render.status).toBe(200);
    expect(await commandsOfType(frame.id, "render")).toHaveLength(1);
  });

  // The workspace lists a cloud frame's scenes by store scene uuid, but the
  // payload set_scenes ships is the pinned version's scenes.json, whose scenes
  // carry their own ids. An E1004 answered "activate scene" with
  // `scenes:select … apply-failed` because the uuid never reached its catalog.
  it("translates a store scene uuid into the deployed runtime scene id", async () => {
    const { accountId, frame } = await activeFrame();
    const [scene] = await db
      .insert(storeScenes)
      .values({
        accountId,
        latestVersion: 1,
        name: "Word clock",
        riskFlags: [],
        slug: "word-clock",
        status: "active",
        visibility: "private",
      })
      .returning();
    const runtimeSceneId = "1e9d05df-30e9-44c2-9a24-6de2b5d3127a";
    const scenesJson = JSON.stringify([
      { edges: [], id: runtimeSceneId, name: "Word clock", nodes: [] },
    ]);
    await db.insert(storeSceneVersions).values({
      content: Buffer.from(
        zipSync({ "scene/scenes.json": new TextEncoder().encode(scenesJson) }),
      ),
      contentType: "application/zip",
      riskFlags: [],
      sceneId: scene!.id,
      sha256: "test",
      sizeBytes: 1000,
      version: 1,
    });
    await db.insert(frameSceneAssignments).values({
      frameId: frame.id,
      position: 0,
      sceneId: scene!.id,
    });
    // The device holds the assigned set (its reported checksum matches);
    // otherwise Activate re-pushes the set instead of selecting — covered in
    // frames.integration.test.ts.
    await db
      .update(frames)
      .set({ assignedChecksum: "deployed", scenesChecksum: "deployed" })
      .where(eq(frames.id, frame.id));

    const activate = await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/setCurrentScene`, {
        sceneId: scene!.id,
      }),
      eventParams(frame.id, "setCurrentScene"),
    );
    expect(activate.status).toBe(200);
    const [sceneCommand] = await commandsOfType(frame.id, "set_current_scene");
    expect(sceneCommand!.payload).toEqual({ scene_id: runtimeSceneId });

    // The generic /command route speaks the same translation: a store uuid
    // forwarded verbatim made the device answer apply-failed while the
    // queue said delivered.
    const viaCommand = await sendCommand(
      postJson(`/api/frames/${frame.id}/command`, {
        scene_id: scene!.id,
        type: "set_current_scene",
      }),
      assetsParams(frame.id),
    );
    expect(viaCommand.status).toBe(200);
    expect(
      (await commandsOfType(frame.id, "set_current_scene")).at(-1)!.payload,
    ).toEqual({ scene_id: runtimeSceneId });

    // A runtime id (what "preview on frame" sends) passes through untouched.
    const direct = await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/setCurrentScene`, {
        sceneId: runtimeSceneId,
      }),
      eventParams(frame.id, "setCurrentScene"),
    );
    expect(direct.status).toBe(200);
    const commands = await commandsOfType(frame.id, "set_current_scene");
    expect(commands.at(-1)!.payload).toEqual({ scene_id: runtimeSceneId });
  });

  it("maps the metrics event to get_metrics", async () => {
    const { frame } = await activeFrame();
    const metrics = await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/metrics`, {}),
      eventParams(frame.id, "metrics"),
    );
    expect(metrics.status).toBe(200);
    expect(await commandsOfType(frame.id, "get_metrics")).toHaveLength(1);
  });

  it("refuses events without a cloud verb, bad payloads and pending frames", async () => {
    const { frame } = await activeFrame();
    const unsupported = await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/toggleDebug`, {}),
      eventParams(frame.id, "toggleDebug"),
    );
    expect(unsupported.status).toBe(404);

    const noScene = await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/setCurrentScene`, {}),
      eventParams(frame.id, "setCurrentScene"),
    );
    expect(noScene.status).toBe(400);

    const emptyScenes = await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/uploadScenes`, { scenes: [] }),
      eventParams(frame.id, "uploadScenes"),
    );
    expect(emptyScenes.status).toBe(400);

    const { frame: pendingFrame } = await activeFrame("pending");
    const refused = await postFrameEvent(
      postJson(`/api/frames/${pendingFrame.id}/event/render`, {}),
      eventParams(pendingFrame.id, "render"),
    );
    expect(refused.status).toBe(409);
  });
});

// A stand-in for the device behind the hub: acks every command of the given
// types as they appear, recording each, until stopped. Lets a route that
// long-polls its own enqueued command run to completion in-process.
function fakeDevice(
  frameId: string,
  answer: (command: typeof frameCommands.$inferSelect) => { ok: boolean; error?: string },
) {
  const seen: (typeof frameCommands.$inferSelect)[] = [];
  let stopped = false;
  // Per TYPE, not overall: the asset routes queue an assets_list refresh
  // after every write, so "pending commands for this frame" briefly includes
  // one that has nothing to do with the upload under test. Counting all of
  // them made "one chunk in flight" fail on a loaded runner whenever that
  // refresh was still unacked as the next chunk went out.
  const state = {
    maxPendingByType: new Map<string, number>(),
    overlaps: new Set<string>(),
  };
  const loop = (async () => {
    while (!stopped) {
      const pending = await db
        .select()
        .from(frameCommands)
        .where(and(eq(frameCommands.frameId, frameId), eq(frameCommands.status, "pending")))
        .orderBy(frameCommands.createdAt);
      if (pending.length > 1) {
        // Kept for the next time this trips on CI and not locally: the
        // failure message then names WHICH commands were in flight together,
        // instead of leaving "expected 2 to be 1" to be re-derived.
        state.overlaps.add(pending.map((command) => command.type).sort().join(" + "));
      }
      const byType = new Map<string, number>();
      for (const command of pending) {
        byType.set(command.type, (byType.get(command.type) ?? 0) + 1);
      }
      for (const [type, count] of byType) {
        state.maxPendingByType.set(
          type,
          Math.max(state.maxPendingByType.get(type) ?? 0, count),
        );
      }
      for (const command of pending) {
        seen.push(command);
        const reply = answer(command);
        await db
          .update(frameCommands)
          .set({
            ackedAt: new Date(),
            error: reply.ok ? null : (reply.error ?? "error"),
            status: reply.ok ? "acked" : "failed",
          })
          .where(eq(frameCommands.id, command.id));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
  return {
    seen,
    /** Every combination of types seen pending together in one poll. */
    get overlaps() {
      return [...state.overlaps];
    },
    /** Most commands of this type seen pending in a single poll. */
    maxPendingOfType(type: string) {
      return state.maxPendingByType.get(type) ?? 0;
    },
    stop: async () => {
      stopped = true;
      await loop;
    },
  };
}

function multipartUpload(frameId: string, filename: string, bytes: Uint8Array<ArrayBuffer>, path = "") {
  const form = new FormData();
  form.append("file", new File([bytes], filename));
  form.append("path", path);
  return new NextRequest(new URL(`/api/frames/${frameId}/assets/upload`, baseUrl), {
    body: form,
    headers: { origin: baseUrl },
    method: "POST",
  });
}

function chunkUpload(
  frameId: string,
  query: Record<string, string>,
  bytes: Uint8Array<ArrayBuffer>,
) {
  const url = new URL(`/api/frames/${frameId}/assets/upload`, baseUrl);
  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, value);
  }
  return new NextRequest(url, {
    body: new Blob([bytes]),
    headers: { "content-type": "application/octet-stream", origin: baseUrl },
    method: "POST",
  });
}

describe("POST /api/frames/{id}/assets/upload", () => {
  it("puts a small file in one asset_put and a big one in acked asset_put_chunk pieces", async () => {
    const { frame } = await activeFrame();
    const device = fakeDevice(frame.id, () => ({ ok: true }));
    try {
      const small = new Uint8Array(1024).fill(7);
      const smallResponse = await uploadFrameAsset(
        multipartUpload(frame.id, "small.bin", small, "photos"),
        assetsParams(frame.id),
      );
      expect(smallResponse.status).toBe(200);
      expect(await smallResponse.json()).toMatchObject({ is_dir: false, path: "photos/small.bin", size: 1024 });

      // Just over the single-frame cap: three 1 MiB chunks, the last one
      // committing to the path, each waited for before the next goes out.
      const big = new Uint8Array(maxAssetUploadBytes + 1);
      for (let index = 0; index < big.length; index += 4096) big[index] = (index / 4096) & 0xff;
      const bigResponse = await uploadFrameAsset(
        multipartUpload(frame.id, "Big Font.ttf", big, "fonts"),
        assetsParams(frame.id),
      );
      expect(bigResponse.status).toBe(200);
      expect(await bigResponse.json()).toMatchObject({ path: "fonts/Big_Font.ttf", size: big.length });
    } finally {
      await device.stop();
    }
    const puts = device.seen.filter((c) => c.type === "asset_put");
    expect(puts).toHaveLength(1);
    expect((puts[0]!.payload as { path: string }).path).toBe("photos/small.bin");
    const chunks = device.seen.filter((c) => c.type === "asset_put_chunk");
    expect(chunks.map((c) => (c.payload as { offset: number }).offset)).toEqual([
      0,
      linuxAssetUploadChunkBytes,
      2 * linuxAssetUploadChunkBytes,
    ]);
    const uploadIds = new Set(chunks.map((c) => (c.payload as { upload_id: string }).upload_id));
    expect(uploadIds.size).toBe(1);
    expect(chunks.slice(0, -1).every((c) => !(c.payload as { complete?: boolean }).complete)).toBe(true);
    expect(chunks.at(-1)!.payload).toMatchObject({ complete: true, path: "fonts/Big_Font.ttf" });
    // The bytes survive the round trip.
    const reassembled = Buffer.concat(
      chunks.map((c) => Buffer.from((c.payload as { data: string }).data, "base64")),
    );
    expect(reassembled.length).toBe(maxAssetUploadBytes + 1);
    expect(reassembled[4096]).toBe(1);
    expect(reassembled[8192]).toBe(2);
    expect(reassembled[linuxAssetUploadChunkBytes + 4096]).toBe((linuxAssetUploadChunkBytes / 4096 + 1) & 0xff);
    // One chunk in flight at a time: the fake device only ever saw one
    // pending asset_put_chunk per poll. Counted per TYPE on purpose — every
    // asset write also queues an assets_list refresh, so the frame legitimately
    // has two unrelated commands in flight now and then.
    expect(
      device.maxPendingOfType("asset_put_chunk"),
      `chunks were pipelined; commands seen together: ${device.overlaps.join(", ") || "none"}`,
    ).toBe(1);
  });

  it("restarts once on chunk_gap and reports firmware that lacks the verb", async () => {
    const { frame } = await activeFrame();
    let gapReported = false;
    const device = fakeDevice(frame.id, (command) => {
      if (command.type !== "asset_put_chunk") return { ok: true };
      const offset = (command.payload as { offset: number }).offset;
      if (offset > 0 && !gapReported) {
        gapReported = true;
        return { ok: false, error: "chunk_gap" };
      }
      return { ok: true };
    });
    try {
      const big = new Uint8Array(maxAssetUploadBytes + 1);
      const response = await uploadFrameAsset(
        multipartUpload(frame.id, "big.bin", big),
        assetsParams(frame.id),
      );
      expect(response.status).toBe(200);
    } finally {
      await device.stop();
    }
    const chunks = device.seen.filter((c) => c.type === "asset_put_chunk");
    const uploadIds = [...new Set(chunks.map((c) => (c.payload as { upload_id: string }).upload_id))];
    // First attempt: offsets 0, 1 MiB (gap). Second attempt under a fresh id: 0, 1 MiB, 2 MiB.
    expect(uploadIds).toHaveLength(2);
    expect(chunks.map((c) => (c.payload as { offset: number }).offset)).toEqual([
      0,
      linuxAssetUploadChunkBytes,
      0,
      linuxAssetUploadChunkBytes,
      2 * linuxAssetUploadChunkBytes,
    ]);

    const older = await activeFrame();
    const olderDevice = fakeDevice(older.frame.id, (command) =>
      command.type === "asset_put_chunk" ? { ok: false, error: "unknown_verb" } : { ok: true },
    );
    try {
      const response = await uploadFrameAsset(
        multipartUpload(older.frame.id, "big.bin", new Uint8Array(maxAssetUploadBytes + 1)),
        assetsParams(older.frame.id),
      );
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe("chunked_upload_unsupported");
    } finally {
      await olderDevice.stop();
    }
  });

  it("speaks the SPA's per-request chunk protocol, one asset_put_chunk per request", async () => {
    const { frame } = await activeFrame();
    const device = fakeDevice(frame.id, () => ({ ok: true }));
    try {
      const first = await uploadFrameAsset(
        chunkUpload(
          frame.id,
          { upload_id: "abc_DEF-123", filename: "clip.mp4", path: "videos", offset: "0", complete: "0" },
          new Uint8Array(3000),
        ),
        assetsParams(frame.id),
      );
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ pending: true, received: 3000 });
      const last = await uploadFrameAsset(
        chunkUpload(
          frame.id,
          { upload_id: "abc_DEF-123", filename: "clip.mp4", path: "videos", offset: "3000", complete: "1" },
          new Uint8Array(500),
        ),
        assetsParams(frame.id),
      );
      expect(last.status).toBe(200);
      expect(await last.json()).toMatchObject({ path: "videos/clip.mp4", size: 3500, is_dir: false });
    } finally {
      await device.stop();
    }
    const chunks = device.seen.filter((c) => c.type === "asset_put_chunk");
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.payload).toMatchObject({ upload_id: "abc_DEF-123", offset: 0 });
    expect((chunks[0]!.payload as { complete?: boolean }).complete).toBeUndefined();
    expect(chunks[1]!.payload).toMatchObject({
      upload_id: "abc_DEF-123",
      offset: 3000,
      complete: true,
      path: "videos/clip.mp4",
    });

    // Bad envelopes never reach the device.
    for (const [query, error, status] of [
      [{ upload_id: "../x", filename: "a", offset: "0" }, "invalid_upload_id", 400],
      [{ upload_id: "ok", filename: "a", offset: "-1" }, "invalid_offset", 400],
      [{ upload_id: "ok", filename: "a", offset: "0", path: ".thumbs" }, "invalid_path", 400],
    ] as const) {
      const response = await uploadFrameAsset(
        chunkUpload(frame.id, query as Record<string, string>, new Uint8Array(10)),
        assetsParams(frame.id),
      );
      expect(response.status).toBe(status);
      expect(((await response.json()) as { error: string }).error).toBe(error);
    }
    // A chunk bigger than one device frame is refused with the cap.
    const oversized = await uploadFrameAsset(
      chunkUpload(frame.id, { upload_id: "ok", filename: "a", offset: "0" }, new Uint8Array(linuxAssetUploadChunkBytes + 1)),
      assetsParams(frame.id),
    );
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({ error: "chunk_too_large", max_bytes: linuxAssetUploadChunkBytes });
    expect(device.seen.filter((c) => c.type === "asset_put_chunk")).toHaveLength(2);
  });

  it("waits on a chunk a timed-out request left queued instead of sending it again", async () => {
    // The request that gave up (frame_unreachable after the ack wait) left
    // its command queued; the browser's retry of the same chunk must not
    // queue a second copy of it.
    const { frame } = await activeFrame();
    const queued = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { upload_id: "slow_link", offset: 0, data: Buffer.from("abc").toString("base64") },
      type: "asset_put_chunk",
    });
    const device = fakeDevice(frame.id, () => ({ ok: true }));
    try {
      const retry = await uploadFrameAsset(
        chunkUpload(
          frame.id,
          { upload_id: "slow_link", filename: "p.jpg", offset: "0", complete: "0" },
          new Uint8Array([97, 98, 99]),
        ),
        assetsParams(frame.id),
      );
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ pending: true, received: 3 });
      const chunks = device.seen.filter((c) => c.type === "asset_put_chunk");
      expect(chunks.map((c) => c.id)).toEqual([queued!.id]);

      // The last chunk landed after its request gave up: the part is the
      // file now, so a second copy would come back chunk_gap and restart the
      // whole upload. Its retry is answered from the acked command.
      const last = await uploadFrameAsset(
        chunkUpload(
          frame.id,
          { upload_id: "slow_link", filename: "p.jpg", offset: "3", complete: "1" },
          new Uint8Array([100]),
        ),
        assetsParams(frame.id),
      );
      expect(last.status).toBe(200);
      const again = await uploadFrameAsset(
        chunkUpload(
          frame.id,
          { upload_id: "slow_link", filename: "p.jpg", offset: "3", complete: "1" },
          new Uint8Array([100]),
        ),
        assetsParams(frame.id),
      );
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ path: "p.jpg", size: 4, is_dir: false });
    } finally {
      await device.stop();
    }
    const chunks = device.seen.filter((c) => c.type === "asset_put_chunk");
    expect(chunks.map((c) => (c.payload as { offset: number }).offset)).toEqual([0, 3]);
  });

  it("sends a chunk again when its earlier copy was refused", async () => {
    const { frame } = await activeFrame();
    let refuse = true;
    const device = fakeDevice(frame.id, (command) => {
      if (command.type !== "asset_put_chunk" || !refuse) return { ok: true };
      refuse = false;
      return { ok: false, error: "write_failed" };
    });
    try {
      const request = () =>
        uploadFrameAsset(
          chunkUpload(
            frame.id,
            { upload_id: "flaky_card", filename: "p.jpg", offset: "0", complete: "0" },
            new Uint8Array(10),
          ),
          assetsParams(frame.id),
        );
      expect((await request()).status).toBe(400);
      expect((await request()).status).toBe(200);
    } finally {
      await device.stop();
    }
    expect(device.seen.filter((c) => c.type === "asset_put_chunk")).toHaveLength(2);
  });

  it("caps an esp32 frame's chunks at what one of its WS frames can carry", async () => {
    const { frame } = await activeFrame();
    await db.update(frames).set({ hardware: { platform: "esp32-s3" } }).where(eq(frames.id, frame.id));
    const response = await uploadFrameAsset(
      chunkUpload(frame.id, { upload_id: "ok", filename: "a", offset: "0" }, new Uint8Array(esp32AssetUploadChunkBytes + 1)),
      assetsParams(frame.id),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ max_bytes: esp32AssetUploadChunkBytes });
    // 409 on chunk_gap is what tells the SPA to restart the file.
    const device = fakeDevice(frame.id, () => ({ ok: false, error: "chunk_gap" }));
    try {
      const gap = await uploadFrameAsset(
        chunkUpload(frame.id, { upload_id: "ok", filename: "a", offset: "4096" }, new Uint8Array(10)),
        assetsParams(frame.id),
      );
      expect(gap.status).toBe(409);
    } finally {
      await device.stop();
    }
  });
});

describe("DELETE /api/frames/{id}", () => {
  it("revokes the link, drops the row and cascades the caches", async () => {
    const { frame } = await activeFrame();
    await storeFrameAssetListing(
      db,
      frame.id,
      [{ mtime: 1, path: "a.png", size: 5 }],
      false,
    );
    await storeFrameAssetFile(db, frame.id, {
      content: Buffer.from("bytes"),
      contentType: "image/png",
      path: "a.png",
      thumb: false,
    });
    await postFrameEvent(
      postJson(`/api/frames/${frame.id}/event/render`, {}),
      eventParams(frame.id, "render"),
    );

    const request = new NextRequest(
      new URL(`/api/frames/${frame.id}`, baseUrl),
      { headers: { origin: baseUrl }, method: "DELETE" },
    );
    const response = await deleteFrame(request, assetsParams(frame.id));
    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe("deleted");

    expect(
      await db.select().from(frames).where(eq(frames.id, frame.id)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(frameAssetFiles)
        .where(eq(frameAssetFiles.frameId, frame.id)),
    ).toHaveLength(0);
    expect(await commandsOfType(frame.id, "render")).toHaveLength(0);
    // The link is dead: the device's next connect gets 401 and demotes.
    const [client] = await db
      .select()
      .from(linkedClients)
      .where(eq(linkedClients.id, frame.linkedClientId));
    expect(client?.revokedAt).not.toBeNull();

    // Deleting again is an honest 404, not an error.
    const again = await deleteFrame(
      new NextRequest(new URL(`/api/frames/${frame.id}`, baseUrl), {
        headers: { origin: baseUrl },
        method: "DELETE",
      }),
      assetsParams(frame.id),
    );
    expect(again.status).toBe(404);
  });
});

describe("asset storage helpers", () => {
  it("parseAssetEntries keeps only sane wire-contract entries", () => {
    expect(
      parseAssetEntries([
        { mtime: 1, path: "ok.png", size: 10 },
        { is_dir: true, mtime: 2, path: "dir", size: 0 },
        { mtime: 3, path: "/absolute.png", size: 1 },
        { mtime: 4, path: "sneaky/../../etc", size: 1 },
        { mtime: 5, path: "", size: 1 },
        { extra: "dropped", mtime: 6, path: "clean.png", size: 2 },
        "garbage",
        null,
      ]),
    ).toEqual([
      { mtime: 1, path: "ok.png", size: 10 },
      { is_dir: true, mtime: 2, path: "dir", size: 0 },
      { mtime: 6, path: "clean.png", size: 2 },
    ]);
    expect(parseAssetEntries("nonsense")).toEqual([]);
  });

  it("storeFrameAssetFile prunes the per-frame cache LRU-style", async () => {
    const { frame } = await activeFrame();
    for (let index = 0; index < maxAssetFilesPerFrame + 5; index += 1) {
      await storeFrameAssetFile(db, frame.id, {
        content: Buffer.from(`file-${index}`),
        contentType: "text/plain",
        path: `file-${index}.txt`,
        thumb: false,
      });
    }
    const rows = await db
      .select({ path: frameAssetFiles.path })
      .from(frameAssetFiles)
      .where(eq(frameAssetFiles.frameId, frame.id));
    expect(rows).toHaveLength(maxAssetFilesPerFrame);
    // The oldest writes are the ones evicted.
    expect(rows.some((row) => row.path === "file-0.txt")).toBe(false);
    expect(rows.some((row) => row.path === "file-4.txt")).toBe(false);
    expect(rows.some((row) => row.path === "file-5.txt")).toBe(true);
  });

  it("storeFrameAssetFile evicts by bytes as well as count", async () => {
    const { frame } = await activeFrame();
    // Exactly the per-file ceiling: three fill the byte cap, the fourth must
    // evict the oldest.
    const big = Buffer.alloc(maxAssetFileBytes, 7);
    expect(maxAssetCacheBytesPerFrame).toBe(3 * maxAssetFileBytes);
    for (let index = 0; index < 4; index += 1) {
      await storeFrameAssetFile(db, frame.id, {
        content: big,
        contentType: "application/octet-stream",
        path: `big-${index}.bin`,
        thumb: false,
      });
    }
    const rows = await db
      .select({ path: frameAssetFiles.path })
      .from(frameAssetFiles)
      .where(eq(frameAssetFiles.frameId, frame.id));
    expect(rows).toHaveLength(3);
    expect(rows.some((row) => row.path === "big-0.bin")).toBe(false);
  });

  it("storeFrameAssetListing refuses oversized listings", async () => {
    const { frame } = await activeFrame();
    const entries = Array.from({ length: 3000 }, (_, index) => ({
      mtime: index,
      path: `${"x".repeat(120)}/${index}.png`,
      size: index,
    }));
    expect(await storeFrameAssetListing(db, frame.id, entries, false)).toBe(
      false,
    );
    expect(
      await storeFrameAssetListing(
        db,
        frame.id,
        entries.slice(0, 10),
        true,
      ),
    ).toBe(true);
  });
});

// docs/cloud-frames.md "Asset storages": an ESP32 has its assets folder and
// its internal flash storage, and every asset verb names which with an
// optional `storage`. A frame that does not know the field acts on its
// assets folder whatever it is told, so the cloud names `internal` only to
// a frame whose newest listing reported it.
describe("asset storages", () => {
  const bothStorages = [
    { id: "assets", name: "TF card" },
    { id: "internal", name: "Internal storage" },
  ];

  function formPost(frameId: string, verb: string, fields: Record<string, string>, storage?: string) {
    const url = new URL(`/api/frames/${frameId}/assets/${verb}`, baseUrl);
    if (storage !== undefined) {
      url.searchParams.set("storage", storage);
    }
    return new NextRequest(url, {
      body: new URLSearchParams(fields).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded", origin: baseUrl },
      method: "POST",
    });
  }

  function multipartTo(frameId: string, storage: string, filename: string, bytes: Uint8Array<ArrayBuffer>) {
    const form = new FormData();
    form.append("file", new File([bytes], filename));
    form.append("path", "");
    return new NextRequest(new URL(`/api/frames/${frameId}/assets/upload?storage=${storage}`, baseUrl), {
      body: form,
      headers: { origin: baseUrl },
      method: "POST",
    });
  }

  async function esp32WithInternal() {
    const { frame } = await activeFrame();
    await db.update(frames).set({ hardware: { platform: "esp32-s3" } }).where(eq(frames.id, frame.id));
    await storeFrameAssetListing(db, frame.id, [{ mtime: 1, path: "card.png", size: 3 }], false, {
      storage: "assets",
      storages: bothStorages,
    });
    await storeFrameAssetListing(db, frame.id, [{ mtime: 2, path: "flash.txt", size: 4 }], false, {
      storage: "internal",
      storages: bothStorages,
    });
    return frame;
  }

  it("answers the default storage alone for a frame that never reported any, and asks it without the field", async () => {
    const { frame } = await activeFrame();
    const response = await getFrameAssets(getRequest(`/api/frames/${frame.id}/assets`), assetsParams(frame.id));
    expect(await response.json()).toMatchObject({
      assets: [],
      storage: "assets",
      storages: [{ id: "assets", name: "Internal storage" }],
    });
    const [listing] = await commandsOfType(frame.id, "assets_list");
    // Byte-identical to what a Linux frame and older firmware always got.
    expect(listing!.payload).toBeNull();

    // A listing that came without `storages` (a Linux frame) stays that.
    await storeFrameAssetListing(db, frame.id, [{ mtime: 1, path: "a.png", size: 1 }], false);
    const listed = await (
      await getFrameAssets(getRequest(`/api/frames/${frame.id}/assets`), assetsParams(frame.id))
    ).json();
    expect(listed.storages).toEqual([{ id: "assets", name: "Internal storage" }]);
  });

  it("keeps one listing per storage and lists what the frame reported", async () => {
    const frame = await esp32WithInternal();
    const card = await (
      await getFrameAssets(getRequest(`/api/frames/${frame.id}/assets`), assetsParams(frame.id))
    ).json();
    expect(card).toMatchObject({ storage: "assets", storages: bothStorages });
    expect(card.assets.map((entry: { path: string }) => entry.path)).toEqual(["card.png"]);
    const flash = await (
      await getFrameAssets(getRequest(`/api/frames/${frame.id}/assets?storage=internal`), assetsParams(frame.id))
    ).json();
    expect(flash).toMatchObject({ storage: "internal", storages: bothStorages });
    expect(flash.assets.map((entry: { path: string }) => entry.path)).toEqual(["flash.txt"]);
    expect(flash.cache).toBeUndefined();
  });

  it("refreshes one storage without superseding or riding the other's listing", async () => {
    const frame = await esp32WithInternal();
    await getFrameAssets(getRequest(`/api/frames/${frame.id}/assets?refresh=1`), assetsParams(frame.id));
    const internal = await (
      await getFrameAssets(
        getRequest(`/api/frames/${frame.id}/assets?storage=internal&refresh=1`),
        assetsParams(frame.id),
      )
    ).json();
    expect(internal.cache).toEqual({ refreshing: true, retry_after: 2 });
    const listings = await commandsOfType(frame.id, "assets_list");
    expect(listings.map((command) => [command.status, command.payload])).toEqual([
      ["pending", null],
      ["pending", { storage: "internal" }],
    ]);
    // A second poll of either rides its own outstanding command.
    await getFrameAssets(getRequest(`/api/frames/${frame.id}/assets?storage=internal&refresh=1`), assetsParams(frame.id));
    expect(await commandsOfType(frame.id, "assets_list")).toHaveLength(2);
  });

  it("refuses an unknown id, and internal toward a frame that never reported it, before queueing anything", async () => {
    const { frame } = await activeFrame();
    // A Linux frame's listing: no storages.
    await storeFrameAssetListing(db, frame.id, [], false);
    const unknown = await getFrameAssets(
      getRequest(`/api/frames/${frame.id}/assets?storage=sdcard&refresh=1`),
      assetsParams(frame.id),
    );
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ error: "invalid_storage" });
    for (const response of [
      await getFrameAssets(
        getRequest(`/api/frames/${frame.id}/assets?storage=internal&refresh=1`),
        assetsParams(frame.id),
      ),
      await getFrameAsset(getRequest(`/api/frames/${frame.id}/asset?path=a.png&storage=internal`), assetsParams(frame.id)),
      await uploadFrameAsset(multipartTo(frame.id, "internal", "a.txt", new Uint8Array(4)), assetsParams(frame.id)),
      await mkdirFrameAsset(formPost(frame.id, "mkdir", { path: "dir" }, "internal"), assetsParams(frame.id)),
      await deleteFrameAsset(formPost(frame.id, "delete", { path: "a.png" }, "internal"), assetsParams(frame.id)),
      await renameFrameAsset(formPost(frame.id, "rename", { dst: "b", src: "a" }, "internal"), assetsParams(frame.id)),
    ]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "storage_unavailable" });
    }
    const queued = await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame.id));
    expect(queued).toEqual([]);

    // Nor once the frame stops reporting it (a card swapped, firmware rolled
    // back): the newest listing is what the cloud believes.
    const esp32 = await esp32WithInternal();
    await storeFrameAssetListing(db, esp32.id, [], false);
    const stale = await getFrameAssets(
      getRequest(`/api/frames/${esp32.id}/assets?storage=internal`),
      assetsParams(esp32.id),
    );
    expect(stale.status).toBe(400);
  });

  it("puts every write on the storage asked for, and refreshes that storage's listing", async () => {
    const frame = await esp32WithInternal();
    const device = fakeDevice(frame.id, () => ({ ok: true }));
    try {
      expect(
        (await uploadFrameAsset(multipartTo(frame.id, "internal", "notes.txt", new Uint8Array(8)), assetsParams(frame.id)))
          .status,
      ).toBe(200);
      expect(
        (await mkdirFrameAsset(formPost(frame.id, "mkdir", { path: "dir" }, "internal"), assetsParams(frame.id))).status,
      ).toBe(200);
      expect(
        (await renameFrameAsset(formPost(frame.id, "rename", { dst: "dir/notes.txt", src: "notes.txt" }, "internal"), assetsParams(frame.id)))
          .status,
      ).toBe(200);
      expect(
        (await deleteFrameAsset(formPost(frame.id, "delete", { path: "dir" }, "internal"), assetsParams(frame.id))).status,
      ).toBe(200);
      // And the default, as always: no field.
      expect(
        (await mkdirFrameAsset(formPost(frame.id, "mkdir", { path: "card-dir" }), assetsParams(frame.id))).status,
      ).toBe(200);
    } finally {
      await device.stop();
    }
    const writes = device.seen.filter((command) => command.type !== "assets_list");
    expect(writes.map((command) => [command.type, (command.payload as { storage?: string }).storage])).toEqual([
      ["asset_put", "internal"],
      ["asset_mkdir", "internal"],
      ["asset_rename", "internal"],
      ["asset_delete", "internal"],
      ["asset_mkdir", undefined],
    ]);
    // From the table, not from what the fake device happened to see: a
    // refresh can be superseded by the next one before it is polled, and
    // the last one is queued after its write's ack.
    const refreshes = await commandsOfType(frame.id, "assets_list");
    expect(refreshes.map((command) => command.payload)).toEqual([
      { storage: "internal" },
      { storage: "internal" },
      { storage: "internal" },
      { storage: "internal" },
      null,
    ]);
  });

  it("caches fetched bytes per storage, and invalidates only the written one", async () => {
    const frame = await esp32WithInternal();
    await storeFrameAssetFile(db, frame.id, {
      content: Buffer.from("card-bytes"),
      contentType: "application/octet-stream",
      path: "same.txt",
      thumb: false,
    });
    await storeFrameAssetFile(db, frame.id, {
      content: Buffer.from("flash-bytes"),
      contentType: "application/octet-stream",
      path: "same.txt",
      storage: "internal",
      thumb: false,
    });
    const card = await getFrameAsset(getRequest(`/api/frames/${frame.id}/asset?path=same.txt`), assetsParams(frame.id));
    expect(Buffer.from(await card.arrayBuffer()).toString()).toBe("card-bytes");
    const flash = await getFrameAsset(
      getRequest(`/api/frames/${frame.id}/asset?path=same.txt&storage=internal`),
      assetsParams(frame.id),
    );
    expect(Buffer.from(await flash.arrayBuffer()).toString()).toBe("flash-bytes");

    // A miss on internal asks the device for that storage's file.
    await db.update(frames).set({ connected: false }).where(eq(frames.id, frame.id));
    const miss = await getFrameAsset(
      getRequest(`/api/frames/${frame.id}/asset?path=other.txt&storage=internal`),
      assetsParams(frame.id),
    );
    expect(miss.status).toBe(503);
    const [get] = await commandsOfType(frame.id, "asset_get");
    expect(get!.payload).toEqual({ path: "other.txt", storage: "internal" });

    // Deleting internal's same.txt drops its cached bytes, not the card's.
    const device = fakeDevice(frame.id, () => ({ ok: true }));
    try {
      expect(
        (await deleteFrameAsset(formPost(frame.id, "delete", { path: "same.txt" }, "internal"), assetsParams(frame.id)))
          .status,
      ).toBe(200);
    } finally {
      await device.stop();
    }
    const rows = await db
      .select({ path: frameAssetFiles.path, storage: frameAssetFiles.storage })
      .from(frameAssetFiles)
      .where(eq(frameAssetFiles.frameId, frame.id));
    expect(rows).toEqual([{ path: "same.txt", storage: "assets" }]);
  });
});
