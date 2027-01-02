// @vitest-environment jsdom
//
// "Update all" in the frames sidebar (fleetUpdateLogic): which active frames
// it counts, which verb each control plane uses for one frame, and that a
// click asks the frames one after another with a pause in between, spins
// until the last request went out, and refuses to run twice at once; and that
// each frame's scene updates go along, a new version that gains a permission
// asked about first, in one question for the lot. The logic lives in frontend/src (the shared SPA, no test runner
// of its own), so it is tested from auth-web like the other shared-spa suites.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initKea } from "../../../../../../frontend/src/initKea";
import type { FrameType } from "../../../../../../frontend/src/types";

const apiFetchMock = vi.hoisted(() => vi.fn<(input: string, init?: RequestInit) => Promise<Response>>());
vi.mock("../../../../../../frontend/src/utils/apiFetch", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    apiFetch: (input: string, init?: RequestInit) => apiFetchMock(input, init),
  };
});

import { framesModel } from "../../../../../../frontend/src/models/framesModel";
import { longRunningTasksModel } from "../../../../../../frontend/src/models/longRunningTasksModel";
import { publishedReleaseModel } from "../../../../../../frontend/src/models/publishedReleaseModel";
import { repositoriesModel } from "../../../../../../frontend/src/models/repositoriesModel";
import { pendingFrameosUpgrade } from "../../../../../../frontend/src/scenes/frame/frameLogic";
import {
  FLEET_UPDATE_STAGGER_MS,
  fleetUpdateInFlight,
  fleetUpdateLogic,
  fleetUpdateVerbForFrame,
} from "../../../../../../frontend/src/scenes/workspace/fleetUpdateLogic";

type CloudTestWindow = Window & {
  FRAMEOS_APP_CONFIG?: { cloudMode: boolean };
  FRAMEOS_EMBEDDED_NO_BACKEND?: boolean;
};
const testWindow = window as CloudTestWindow;

const LATEST = "2026.9.22";

function cloudFrame(id: string, overrides: Partial<FrameType> = {}): FrameType {
  return {
    id: id as unknown as FrameType["id"],
    name: `Frame ${id}`,
    managed_by: "cloud",
    mode: "cloud",
    hardware: { platform: "esp32s3", width: 800, height: 480 },
    status: "active",
    connected: true,
    last_seen_at: new Date().toISOString(),
    frameos_version: "2026.9.20",
    ...overrides,
  } as unknown as FrameType;
}

function backendFrame(id: string, overrides: Partial<FrameType> = {}): FrameType {
  return {
    id: id as unknown as FrameType["id"],
    name: `Frame ${id}`,
    mode: "rpios",
    status: "ready",
    active_connections: 1,
    last_successful_deploy: { frameos_version: "2026.9.20" },
    ...overrides,
  } as unknown as FrameType;
}

function commandPosts(): string[] {
  return apiFetchMock.mock.calls
    .filter(([, init]) => init?.method === "POST")
    .map(([url]) => url);
}

beforeEach(() => {
  testWindow.FRAMEOS_EMBEDDED_NO_BACKEND = true;
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation(async (url) =>
    url.endsWith("/command") ? Response.json({ ok: true }) : new Response("null", { status: 404 })
  );
});

afterEach(() => {
  vi.useRealTimers();
  delete testWindow.FRAMEOS_APP_CONFIG;
  delete testWindow.FRAMEOS_EMBEDDED_NO_BACKEND;
});

describe("pendingFrameosUpgrade", () => {
  beforeEach(() => {
    testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true };
  });

  it("is the release a cloud frame is behind on", () => {
    expect(pendingFrameosUpgrade(cloudFrame("a"), LATEST)).toEqual({
      kind: "upgrade",
      previousVersion: "2026.9.20",
      currentVersion: LATEST,
    });
  });

  it("is nothing for a frame on the latest release, an unknown release, or an archived frame", () => {
    expect(pendingFrameosUpgrade(cloudFrame("a", { frameos_version: LATEST }), LATEST)).toBeNull();
    expect(pendingFrameosUpgrade(cloudFrame("a"), null)).toBeNull();
    expect(pendingFrameosUpgrade(cloudFrame("a", { frameos_version: "" }), LATEST)).toBeNull();
    expect(pendingFrameosUpgrade(cloudFrame("a", { archived: true }), LATEST)).toBeNull();
  });

  it("still names the upgrade when other changes are pending too", () => {
    // A new release routinely leaves a scene or a settings field looking
    // undeployed on every frame; that must not hide "Update all".
    expect(
      pendingFrameosUpgrade(cloudFrame("a", { assigned_checksum: "new", scenes_checksum: "old" }), LATEST)
    ).toEqual({ kind: "upgrade", previousVersion: "2026.9.20", currentVersion: LATEST });
  });
});

