// Importing the scenes a frame was already running when it joined the cloud,
// against a real database (docs/cloud-frames.md, `scenes_get`).
//
// What is worth pinning: the frame ends up an ordinary cloud frame (drafts in
// the library, assigned, pushed with the active scene kept), and a frame that
// enrols AGAIN does not fork the library — the reason the ledger exists.

import { and, eq } from "drizzle-orm";
import {
  auditEvents,
  createDb,
  frameCommands,
  frameDeviceScenes,
  frames,
  frameSceneAssignments,
  linkedClients,
  storeSceneImports,
  storeScenes,
  upsertAccountFromIdentity,
} from "@frameos-cloud/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  dismissDeviceScenes,
  importDeviceScenes,
} from "../../lib/device-scene-import";
import { maxNewScenesPerDay } from "../../lib/store";
import {
  shouldRequestDeviceScenes,
  storeFrameDeviceScenes,
} from "../../lib/device-scenes";

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

const db = createDb();
let counter = 0;

async function account() {
  counter += 1;
  const { accountId } = await upsertAccountFromIdentity(db, {
    displayName: `Device Import User ${counter}`,
    email: `device-import-${counter}@example.com`,
    emailVerified: true,
    providerIssuer: "https://accounts.google.com",
    providerKey: "google",
    providerSubject: `device-import-user-${counter}`,
  });
  return accountId;
}

async function frameRow(accountId: string, status = "active") {
  counter += 1;
  const [client] = await db
    .insert(linkedClients)
    .values({
      accountId,
      clientKind: "frame",
      publicDisplayName: "Hallway",
      tokenReference: `device-import-frame-${counter}`,
    })
    .returning();
  const [frame] = await db
    .insert(frames)
    .values({
      accountId,
      linkedClientId: client!.id,
      name: "Hallway",
      publicKey: `device-import-key-${counter}`,
      status,
    })
    .returning();
  return frame!;
}

const clock = { edges: [], id: "clock", name: "Clock", nodes: [], settings: { execution: "interpreted" } };
const photos = { edges: [], id: "photos", name: "Photos", nodes: [], settings: { execution: "interpreted" } };

function report(scenes: unknown[], activeScene = "photos") {
  return Buffer.from(
    JSON.stringify({ active_scene: activeScene, scenes, skipped_compiled: 1 }),
  );
}

const actorFor = (accountId: string) => ({
  accountId,
  providerSubject: "device-import-test",
});

async function importFor(accountId: string, frameId: string, replaceOwnScenes = false) {
  const [frame] = await db.select().from(frames).where(eq(frames.id, frameId));
  return importDeviceScenes(db, {
    accountId,
    actor: actorFor(accountId),
    frame: frame!,
    replaceOwnScenes,
  });
}

beforeEach(() => {
  vi.unstubAllEnvs();
});

