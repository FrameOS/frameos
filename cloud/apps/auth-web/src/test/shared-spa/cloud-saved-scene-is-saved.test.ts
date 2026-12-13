// @vitest-environment jsdom
//
// A cloud scene that was saved or pushed is no longer "unsaved". The store
// stamps every scene it serves with `origin` (its page, uuid and VERSION:
// src/lib/scene-origin.ts), so the copy that comes back from a save is never
// byte for byte the form's: a scene new to the cloud gains an origin, an
// edited one goes from version 1 to 2. The form followed the frame's row only
// while it still matched the row before, which an edited form never does, so
// it kept its own copy and the scene read as changed until a reload: the
// drawer said "not on the frame yet" of a scene on the frame's glass, and the
// sidebar's Save stayed lit through five saves (2026-12-14).
//
// The cloud here is a small one: versions in a map, stamped by the store's own
// withStoreSceneOrigin.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";

const apiFetchMock = vi.hoisted(() => vi.fn<(input: string, init?: RequestInit) => Promise<Response>>());
vi.mock("../../../../../../frontend/src/utils/apiFetch", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, apiFetch: (input: string, init?: RequestInit) => apiFetchMock(input, init) };
});

import { initKea } from "../../../../../../frontend/src/initKea";
import { framesModel } from "../../../../../../frontend/src/models/framesModel";
import { buildPhotoAlbumScene } from "../../../../../../frontend/src/scenes/photos/photoAlbumScene";
import { frameLogic } from "../../../../../../frontend/src/scenes/frame/frameLogic";
import { scenesLogic } from "../../../../../../frontend/src/scenes/frame/panels/Scenes/scenesLogic";
import type { FrameScene, FrameType } from "../../../../../../frontend/src/types";
import { withStoreSceneOrigin } from "../../lib/scene-origin";

type TestWindow = Window & { FRAMEOS_APP_CONFIG?: { cloudMode: boolean }; FRAMEOS_EMBEDDED_NO_BACKEND?: boolean };
const testWindow = window as TestWindow;

const ownedStoreId = "aaaaaaaa-2222-4333-8444-555555555555";

function ownedScene(): FrameScene {
  return {
    id: "rt-clock",
    name: "Clock",
    nodes: [
      { id: "render", type: "event", position: { x: 0, y: 0 }, data: { keyword: "render" } },
      { id: "code-1", type: "code", position: { x: 0, y: 200 }, data: { codeJS: "return 1 + 1" } },
    ],
    edges: [],
    fields: [{ name: "city", label: "City", type: "string", value: "Tartu", access: "public" }],
  } as unknown as FrameScene;
}

let frameNumber = 0;
let frameId = "" as unknown as FrameType["id"];
/** Store scene id → its versions, oldest first. */
let store: Map<string, FrameScene[][]>;
/** What the frame holds: each store scene at the version last pushed. */
let assigned: { scene_id: string; version: number }[];
/** Run as a save reaches the store, with the save still in flight. */
let duringSave: (() => void) | null = null;

function checksum(): string {
  return assigned.map((row) => `${row.scene_id}@${row.version}`).join(",");
}