describe("fleetUpdateVerbForFrame", () => {
  it("nudges every cloud frame through the hub", () => {
    testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true };
    expect(fleetUpdateVerbForFrame(cloudFrame("pi", { hardware: { platform: "linux", width: 800, height: 480 } }))).toBe(
      "cloudNotify"
    );
    expect(fleetUpdateVerbForFrame(cloudFrame("esp"))).toBe("cloudNotify");
  });

  it("never offers a Pico an update, on either plane", () => {
    // A Pico's firmware is a .uf2 a person copies onto its BOOTSEL drive: the
    // cloud's profile for it serves no notify_update_available, and a backend
    // has no over-the-air path to it either.
    testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true };
    for (const platform of ["pico-w", "pico-2w"]) {
      const pico = cloudFrame(platform, {
        hardware: { platform, width: 800, height: 480, localRenderSupported: false, renderMode: "remote" },
      } as Partial<FrameType>);
      expect(fleetUpdateVerbForFrame(pico), platform).toBeNull();
      // It is still a release behind, and the frames list may say so: the
      // deploy dialog is where its .uf2 is.
      expect(pendingFrameosUpgrade(pico, LATEST)).toMatchObject({ kind: "upgrade" });
    }
    delete testWindow.FRAMEOS_APP_CONFIG;
    for (const platform of ["pico-w", "pico-2w"]) {
      expect(fleetUpdateVerbForFrame(backendFrame(platform, { mode: "embedded", embedded: { platform } })), platform).toBeNull();
    }
  });

  it("picks the backend's verb from the frame's mode", () => {
    expect(fleetUpdateVerbForFrame(backendFrame("pi"))).toBe("fullDeploy");
    const adoptedCard = { mode: "buildroot", ssh_pass: "", ssh_keys: [], buildroot: { adopted: true } } as Partial<FrameType>;
    expect(fleetUpdateVerbForFrame(backendFrame("card", adoptedCard))).toBe("deviceUpgrade");
    expect(fleetUpdateVerbForFrame(backendFrame("card", { ...adoptedCard, ssh_pass: "secret" }))).toBe("fullDeploy");
    expect(fleetUpdateVerbForFrame(backendFrame("esp", { mode: "embedded", embedded: { platform: "esp32s3" } }))).toBe(
      "embeddedOta"
    );
    expect(
      fleetUpdateVerbForFrame(backendFrame("small", { mode: "embedded", embedded: { platform: "esp32c3", flashSize: "4MB" } }))
    ).toBeNull();
    expect(fleetUpdateVerbForFrame(backendFrame("pico", { mode: "embedded", embedded: { platform: "pico_w" } }))).toBeNull();
    expect(fleetUpdateVerbForFrame(backendFrame("virtual", { mode: "embedded", embedded: { platform: "virtual" } }))).toBeNull();
    expect(fleetUpdateVerbForFrame(backendFrame("elsewhere", { managed_by: "cloud" }))).toBeNull();
  });
});

describe("fleetUpdateInFlight", () => {
  it("sees a queued nudge, a busy status and a running task", () => {
    expect(fleetUpdateInFlight(cloudFrame("a"), [])).toBe(false);
    expect(fleetUpdateInFlight(cloudFrame("a", { pending_command_types: ["notify_update_available"] }), [])).toBe(true);
    expect(fleetUpdateInFlight(backendFrame("a", { status: "deploying" }), [])).toBe(true);
    expect(
      fleetUpdateInFlight(backendFrame("a"), [
        { id: "t", frameId: "a" as unknown as FrameType["id"], kind: "embeddedOta", status: "running", title: "", logs: [] },
      ] as never)
    ).toBe(true);
    expect(
      fleetUpdateInFlight(backendFrame("a"), [
        { id: "t", frameId: "a" as unknown as FrameType["id"], kind: "render", status: "running", title: "", logs: [] },
      ] as never)
    ).toBe(false);
  });
});

