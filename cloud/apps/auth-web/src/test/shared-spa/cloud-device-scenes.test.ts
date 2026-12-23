// @vitest-environment jsdom
//
// A frame that ran on its own before it joined FrameOS Cloud used to arrive
// empty: the cloud lists store-scene assignments, and the frame had none. The
// hub now asks such a frame what it holds and GET /api/frames/{id}/scenes
// carries the answer as `device_scenes`; the workspace offers the import.
// Pinned here: what the banner says (the wording IS the feature for someone
// looking at an "empty" frame that is visibly showing something), and that
// the model's import flow ends with the listing re-read whatever happened.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { initKea } from "../../../../../../frontend/src/initKea";
import {
  deviceSceneSkipReason,
  deviceScenesImportable,
  deviceScenesImportSummary,
  deviceScenesOffer,
  deviceScenesOfferDetail,
  ownScenesHint,
  ownScenesQuestion,
  type CloudDeviceScenes,
  type CloudDeviceScenesImportResult,
} from "../../../../../../frontend/src/utils/cloudDeviceScenes";
import type { FrameType } from "../../../../../../frontend/src/types";

const apiFetchMock = vi.hoisted(() =>
  vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("../../../../../../frontend/src/utils/apiFetch", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    apiFetch: (input: string, init?: RequestInit) => apiFetchMock(input, init),
  };
});

import { framesModel } from "../../../../../../frontend/src/models/framesModel";
import { addCloudFrameStoreScene } from "../../../../../../frontend/src/utils/cloudFrameApi";

type CloudTestWindow = Window & {
  FRAMEOS_APP_CONFIG?: { cloudMode: boolean };
  FRAMEOS_EMBEDDED_NO_BACKEND?: boolean;
};
const testWindow = window as CloudTestWindow;

const report = (overrides: Partial<CloudDeviceScenes> = {}): CloudDeviceScenes => ({
  scene_count: 2,
  scenes: [
    { id: "clock", name: "Clock" },
    { id: "photos", name: "Photos" },
  ],
  skipped_compiled: 0,
  status: "ready",
  ...overrides,
});

const outcome = (
  overrides: Partial<CloudDeviceScenesImportResult> = {},
): CloudDeviceScenesImportResult => ({
  assigned: 2,
  connected: true,
  imported: [
    { assigned: true, device_scene_id: "clock", name: "Clock", scene_id: "s1", version: 1 },
    { assigned: true, device_scene_id: "photos", name: "Photos", scene_id: "s2", version: 1 },
  ],
  reused: [],
  skipped: [],
  skipped_compiled: 0,
  status: "imported",
  ...overrides,
});

describe("what the import banner says", () => {
  it("offers only a report that is waiting and holds something", () => {
    expect(deviceScenesImportable(report())).toBe(true);
    expect(deviceScenesImportable(null)).toBe(false);
    expect(deviceScenesImportable(report({ status: "imported" }))).toBe(false);
    expect(deviceScenesImportable(report({ status: "dismissed" }))).toBe(false);
    expect(deviceScenesImportable(report({ status: "importing" }))).toBe(false);
    expect(deviceScenesImportable(report({ scene_count: 0, scenes: [] }))).toBe(false);
  });

  it("names the scenes, and stops naming after three", () => {
    expect(deviceScenesOffer(report())).toBe(
      "This frame is running 2 scenes of its own: “Clock” and “Photos”.",
    );
    expect(deviceScenesOffer(report({ scene_count: 1, scenes: [{ id: "c", name: "Clock" }] }))).toBe(
      "This frame is running a scene of its own: “Clock”.",
    );
    const many = Array.from({ length: 6 }, (_, index) => ({ id: `s${index}`, name: `Scene ${index}` }));
    expect(deviceScenesOffer(report({ scene_count: 6, scenes: many }))).toBe(
      "This frame is running 6 scenes of its own: “Scene 0”, “Scene 1”, “Scene 2” and 3 more.",
    );
  });

  it("sums an import up, and never lets a refused scene just go missing", () => {
    expect(deviceScenesImportSummary(outcome())).toEqual([
      "2 imported as private drafts. The frame is taking them over now.",
    ]);
    expect(
      deviceScenesImportSummary(
        outcome({
          assigned: 1,
          connected: false,
          imported: [
            { assigned: true, device_scene_id: "clock", name: "Clock", scene_id: "s1", version: 1 },
            {
              assigned: false,
              device_scene_id: "tools",
              name: "Tools",
              not_assigned_reason: "scene_not_allowed",
              scene_id: "s3",
              version: 1,
            },
          ],
          reused: [{ assigned: true, device_scene_id: "photos", name: "Photos", scene_id: "s2", version: 4 }],
          skipped: [{ device_scene_id: "old", name: "Old", reason: "scene_requires_compilation" }],
          skipped_compiled: 2,
          status: "imported",
        }),
      ),
    ).toEqual([
      "2 imported as private drafts, 1 already in your scenes. The frame takes them over when it next connects.",
      "“Tools” is not on the frame: it runs shell commands, which a cloud frame never receives — it is saved as a draft only.",
      "“Old” was left out: it carries Nim, which FrameOS no longer runs — convert it with the Nim converter first.",
      "2 compiled scenes stayed on the frame: compiled scenes were removed in FrameOS 2026.12.0. Convert them with the Nim converter first.",
    ]);
    expect(
      deviceScenesImportSummary(
        outcome({
          assigned: 0,
          imported: [],
          skipped: [{ device_scene_id: "clock", name: "Clock", reason: "daily_scene_limit_exceeded" }],
          status: "partial",
        }),
      )[0],
    ).toBe("No scenes could be imported.");
    // An import shares no keys — a scene that uses one must say so, or it
    // just renders "please provide an API key" with no explanation.
    expect(
      deviceScenesImportSummary(
        outcome({
          imported: [
            {
              assigned: true,
              device_scene_id: "art",
              name: "Art",
              needs_settings_groups: ["unsplash", "openAI"],
              scene_id: "s1",
              version: 1,
            },
          ],
        }),
      ),
    ).toEqual([
      "1 imported as private drafts. The frame is taking them over now.",
      "“Art” uses your openAI, unsplash keys. Importing shares no keys with a frame: allow them per scene in the frame's settings, under Service settings.",
    ]);
    // A code the SPA has no words for is shown, not swallowed.
    expect(deviceSceneSkipReason("some_new_refusal")).toBe("some new refusal");
  });
});