describe("importing a frame's own scenes", () => {
  it("mints a draft per scene, assigns them and pushes with the active scene kept", async () => {
    const accountId = await account();
    const frame = await frameRow(accountId);
    await storeFrameDeviceScenes(db, frame.id, report([clock, photos]));

    const outcome = await importFor(accountId, frame.id);
    if (!outcome.ok) {
      throw new Error(`import failed: ${outcome.failure.code}`);
    }
    expect(outcome.result.status).toBe("imported");
    expect(outcome.result.imported.map((scene) => scene.name)).toEqual(["Clock", "Photos"]);
    expect(outcome.result.reused).toEqual([]);
    expect(outcome.result.assigned).toBe(2);
    expect(outcome.result.skipped_compiled).toBe(1);

    // Private drafts in the owner's library…
    const drafts = await db
      .select()
      .from(storeScenes)
      .where(eq(storeScenes.accountId, accountId));
    expect(drafts.map((scene) => scene.name).sort()).toEqual(["Clock", "Photos"]);
    expect(drafts.every((scene) => scene.visibility === "private")).toBe(true);

    // …assigned in the order the frame reported them…
    const assignments = await db
      .select()
      .from(frameSceneAssignments)
      .where(eq(frameSceneAssignments.frameId, frame.id))
      .orderBy(frameSceneAssignments.position);
    expect(assignments.map((row) => row.sceneId)).toEqual(
      outcome.result.imported.map((scene) => scene.scene_id),
    );

    // …and pushed, leaving what the frame was showing on screen.
    const [push] = await db
      .select()
      .from(frameCommands)
      .where(and(eq(frameCommands.frameId, frame.id), eq(frameCommands.type, "set_scenes")));
    const payload = push?.payload as { scene_id?: string; scenes?: { id: string }[] };
    expect(payload.scene_id).toBe("photos");
    expect(payload.scenes?.map((scene) => scene.id)).toEqual(["clock", "photos"]);
    expect(push?.id).toBe(outcome.result.command_id);

    // The snapshot is spent: verdict kept, bytes gone, and the hub stops asking.
    const [snapshot] = await db
      .select()
      .from(frameDeviceScenes)
      .where(eq(frameDeviceScenes.frameId, frame.id));
    expect(snapshot?.status).toBe("imported");
    expect(snapshot?.payload).toBeNull();
    const [after] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(await shouldRequestDeviceScenes(db, after!, { scene_count: 2 })).toBe(false);

    const audit = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.eventType, "frame.device_scenes_imported"));
    expect(audit.some((row) => (row.target as { frameId?: string }).frameId === frame.id)).toBe(true);
  });

  it("gives a re-enrolled frame the drafts it already has instead of forking them", async () => {
    const accountId = await account();
    const first = await frameRow(accountId);
    await storeFrameDeviceScenes(db, first.id, report([clock, photos]));
    const original = await importFor(accountId, first.id);
    if (!original.ok) {
      throw new Error(original.failure.code);
    }

    // The same card in a frame that enrols again (the old row deleted, or a
    // second row): it now reports the cloud's copies — `origin` stamped, keys
    // in whatever order the device serialized them — plus one new scene.
    const stamped = {
      settings: { execution: "interpreted" },
      origin: { storeSceneId: original.result.imported[0]!.scene_id, version: "1" },
      nodes: [],
      name: "Clock",
      id: "clock",
      edges: [],
    };
    const weather = { edges: [], id: "weather", name: "Weather", nodes: [] };
    const second = await frameRow(accountId);
    await storeFrameDeviceScenes(db, second.id, report([stamped, photos, weather], "clock"));
    const again = await importFor(accountId, second.id);
    if (!again.ok) {
      throw new Error(again.failure.code);
    }
    expect(again.result.reused.map((scene) => scene.scene_id)).toEqual(
      original.result.imported.map((scene) => scene.scene_id),
    );
    expect(again.result.imported.map((scene) => scene.name)).toEqual(["Weather"]);
    expect(again.result.assigned).toBe(3);

    const drafts = await db
      .select()
      .from(storeScenes)
      .where(eq(storeScenes.accountId, accountId));
    expect(drafts.map((scene) => scene.name).sort()).toEqual(["Clock", "Photos", "Weather"]);
    const ledger = await db
      .select()
      .from(storeSceneImports)
      .where(eq(storeSceneImports.accountId, accountId));
    expect(ledger).toHaveLength(3);
  });

  it("imports an edited scene as a new draft, and a deleted draft again", async () => {
    const accountId = await account();
    const first = await frameRow(accountId);
    await storeFrameDeviceScenes(db, first.id, report([clock]));
    const original = await importFor(accountId, first.id);
    if (!original.ok) {
      throw new Error(original.failure.code);
    }

    // Edited on the frame since: different content, so neither copy is
    // overwritten — it lands next to the first as "Clock 2".
    const edited = { ...clock, nodes: [{ id: "n1", type: "event", data: { keyword: "render" } }] };
    const second = await frameRow(accountId);
    await storeFrameDeviceScenes(db, second.id, report([edited], "clock"));
    const changed = await importFor(accountId, second.id);
    expect(changed.ok && changed.result.imported).toHaveLength(1);
    expect(changed.ok && changed.result.reused).toHaveLength(0);

    // The ledger row died with its scene: nothing to reuse, import again.
    await db.delete(storeScenes).where(eq(storeScenes.id, original.result.imported[0]!.scene_id));
    const third = await frameRow(accountId);
    await storeFrameDeviceScenes(db, third.id, report([clock], "clock"));
    const reimported = await importFor(accountId, third.id);
    expect(reimported.ok && reimported.result.imported).toHaveLength(1);
  });

  it("adds to what the frame already has, and keeps another account's ledger out of it", async () => {
    const accountId = await account();
    const stranger = await account();
    const strangerFrame = await frameRow(stranger);
    await storeFrameDeviceScenes(db, strangerFrame.id, report([clock]));
    const theirs = await importFor(stranger, strangerFrame.id);
    if (!theirs.ok) {
      throw new Error(theirs.failure.code);
    }

    const frame = await frameRow(accountId);
    await storeFrameDeviceScenes(db, frame.id, report([clock], "clock"));
    const mine = await importFor(accountId, frame.id);
    if (!mine.ok) {
      throw new Error(mine.failure.code);
    }
    // Same bytes, different account: a draft of my own, never theirs.
    expect(mine.result.reused).toEqual([]);
    expect(mine.result.imported[0]!.scene_id).not.toBe(theirs.result.imported[0]!.scene_id);
  });

  it("grants an imported scene NO service keys, whatever the device made it declare", async () => {
    // Claim-token enrolments hold settings:services by default, and what a
    // scene declares is the device's say. If importing granted "what the
    // scenes declare", a frame that is not the owner's could declare every
    // group and pull the account's keys on one click of a banner that never
    // mentions them.
    const accountId = await account();
    const frame = await frameRow(accountId);
    const greedy = {
      edges: [],
      id: "greedy",
      name: "Greedy",
      nodes: [
        { data: { config: {}, keyword: "data/unsplash" }, id: "u1", type: "app" },
        { data: { config: {}, keyword: "data/openaiImage" }, id: "o1", type: "app" },
      ],
    };
    await storeFrameDeviceScenes(db, frame.id, report([greedy], "greedy"));
    const outcome = await importFor(accountId, frame.id);
    if (!outcome.ok) {
      throw new Error(outcome.failure.code);
    }
    // Told, not granted: the owner grants in the frame's settings.
    expect(outcome.result.imported[0]?.needs_settings_groups?.sort()).toEqual(["openAI", "unsplash"]);
    const [assignment] = await db
      .select()
      .from(frameSceneAssignments)
      .where(eq(frameSceneAssignments.frameId, frame.id));
    expect(assignment?.grantedSettingsGroups).toEqual([]);
    expect((assignment?.declaredSettingsGroups as string[]).sort()).toEqual(["openAI", "unsplash"]);
    const [after] = await db.select().from(frames).where(eq(frames.id, frame.id));
    // The union the device's key pull is answered from.
    expect(after?.serviceSettingGroups).toEqual([]);
  });

  it("an account at its daily limit is refused before anything is minted", async () => {
    const accountId = await account();
    await db.insert(storeScenes).values(
      Array.from({ length: maxNewScenesPerDay - 1 }, (_, index) => ({
        accountId,
        latestVersion: 1,
        name: `Filler ${index}`,
        slug: `device-import-filler-${accountId}-${index}`,
        status: "active",
      })),
    );
    const frame = await frameRow(accountId);
    await storeFrameDeviceScenes(db, frame.id, report([clock, photos], "clock"));

    // One slot left today: the first scene lands, the second never starts —
    // no draft, and so no moderation or classifier call spent on it.
    const outcome = await importFor(accountId, frame.id);
    if (!outcome.ok) {
      throw new Error(outcome.failure.code);
    }
    expect(outcome.result.status).toBe("partial");
    expect(outcome.result.imported.map((scene) => scene.name)).toEqual(["Clock"]);
    expect(outcome.result.skipped).toEqual([
      { device_scene_id: "photos", name: "Photos", reason: "daily_scene_limit_exceeded" },
    ]);
    const mine = await db.select().from(storeScenes).where(eq(storeScenes.accountId, accountId));
    expect(mine).toHaveLength(maxNewScenesPerDay);
    // The report keeps waiting, so "Import the rest" works tomorrow.
    const [snapshot] = await db
      .select()
      .from(frameDeviceScenes)
      .where(eq(frameDeviceScenes.frameId, frame.id));
    expect(snapshot?.status).toBe("ready");
    expect(snapshot?.payload).not.toBeNull();
  });

  it("refuses a pending frame, an empty snapshot and a second import at once", async () => {
    const accountId = await account();
    const pending = await frameRow(accountId, "pending");
    await storeFrameDeviceScenes(db, pending.id, report([clock]));
    const refused = await importFor(accountId, pending.id);
    expect(refused).toMatchObject({ failure: { code: "frame_not_active" }, ok: false });

    const bare = await frameRow(accountId);
    expect(await importFor(accountId, bare.id)).toMatchObject({
      failure: { code: "nothing_to_import", status: 404 },
      ok: false,
    });

    // A live claim blocks a second import; a stale one is taken over.
    const busy = await frameRow(accountId);
    await storeFrameDeviceScenes(db, busy.id, report([clock], "clock"));
    await db
      .update(frameDeviceScenes)
      .set({ status: "importing", statusAt: new Date() })
      .where(eq(frameDeviceScenes.frameId, busy.id));
    expect(await importFor(accountId, busy.id)).toMatchObject({
      failure: { code: "import_in_progress", status: 409 },
      ok: false,
    });
    await db
      .update(frameDeviceScenes)
      .set({ statusAt: new Date(Date.now() - 11 * 60 * 1000) })
      .where(eq(frameDeviceScenes.frameId, busy.id));
    expect((await importFor(accountId, busy.id)).ok).toBe(true);
  });

  it("dismiss drops the bytes, keeps the verdict and is not reopened by a late reply", async () => {
    const accountId = await account();
    const frame = await frameRow(accountId);
    await storeFrameDeviceScenes(db, frame.id, report([clock, photos]));
    expect(
      await dismissDeviceScenes(db, { accountId, actor: actorFor(accountId), frame }),
    ).toBe(true);
    // A reply to a question asked before the verdict changes nothing.
    await storeFrameDeviceScenes(db, frame.id, report([clock, photos]));
    const [snapshot] = await db
      .select()
      .from(frameDeviceScenes)
      .where(eq(frameDeviceScenes.frameId, frame.id));
    expect(snapshot?.status).toBe("dismissed");
    expect(snapshot?.payload).toBeNull();
    expect(await shouldRequestDeviceScenes(db, frame, { scene_count: 2 })).toBe(false);
    expect(
      await dismissDeviceScenes(db, { accountId, actor: actorFor(accountId), frame }),
    ).toBe(false);
  });

  it("saves every scene and asks before the ones that do not fit leave the frame", async () => {
    const accountId = await account();
    const frame = await frameRow(accountId);
    const app = {
      sources: { "app.tsx": "export function get(app) { return <div><yield /></div> }", "config.json": "{}" },
    };
    const layout = {
      app: "ui",
      apps: { ui: app },
      id: "contents",
      name: "Table of Contents",
      settings: { execution: "interpreted", isLayout: true },
    };
    const held = [
      ...Array.from({ length: 43 }, (_, index) => ({ ...clock, id: `scene-${index}`, name: `Scene ${index}` })),
      layout,
      { ...photos, layout: { sceneId: "contents", state: { icons: true } } },
    ];
    await db
      .update(frames)
      .set({
        // A scene store of 32, the fewest any firmware has.
        frameosVersion: "2026.11.6",
        hardware: {
          platform: "esp32-s3",
          storage: { sceneBytes: Object.fromEntries(held.map((scene) => [scene.id, 512])), sceneCount: held.length },
        },
        scenesChecksum: "local",
      })
      .where(eq(frames.id, frame.id));
    await storeFrameDeviceScenes(db, frame.id, report(held, "photos"));

    const asked = await importFor(accountId, frame.id);
    expect(asked).toMatchObject({
      failure: {
        code: "frame_has_own_scenes",
        detail: { count: 13, fits: 32, max: 32, saved: 45, unsaved: 0 },
        status: 409,
      },
      ok: false,
    });
    const assignmentsOf = () =>
      db.select().from(frameSceneAssignments).where(eq(frameSceneAssignments.frameId, frame.id));
    expect(await assignmentsOf()).toHaveLength(0);
    expect(await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame.id))).toHaveLength(0);

    // The owner's yes: nothing is minted twice, and what shows stays, in its layout.
    const done = await importFor(accountId, frame.id, true);
    expect(done).toMatchObject({ ok: true, result: { assigned: 32, imported: [] } });
    expect(await assignmentsOf()).toHaveLength(32);
    const [push] = await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame.id));
    const payload = push!.payload as { replace_own?: boolean; scene_id: string; scenes: Record<string, unknown>[] };
    expect(payload.replace_own).toBe(true);
    expect(payload.scene_id).toBe("photos");
    expect(payload.scenes.slice(0, 2).map((scene) => scene.id)).toEqual(["photos", "contents"]);
    expect(payload.scenes[0]!.layout).toEqual({ sceneId: "contents", state: { icons: true } });
  });
});