describe("fleetUpdateLogic on the cloud", () => {
  let unmount: () => void = () => {};
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // addFrame hydrates a cloud frame's scene list from the API; the 404 the
    // mock answers is logged, not thrown.
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true };
    initKea({ memoryRouter: true });
    framesModel.mount();
    for (const frame of [
      cloudFrame("behind-1"),
      cloudFrame("behind-2"),
      cloudFrame("queued", { pending_command_types: ["notify_update_available"] }),
      cloudFrame("current", { frameos_version: LATEST }),
      cloudFrame("asleep", { connected: false, last_seen_at: new Date(Date.now() - 3 * 3600_000).toISOString() }),
      cloudFrame("behind-3"),
    ]) {
      framesModel.actions.addFrame(frame);
    }
    publishedReleaseModel.mount();
    publishedReleaseModel.actions.loadPublishedReleaseSuccess(LATEST);
    unmount = fleetUpdateLogic.mount();
  });

  afterEach(() => {
    unmount();
    consoleError.mockRestore();
  });

  it("counts the active frames that are only a release behind with nothing queued", () => {
    expect(fleetUpdateLogic.values.framesNeedingUpdate.map((frame) => frame.id)).toEqual([
      "behind-1",
      "behind-2",
      "behind-3",
    ]);
    expect(fleetUpdateLogic.values.updateAllTitle).toBe(`Update 3 active frames to FrameOS ${LATEST}`);
  });

  it("leaves a Pico out of Update all, though it is a release behind", async () => {
    framesModel.actions.addFrame(
      cloudFrame("pico-behind", {
        hardware: { platform: "pico-2w", width: 800, height: 480, localRenderSupported: false, renderMode: "remote" },
      } as Partial<FrameType>)
    );
    expect(fleetUpdateLogic.values.framesNeedingUpdate.map((frame) => frame.id)).toEqual([
      "behind-1",
      "behind-2",
      "behind-3",
    ]);
    expect(fleetUpdateLogic.values.updateAllTitle).toBe(`Update 3 active frames to FrameOS ${LATEST}`);

    fleetUpdateLogic.actions.updateAllFrames();
    await vi.advanceTimersByTimeAsync(FLEET_UPDATE_STAGGER_MS * 4);
    expect(commandPosts()).toEqual([
      "/api/frames/behind-1/command",
      "/api/frames/behind-2/command",
      "/api/frames/behind-3/command",
    ]);
  });

  it("says when the update installs a required upgrade stop first (docs/upgrade-stops.md)", () => {
    // The frames run 2026.9.20; the latest is 2026.9.22.
    publishedReleaseModel.actions.setPublishedUpgradeStops([
      { version: "2026.9.21", components: ["esp32", "linux"], reason: "Moves the state partition." },
    ]);
    expect(fleetUpdateLogic.values.updateAllTitle).toBe(`Update 3 active frames to FrameOS ${LATEST} (all to FrameOS 2026.9.21 first)`);
    publishedReleaseModel.actions.setPublishedUpgradeStops([
      { version: "2026.9.21", components: ["backend"], reason: "Not the frames'." },
    ]);
    expect(fleetUpdateLogic.values.updateAllTitle).toBe(`Update 3 active frames to FrameOS ${LATEST}`);
    publishedReleaseModel.actions.setPublishedUpgradeStops([]);
  });

  it("asks the frames one after another, spins until the last request, and runs once at a time", async () => {
    fleetUpdateLogic.actions.updateAllFrames();
    expect(fleetUpdateLogic.values.updatingAll).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(commandPosts()).toEqual(["/api/frames/behind-1/command"]);
    // Every frame the loop has asked leaves the list at once.
    expect(fleetUpdateLogic.values.framesNeedingUpdate.map((frame) => frame.id)).toEqual(["behind-2", "behind-3"]);

    // A second click while the first loop runs starts nothing.
    fleetUpdateLogic.actions.updateAllFrames();
    await vi.advanceTimersByTimeAsync(0);
    expect(commandPosts()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(FLEET_UPDATE_STAGGER_MS - 1);
    expect(commandPosts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(commandPosts()).toEqual(["/api/frames/behind-1/command", "/api/frames/behind-2/command"]);
    expect(fleetUpdateLogic.values.updatingAll).toBe(true);

    await vi.advanceTimersByTimeAsync(FLEET_UPDATE_STAGGER_MS);
    expect(commandPosts()).toEqual([
      "/api/frames/behind-1/command",
      "/api/frames/behind-2/command",
      "/api/frames/behind-3/command",
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fleetUpdateLogic.values.updatingAll).toBe(false);
    expect(fleetUpdateLogic.values.framesNeedingUpdate).toEqual([]);
    const firstCommand = apiFetchMock.mock.calls.find(([url]) => url.endsWith("/command"));
    expect(firstCommand?.[1]?.body).toBe(JSON.stringify({ type: "notify_update_available" }));
    // The sidebar rows show the progress: no toast per frame.
    expect(longRunningTasksModel.values.tasks.map((task) => task.frameId)).toEqual(["behind-1", "behind-2", "behind-3"]);
    expect(longRunningTasksModel.values.visibleTasks).toEqual([]);

    // Nothing left: a click is a no-op that settles at once.
    fleetUpdateLogic.actions.updateAllFrames();
    await vi.advanceTimersByTimeAsync(0);
    expect(commandPosts()).toHaveLength(3);
    expect(fleetUpdateLogic.values.updatingAll).toBe(false);
  });

  it("moves on when a frame refuses the request", async () => {
    apiFetchMock.mockImplementation(async (url) =>
      url.includes("behind-1") && url.endsWith("/command")
        ? Response.json({ error: "frame_not_active" }, { status: 409 })
        : url.endsWith("/command")
          ? Response.json({ ok: true })
          : new Response("null", { status: 404 })
    );
    fleetUpdateLogic.actions.updateAllFrames();
    await vi.advanceTimersByTimeAsync(FLEET_UPDATE_STAGGER_MS * 2 + 10);
    expect(commandPosts()).toEqual([
      "/api/frames/behind-1/command",
      "/api/frames/behind-2/command",
      "/api/frames/behind-3/command",
    ]);
    expect(fleetUpdateLogic.values.updatingAll).toBe(false);
    // Only the refusal is a toast.
    expect(longRunningTasksModel.values.visibleTasks.map((task) => [task.frameId, task.status])).toEqual([
      ["behind-1", "error"],
    ]);
  });
});

// A scene that reads any file on the frame: what an update may not gain unseen.
const READS_ALL_FILES = [{ id: "l", type: "app", data: { keyword: "data/localImage" } }];

describe("fleetUpdateLogic takes the scene updates along on the cloud", () => {
  const CLOCK = "11111111-1111-4111-8111-111111111111";
  const FILES = "22222222-2222-4222-8222-222222222222";
  let unmount: () => void = () => {};
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true };
    apiFetchMock.mockImplementation(async (url) => {
      if (url.endsWith("/command")) {
        return Response.json({ ok: true });
      }
      if (url.endsWith("/scenes/update")) {
        return Response.json({ status: "queued", connected: true, scenes: [{ scene_id: CLOCK, scene_version: 3 }] });
      }
      if (url.startsWith(`/api/store/scenes/${CLOCK}/scenes.json`)) {
        return Response.json([{ id: "clock", name: "Clock", nodes: [], edges: [] }]);
      }
      if (url.startsWith(`/api/store/scenes/${FILES}/scenes.json`)) {
        return Response.json([{ id: "files", name: "Files", nodes: READS_ALL_FILES, edges: [] }]);
      }
      return new Response("null", { status: 404 });
    });
    initKea({ memoryRouter: true });
    framesModel.mount();
    const source = (sceneId: string, held: number, update: number | null) => ({
      scene_id: sceneId,
      scene_version: null,
      held_version: held,
      update_version: update,
      declared_settings_groups: [],
      granted_settings_groups: [],
    });
    framesModel.actions.addFrame(
      cloudFrame("with-scenes", {
        last_state: { active_scene: "files" },
        scenes: [
          { id: "clock", name: "Clock", nodes: [], edges: [] },
          { id: "files", name: "Files", nodes: [], edges: [] },
        ],
        cloud_scene_sources: { clock: source(CLOCK, 2, 3), files: source(FILES, 4, 5) },
      } as Partial<FrameType>)
    );
    framesModel.actions.addFrame(cloudFrame("without"));
    publishedReleaseModel.mount();
    publishedReleaseModel.actions.loadPublishedReleaseSuccess(LATEST);
    unmount = fleetUpdateLogic.mount();
  });

  afterEach(() => {
    unmount();
    consoleError.mockRestore();
  });

  it("says how many scenes go along", () => {
    expect(Object.keys(fleetUpdateLogic.values.sceneUpdatesByFrame)).toEqual(["with-scenes"]);
    expect(fleetUpdateLogic.values.updateAllButtonTitle).toBe(
      `Update 2 active frames to FrameOS ${LATEST}, and 2 scenes to the latest version`
    );
  });

  it("asks first when a new version gains a permission, then pushes every scene before the FrameOS update", async () => {
    fleetUpdateLogic.actions.updateAllFrames();
    await vi.advanceTimersByTimeAsync(10);
    // Nothing goes out while the question is open.
    expect(commandPosts()).toEqual([]);
    expect(fleetUpdateLogic.values.updateAllPermissionRequest).toEqual({
      asks: [
        { frameId: "with-scenes", frameName: "Frame with-scenes", key: FILES, name: "Files", gained: ["files"], checked: true },
      ],
      risky: true,
      keys: false,
    });
    expect(fleetUpdateLogic.values.updateAllPermissionFrames.map((frame) => frame.frameName)).toEqual([
      "Frame with-scenes",
    ]);
    expect(fleetUpdateLogic.values.updatingAll).toBe(true);
    fleetUpdateLogic.actions.answerUpdateAll("all");
    await vi.advanceTimersByTimeAsync(FLEET_UPDATE_STAGGER_MS + 10);
    expect(fleetUpdateLogic.values.updateAllPermissionRequest).toBeNull();
    expect(commandPosts()).toEqual([
      "/api/frames/with-scenes/scenes/update",
      "/api/frames/with-scenes/command",
      "/api/frames/without/command",
    ]);
    const update = apiFetchMock.mock.calls.find(([url]) => url.endsWith("/scenes/update"));
    // One push for both, and the frame keeps the scene it shows.
    expect(JSON.parse(String(update?.[1]?.body))).toEqual({ scene_ids: [CLOCK, FILES], active_scene_id: "files" });
    expect(longRunningTasksModel.values.visibleTasks).toEqual([]);
    expect(fleetUpdateLogic.values.updatingAll).toBe(false);
  });

  it("updates without the scenes that gain a permission when asked to", async () => {
    fleetUpdateLogic.actions.updateAllFrames();
    await vi.advanceTimersByTimeAsync(10);
    fleetUpdateLogic.actions.answerUpdateAll("without");
    await vi.advanceTimersByTimeAsync(FLEET_UPDATE_STAGGER_MS + 10);
    expect(commandPosts()).toEqual([
      "/api/frames/with-scenes/scenes/update",
      "/api/frames/with-scenes/command",
      "/api/frames/without/command",
    ]);
    const update = apiFetchMock.mock.calls.find(([url]) => url.endsWith("/scenes/update"));
    expect(JSON.parse(String(update?.[1]?.body))).toEqual({ scene_id: CLOCK, active_scene_id: "files" });
  });

  it("starts nothing when the question is cancelled", async () => {
    fleetUpdateLogic.actions.updateAllFrames();
    await vi.advanceTimersByTimeAsync(10);
    fleetUpdateLogic.actions.answerUpdateAll("cancel");
    await vi.advanceTimersByTimeAsync(FLEET_UPDATE_STAGGER_MS + 10);
    expect(commandPosts()).toEqual([]);
    expect(fleetUpdateLogic.values.updatingAll).toBe(false);
    expect(fleetUpdateLogic.values.framesNeedingUpdate.map((frame) => frame.id)).toEqual(["with-scenes", "without"]);
  });

  it("names a version it could not read, and never takes it", async () => {
    const answer = apiFetchMock.getMockImplementation();
    apiFetchMock.mockImplementation(async (url, init) =>
      url.startsWith(`/api/store/scenes/${FILES}/scenes.json`) ? new Response("null", { status: 500 }) : answer!(url, init)
    );
    fleetUpdateLogic.actions.updateAllFrames();
    await vi.advanceTimersByTimeAsync(10);
    expect(fleetUpdateLogic.values.updateAllPermissionFrames).toEqual([]);
    expect(fleetUpdateLogic.values.updateAllUncheckedAsks.map((ask) => [ask.name, ask.checked])).toEqual([
      ["Files", false],
    ]);
    fleetUpdateLogic.actions.answerUpdateAll("all");
    await vi.advanceTimersByTimeAsync(FLEET_UPDATE_STAGGER_MS + 10);
    const update = apiFetchMock.mock.calls.find(([url]) => url.endsWith("/scenes/update"));
    expect(JSON.parse(String(update?.[1]?.body))).toEqual({ scene_id: CLOCK, active_scene_id: "files" });
  });
});