describe("the import flow in framesModel", () => {
  let listing: { device_scenes: CloudDeviceScenes | null; scenes: unknown[] };
  // framesModel lists the fleet as it mounts; the frames come from there, as
  // they do in the workspace, rather than being pushed into the store.
  const frames = ["9101", "9102", "9103"].map(
    (id) => ({ id, name: "Hallway", scenes: [], status: "active" }) as unknown as FrameType,
  );
  const loaded = (id: string) =>
    waitFor(() => expect(framesModel.values.frames[id]).toBeDefined());

  beforeEach(() => {
    testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true };
    testWindow.FRAMEOS_EMBEDDED_NO_BACKEND = true;
    listing = { device_scenes: report(), scenes: [] };
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation(async (input, init) => {
      if (input.endsWith("/device-scenes") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { action: string };
        if (body.action === "import") {
          listing = { device_scenes: report({ status: "imported" }), scenes: [] };
          return Response.json(outcome());
        }
        listing = { device_scenes: report({ status: "dismissed" }), scenes: [] };
        return Response.json({ status: "dismissed" });
      }
      return input === "/api/frames" ? Response.json({ frames }) : Response.json(listing);
    });
    initKea();
    framesModel.mount();
  });

  afterEach(() => {
    delete testWindow.FRAMEOS_APP_CONFIG;
    delete testWindow.FRAMEOS_EMBEDDED_NO_BACKEND;
  });


  it("picks the report up with the scene listing, imports it, and re-reads the listing", async () => {
    await loaded("9101");
    await waitFor(() =>
      expect(framesModel.values.cloudDeviceScenes["9101"]?.status).toBe("ready"),
    );

    framesModel.actions.importCloudDeviceScenes("9101");
    expect(framesModel.values.cloudDeviceScenesBusy["9101"]).toBe("importing");
    await waitFor(() =>
      expect(framesModel.values.cloudDeviceScenes["9101"]?.status).toBe("imported"),
    );
    expect(framesModel.values.cloudDeviceScenesBusy["9101"]).toBeUndefined();
    expect(framesModel.values.cloudDeviceScenesNotices["9101"]).toEqual({
      error: false,
      lines: ["2 imported as private drafts. The frame is taking them over now."],
    });
    const post = apiFetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(post?.[0]).toBe("/api/frames/9101/device-scenes");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ action: "import" });

    framesModel.actions.clearCloudDeviceScenesNotice("9101");
    expect(framesModel.values.cloudDeviceScenesNotices["9101"]).toBeUndefined();
  });

  it("says why an import failed and still re-reads the listing", async () => {
    await loaded("9102");
    apiFetchMock.mockImplementation(async (input, init) =>
      init?.method === "POST"
        ? Response.json({ error: "import_in_progress" }, { status: 409 })
        : input === "/api/frames"
          ? Response.json({ frames })
          : Response.json(listing),
    );
    framesModel.actions.importCloudDeviceScenes("9102");
    await waitFor(() =>
      expect(framesModel.values.cloudDeviceScenesNotices["9102"]?.error).toBe(true),
    );
    expect(framesModel.values.cloudDeviceScenesBusy["9102"]).toBeUndefined();
    await waitFor(() =>
      expect(framesModel.values.cloudDeviceScenes["9102"]?.status).toBe("ready"),
    );
  });

  it("dismissing drops the offer at once", async () => {
    await loaded("9103");
    framesModel.actions.setCloudDeviceScenes("9103", report());
    framesModel.actions.dismissCloudDeviceScenes("9103");
    expect(framesModel.values.cloudDeviceScenesBusy["9103"]).toBe("dismissing");
    await waitFor(() => expect(framesModel.values.cloudDeviceScenes["9103"]).toBeNull());
    expect(framesModel.values.cloudDeviceScenesBusy["9103"]).toBeUndefined();
  });
});