async function cloud(input: string, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET";
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  if (input === `/api/frames/${frameId}/scenes` && method === "GET") {
    return Response.json({
      scenes: assigned.map((row) => ({
        scene_id: row.scene_id,
        scene_version: null,
        assigned_version: row.version,
        latest_version: store.get(row.scene_id)!.length,
        update_available: false,
      })),
    });
  }
  if (input === `/api/frames/${frameId}/scenes` && method === "POST") {
    assigned = (body.scenes as { scene_id: string; latest?: boolean }[]).map(({ scene_id, latest }) => {
      const held = assigned.find((row) => row.scene_id === scene_id);
      return { scene_id, version: held && !latest ? held.version : store.get(scene_id)!.length };
    });
    return Response.json({ ok: true });
  }
  if (input === "/api/account/scenes" && method === "POST") {
    duringSave?.();
    const id = `bbbbbbbb-2222-4333-8444-55555555555${store.size}`;
    store.set(id, [body.scenes as FrameScene[]]);
    return Response.json({ scene: { id } });
  }
  const content = input.match(/^\/api\/account\/scenes\/([^/]+)\/content$/);
  if (content) {
    duringSave?.();
    const versions = store.get(content[1]!)!;
    versions.push(body.scenes as FrameScene[]);
    return Response.json({ version: versions.length });
  }
  const scenesJson = input.match(/^\/api\/store\/scenes\/([^/]+)\/scenes\.json\?app=1(?:&version=(\d+))?$/);
  if (scenesJson) {
    const versions = store.get(scenesJson[1]!)!;
    const version = scenesJson[2] ? Number(scenesJson[2]) : versions.length;
    return Response.json(withStoreSceneOrigin(versions[version - 1]!, { id: scenesJson[1]!, slug: "scene", version }));
  }
  // The frame acknowledges every push at once: whatever still reads as not on
  // the frame after one is the workspace's own doing.
  const frame = {
    id: frameId,
    name: "Hallway",
    mode: "embedded",
    status: "active",
    connected: true,
    assigned_checksum: checksum(),
    scenes_checksum: checksum(),
  };
  return input === "/api/frames" ? Response.json({ frames: [frame] }) : Response.json({ frame });
}

beforeEach(() => {
  frameNumber += 1;
  frameId = `frame-saved-${frameNumber}` as unknown as FrameType["id"];
  store = new Map([[ownedStoreId, [[ownedScene()]]]]);
  assigned = [{ scene_id: ownedStoreId, version: 1 }];
  duringSave = null;
  testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true };
  testWindow.FRAMEOS_EMBEDDED_NO_BACKEND = true;
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation(async (input, init) => cloud(String(input), init));
  initKea();
});

afterEach(() => {
  delete testWindow.FRAMEOS_APP_CONFIG;
  delete testWindow.FRAMEOS_EMBEDDED_NO_BACKEND;
});

async function workspace() {
  framesModel.mount();
  const frame = frameLogic({ frameId });
  frame.mount();
  const scenes = scenesLogic({ frameId });
  scenes.mount();
  await waitFor(() => expect(frame.values.frameForm?.scenes?.map((scene) => scene.id)).toEqual(["rt-clock"]));
  expect(frame.values.unsavedChanges).toBe(false);
  return { frame, scenes };
}

type Workspace = Awaited<ReturnType<typeof workspace>>;

function formScene({ frame }: Workspace, id: string): FrameScene {
  return frame.values.frameForm.scenes!.find((scene) => scene.id === id)!;
}

function setCity({ frame }: Workspace, value: string): void {
  frame.actions.setFrameFormValues({
    scenes: frame.values.frameForm.scenes!.map((scene) =>
      scene.id === "rt-clock" ? { ...scene, fields: [{ ...scene.fields![0]!, value }] } : scene
    ),
  });
}

function installAlbum({ frame }: Workspace): FrameScene {
  const scene = buildPhotoAlbumScene({
    name: "Pictures",
    albumUrl: "https://cloud.frameos.net/api/photos/shared/pk_test",
    seconds: 900,
    order: "random",
    fit: "cover",
    shapes: ["landscape"],
  });
  frame.actions.setFrameFormValues({ scenes: [...frame.values.frameForm.scenes!, scene] });
  return scene;
}

/** The row holds what the store serves for this scene now, at this version. */
async function rowAtVersion({ frame }: Workspace, id: string, version: string): Promise<void> {
  await waitFor(() =>
    expect(frame.values.frame.scenes?.find((scene) => scene.id === id)?.origin?.version).toBe(version)
  );
}

function expectSaved(open: Workspace): void {
  expect([...open.scenes.values.unsavedSceneIds]).toEqual([]);
  expect([...open.scenes.values.undeployedSceneIds]).toEqual([]);
  expect([...open.frame.values.changedScenes]).toEqual([]);
  expect(open.frame.values.unsavedChangeDetails.map((change) => change.label)).toEqual([]);
  expect(open.frame.values.unsavedChanges).toBe(false);
}