describe("fleetUpdateLogic takes the scene updates along on a backend", () => {
  const REPOSITORY_URL = "https://repo.example/templates.json";
  const origin = (templateId: string, sceneId: string) => ({
    repositoryId: "repo",
    repositoryUrl: REPOSITORY_URL,
    templateId,
    sceneId,
    version: "v1",
    edited: false,
  });
  const repository = {
    id: "repo",
    name: "Repo",
    url: REPOSITORY_URL,
    templates: [
      {
        id: "clock",
        name: "Clock",
        version: "v2",
        scenes: [
          {
            id: "t-clock",
            name: "Clock",
            nodes: [{ id: "n", type: "event", data: { keyword: "render" } }],
            edges: [],
            fields: [{ name: "color", type: "string", value: "black" }],
          },
        ],
      },
      { id: "files", name: "Files", version: "v2", scenes: [{ id: "t-files", name: "Files", nodes: READS_ALL_FILES, edges: [] }] },
    ],
  };
  let unmount: () => void = () => {};
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    apiFetchMock.mockImplementation(async (url, init) => {
      if (url === "/api/repositories") {
        return Response.json([repository]);
      }
      if (init?.method === "POST") {
        return Response.json({ message: "Success" });
      }
      return new Response("null", { status: 404 });
    });
    initKea({ memoryRouter: true });
    framesModel.mount();
    framesModel.actions.addFrame(
      backendFrame("7", {
        scenes: [
          {
            id: "clock",
            name: "Clock",
            nodes: [],
            edges: [],
            fields: [{ name: "color", type: "string", value: "red" }],
            origin: origin("clock", "t-clock"),
          },
          { id: "files", name: "Files", nodes: [], edges: [], origin: origin("files", "t-files") },
        ],
      } as Partial<FrameType>)
    );
    repositoriesModel.mount();
    repositoriesModel.actions.loadRepositoriesSuccess([repository] as never);
    unmount = fleetUpdateLogic.mount();
  });

  afterEach(() => {
    unmount();
    consoleError.mockRestore();
  });

  it("saves the newer versions before the full deploy sends them, the field values kept", async () => {
    expect(fleetUpdateLogic.values.updateAllSceneCount).toBe(2);
    fleetUpdateLogic.actions.updateAllFrames();
    await vi.advanceTimersByTimeAsync(10);
    // Files' new version reads every file: asked first, and left as it is.
    expect(commandPosts()).toEqual([]);
    expect(fleetUpdateLogic.values.updateAllPermissionRequest?.asks.map((ask) => [ask.name, ask.gained])).toEqual([
      ["Files", ["files"]],
    ]);
    fleetUpdateLogic.actions.answerUpdateAll("without");
    await vi.advanceTimersByTimeAsync(10);
    const posts = commandPosts();
    expect(posts[0]).toBe("/api/frames/7");
    expect(posts[1]).toMatch(/^\/api\/frames\/7\/deploy\?task_id=/);
    expect(posts).toHaveLength(2);
    const save = apiFetchMock.mock.calls.find(([url, init]) => url === "/api/frames/7" && init?.method === "POST");
    const saved = JSON.parse(String(save?.[1]?.body));
    const [clock, files] = saved.scenes;
    expect(clock.id).toBe("clock");
    // The new content, sanitized as the frame form's own update writes it.
    expect(clock.nodes).toMatchObject([{ id: "n", type: "event", data: { keyword: "render" } }]);
    expect(clock.fields).toEqual([{ name: "color", type: "string", value: "red" }]);
    expect(clock.origin.version).toBe("v2");
    // The one that would read every file stays as it was.
    expect(files.nodes).toEqual([]);
    expect(files.origin.version).toBe("v1");
    expect(longRunningTasksModel.values.visibleTasks).toEqual([]);
  });

  it("takes copies from before edits were kept", () => {
    const frame = framesModel.values.frames["7" as unknown as FrameType["id"]]!;
    framesModel.actions.addFrame({
      ...frame,
      scenes: frame.scenes!.map((scene) => ({ ...scene, origin: { ...scene.origin, edited: undefined } })),
    } as FrameType);
    expect(fleetUpdateLogic.values.updateAllSceneCount).toBe(2);
  });

  it("never takes a scene the owner changed", async () => {
    const id = "7" as unknown as FrameType["id"];
    const frame = framesModel.values.frames[id]!;
    const [clock, files] = frame.scenes!;
    framesModel.actions.addFrame({
      ...frame,
      scenes: [
        { ...clock!, origin: { ...clock!.origin, edited: true } },
        { ...files!, origin: { ...files!.origin, edited: true } },
      ],
    } as FrameType);
    expect(fleetUpdateLogic.values.updateAllSceneCount).toBe(0);
    fleetUpdateLogic.actions.updateAllFrames();
    await vi.advanceTimersByTimeAsync(10);
    // FrameOS is updated, the scenes are not saved over.
    expect(commandPosts()).toHaveLength(1);
    expect(commandPosts()[0]).toMatch(/^\/api\/frames\/7\/deploy\?task_id=/);
  });

  it("saves the one that gains a permission too once it is allowed", async () => {
    fleetUpdateLogic.actions.updateAllFrames();
    await vi.advanceTimersByTimeAsync(10);
    fleetUpdateLogic.actions.answerUpdateAll("all");
    await vi.advanceTimersByTimeAsync(10);
    const save = apiFetchMock.mock.calls.find(([url, init]) => url === "/api/frames/7" && init?.method === "POST");
    const [clock, files] = JSON.parse(String(save?.[1]?.body)).scenes;
    expect(clock.origin.version).toBe("v2");
    expect(files.nodes).toMatchObject(READS_ALL_FILES);
    expect(files.origin.version).toBe("v2");
  });

  it("deploys an admin-only card's scenes first, and its upgrade waits for that deploy", async () => {
    const card = framesModel.values.frames["7" as unknown as FrameType["id"]];
    framesModel.actions.addFrame({
      ...card,
      mode: "buildroot",
      ssh_pass: "",
      ssh_keys: [],
      buildroot: { adopted: true },
    } as FrameType);
    expect(fleetUpdateVerbForFrame(fleetUpdateLogic.values.framesNeedingUpdate[0])).toBe("deviceUpgrade");
    fleetUpdateLogic.actions.updateAllFrames();
    await vi.advanceTimersByTimeAsync(10);
    fleetUpdateLogic.actions.answerUpdateAll("without");
    await vi.advanceTimersByTimeAsync(10);
    const posts = commandPosts();
    expect(posts[0]).toBe("/api/frames/7");
    expect(posts[1]).toMatch(/^\/api\/frames\/7\/fast_deploy\?task_id=/);
    expect(posts).toHaveLength(2);
    // Still deploying: no upgrade yet.
    await vi.advanceTimersByTimeAsync(5000);
    expect(commandPosts()).toHaveLength(2);
    longRunningTasksModel.actions.finishTask({ frameId: card.id, kind: "deploy", status: "success" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(commandPosts()[2]).toBe("/api/frames/7/device/upgrade");
  });
});
