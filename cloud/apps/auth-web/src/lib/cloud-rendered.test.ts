// What a board the cloud renders for is sent (docs/server-rendering.md
// "Nothing to keep on the board").
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { messageForServerRenderedBoard, reportTakesCloudRenderedPlace, serverRenderedBoardScene } from "./cloud-rendered";

// Which of a device's hardware reports takes one of the plan's cloud-rendered
// frames (usage.ts reportedHardwareToKeep asks the plan before keeping one).
describe("reportTakesCloudRenderedPlace", () => {
  const s3 = { hardware: { platform: "esp32-s3" }, settings: {} };

  it("is a report that has the cloud draw for a frame it did not draw for", () => {
    expect(reportTakesCloudRenderedPlace(s3, { platform: "esp32-c3" })).toBe(true);
    expect(reportTakesCloudRenderedPlace(s3, { platform: "ESP32-C3-generic" })).toBe(true);
    expect(reportTakesCloudRenderedPlace(s3, { platform: "pico2w" })).toBe(true);
    expect(reportTakesCloudRenderedPlace(s3, { localRenderSupported: false, platform: "esp32-s3" })).toBe(true);
    // A frame the plane knows nothing of yet (enrolled without a report).
    expect(reportTakesCloudRenderedPlace({ hardware: null, settings: null }, { platform: "esp32-c3" })).toBe(true);
  });

  it("is not a report from a frame that has its place already", () => {
    const c3 = { hardware: { platform: "esp32-c3" }, settings: {} };
    expect(reportTakesCloudRenderedPlace(c3, { platform: "esp32-c3", width: 400 })).toBe(false);
    // One place a frame, however many reasons: an S3 set to render on the
    // server whose board then says it has no renderer.
    const remote = { hardware: { platform: "esp32-s3" }, settings: { render_mode: "remote" } };
    expect(reportTakesCloudRenderedPlace(remote, { localRenderSupported: false, platform: "esp32-s3" })).toBe(false);
  });

  it("is not a report of a board with its own renderer, whatever else it says", () => {
    expect(reportTakesCloudRenderedPlace(s3, { platform: "esp32-s3", width: 800 })).toBe(false);
    expect(reportTakesCloudRenderedPlace(s3, { localRenderSupported: true, platform: "rpios" })).toBe(false);
    // Remote by its own console is not the plane's setting (settingsRenderOnServer).
    expect(reportTakesCloudRenderedPlace(s3, { platform: "esp32-s3", renderMode: "remote" })).toBe(false);
    expect(reportTakesCloudRenderedPlace(s3, null)).toBe(false);
    expect(reportTakesCloudRenderedPlace(s3, "esp32-c3")).toBe(false);
    // Back to a board with a renderer frees a place and takes none.
    expect(reportTakesCloudRenderedPlace({ hardware: { platform: "esp32-c3" }, settings: {} }, { platform: "esp32-s3" })).toBe(false);
  });
});

describe("serverRenderedBoardScene", () => {
  it("is the corpus the backend sends too", () => {
    const corpus = JSON.parse(
      readFileSync(new URL("../../../../../docs/server-rendered-board-scene.json", import.meta.url), "utf8"),
    ) as { scene: unknown };
    expect(serverRenderedBoardScene).toEqual(corpus.scene);
  });
});

describe("messageForServerRenderedBoard", () => {
  const scene = { fields: [{ name: "token", value: "field-secret" }], id: "a", nodes: [] };

  it("sends a scene set, whole or a patch, as the empty scene under its checksum", () => {
    const whole = messageForServerRenderedBoard({
      checksum: "set-1",
      id: "c1",
      preview: { scene, scene_id: "a" },
      scene_id: "a",
      scenes: [scene],
      state: { token: "state-secret" },
      type: "set_scenes",
    });
    expect(whole).toEqual({ checksum: "set-1", id: "c1", scene_id: "a", scenes: [serverRenderedBoardScene], type: "set_scenes" });
    const patch = messageForServerRenderedBoard({
      base_checksum: "set-1",
      checksum: "set-2",
      id: "c2",
      order: ["a"],
      put: [scene],
      type: "scenes_patch",
    });
    expect(patch).toEqual({ checksum: "set-2", id: "c2", scenes: [serverRenderedBoardScene], type: "set_scenes" });
    expect(JSON.stringify([whole, patch])).not.toMatch(/secret/);
  });

  it("drops a switch's state and an event's payload, and leaves every other verb", () => {
    expect(
      messageForServerRenderedBoard({ id: "c3", scene_id: "a", state: { token: "state-secret" }, type: "set_current_scene" }),
    ).toEqual({ id: "c3", scene_id: "a", type: "set_current_scene" });
    expect(
      messageForServerRenderedBoard({ id: "c4", name: "setSceneState", payload: { state: { token: "s" } }, type: "scene_event" }),
    ).toEqual({ id: "c4", name: "setSceneState", payload: {}, type: "scene_event" });
    const settings = { id: "c5", settings: { interval: 600 }, type: "set_settings" };
    expect(messageForServerRenderedBoard(settings)).toBe(settings);
  });
});