describe("a frame whose own scenes the cloud does not hold", () => {
  it("is never called empty", () => {
    expect(ownScenesHint(133, null)).toMatch(/^This frame has 133 scenes of its own\./);
    expect(ownScenesHint(133, null)).toMatch(/once the frame has sent a copy/);
    expect(ownScenesHint(133, report())).not.toMatch(/once the frame has sent a copy/);
    expect(ownScenesHint(1, null)).toMatch(/^This frame has 1 scene of its own\. .*hold it, so it is not listed/);
  });

  it("asks before any leave the frame, and says what is lost", () => {
    const push = ownScenesQuestion({ count: 133 });
    expect(push.confirmLabel).toBe("Remove 133 scenes");
    expect(push.message).toMatch(/no copy here to bring back/);
    const fits = ownScenesQuestion({ count: 33, fits: 100, max: 250, saved: 100, unsaved: 33 });
    expect(fits.message).toMatch(/^100 scenes are saved in your account now\. 100 would stay on the frame, .* 33 would be removed from it\./);
    expect(fits.message).toMatch(/33 scenes could not be saved\. They have no copy in your account and would be lost\./);
    expect(fits.message).not.toMatch(/can have/);
    const full = ownScenesQuestion({ count: 13, fits: 32, max: 32, saved: 45, unsaved: 0 });
    expect(full.message).toMatch(/This frame can have 32 scenes here\./);
    expect(full.message).not.toMatch(/lost/);
    expect(deviceScenesOfferDetail(report({ scene_count: 133 }))).toMatch(/sent back to the frame/);
    expect(deviceScenesOfferDetail(report({ scene_count: 256 }))).toMatch(/you are asked before any leave the frame/);
    expect(deviceScenesOfferDetail(report())).toMatch(/sent back to the frame/);
  });

  it("sums up the scenes that did not fit in one line", () => {
    const lines = deviceScenesImportSummary(
      outcome({
        imported: Array.from({ length: 93 }, (_, index) => ({
          assigned: false,
          device_scene_id: `d${index}`,
          name: `Scene ${index}`,
          not_assigned_reason: "frame_full",
          scene_id: `s${index}`,
          version: 1,
        })),
        reused: [],
      }),
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(
      "93 scenes are not on the frame, which has as many as it can. They are saved in your account.",
    );
  });

  for (const answer of [true, false]) {
    it(`${answer ? "sends the push again on a yes" : "sends nothing more on a no"}`, async () => {
      const bodies: unknown[] = [];
      apiFetchMock.mockImplementation(async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { replace_own_scenes?: boolean };
        bodies.push(body);
        return body.replace_own_scenes
          ? new Response(JSON.stringify({ ok: true }))
          : new Response(JSON.stringify({ count: 133, error: "frame_has_own_scenes" }), { status: 409 });
      });
      vi.spyOn(window, "confirm").mockReturnValue(answer);
      const install = addCloudFrameStoreScene("frame-1", "store-1");
      if (answer) {
        await expect(install).resolves.toEqual({ alreadyAssigned: false });
        expect(bodies).toEqual([{ scene_id: "store-1" }, { replace_own_scenes: true, scene_id: "store-1" }]);
      } else {
        await expect(install).rejects.toThrow("Nothing was changed: the frame keeps its own scenes.");
        expect(bodies).toHaveLength(1);
      }
    });
  }
});