describe("a saved cloud scene reads as saved", () => {
  it("an album installed from Photos, then Save", async () => {
    const open = await workspace();
    const album = installAlbum(open);
    expect(open.frame.values.unsavedChanges).toBe(true);
    open.frame.actions.saveFrame();
    await rowAtVersion(open, album.id, "1");
    expectSaved(open);
  });

  it("an album installed from Photos, then Push to frame", async () => {
    const open = await workspace();
    const album = installAlbum(open);
    open.scenes.actions.pushScene(album.id, true, {});
    await rowAtVersion(open, album.id, "1");
    expectSaved(open);
  });

  it("an edited scene, then Push to frame", async () => {
    const open = await workspace();
    setCity(open, "Paris");
    open.scenes.actions.pushScene("rt-clock", true, {});
    await rowAtVersion(open, "rt-clock", "2");
    expectSaved(open);
    expect(formScene(open, "rt-clock").fields![0]!.value).toBe("Paris");
  });

  it("an edited scene, then Deploy", async () => {
    const open = await workspace();
    setCity(open, "Paris");
    open.frame.actions.saveAndDeployFrame();
    await rowAtVersion(open, "rt-clock", "2");
    expectSaved(open);
  });

  it("and the next edit of it is an edit again, saved on top", async () => {
    const open = await workspace();
    setCity(open, "Paris");
    open.frame.actions.saveFrame();
    await rowAtVersion(open, "rt-clock", "2");
    setCity(open, "Rome");
    expect([...open.scenes.values.unsavedSceneIds]).toEqual(["rt-clock"]);
    expect(open.frame.values.unsavedChanges).toBe(true);
    open.frame.actions.saveFrame();
    await rowAtVersion(open, "rt-clock", "3");
    expectSaved(open);
    expect(store.get(ownedStoreId)!.map(([scene]) => scene!.fields![0]!.value)).toEqual(["Tartu", "Paris", "Rome"]);
  });

  it("two new scenes pushed in another order than the form's", async () => {
    // The row lists them as they were assigned; the form kept its own order,
    // which no save ever changes.
    const open = await workspace();
    const first = installAlbum(open);
    const second = installAlbum(open);
    open.scenes.actions.pushScene(second.id, false);
    await rowAtVersion(open, second.id, "1");
    expect([...open.scenes.values.unsavedSceneIds]).toEqual([first.id]);
    open.scenes.actions.pushScene(first.id, false);
    await rowAtVersion(open, first.id, "1");
    expectSaved(open);
  });
});

describe("what is not saved yet stays an edit", () => {
  it("pushing one scene leaves the other's edit alone", async () => {
    const open = await workspace();
    setCity(open, "Paris");
    const album = installAlbum(open);
    open.scenes.actions.pushScene(album.id, true, {});
    await rowAtVersion(open, album.id, "1");
    expect([...open.scenes.values.unsavedSceneIds]).toEqual(["rt-clock"]);
    expect(formScene(open, "rt-clock").fields![0]!.value).toBe("Paris");
    expect(open.frame.values.unsavedChanges).toBe(true);
  });

  it("an edit typed while the save is on its way", async () => {
    const open = await workspace();
    setCity(open, "Paris");
    duringSave = () => setCity(open, "Rome");
    open.frame.actions.saveFrame();
    await rowAtVersion(open, "rt-clock", "2");
    expect(open.frame.values.frame.scenes![0]!.fields![0]!.value).toBe("Paris");
    expect(formScene(open, "rt-clock").fields![0]!.value).toBe("Rome");
    // Of the version it now stands on, not the one it was opened at.
    expect(formScene(open, "rt-clock").origin?.version).toBe("2");
    expect([...open.scenes.values.unsavedSceneIds]).toEqual(["rt-clock"]);
    expect(open.frame.values.unsavedChanges).toBe(true);
  });
});
