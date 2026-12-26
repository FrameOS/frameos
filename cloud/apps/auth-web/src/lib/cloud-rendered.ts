// Frames the cloud renders for (cloud/docs/accounting-todo.md §0.2): the
// paid entitlement `cloud_rendered_frames`, enforced as N frames AND a
// minimum refresh interval, because renders per day is the cost. Its own
// file, free of the plan and ledger imports of usage.ts, because the frame
// hub reads the floor too (it paces a virtual frame's renders).
import { logWarn } from "./log";

// Virtual frames (no hardware: the hub is the device, virtual-frames.ts) and
// the boards below the capability line — no PSRAM, so no on-device renderer:
// ESP32-C3 and the Pico family (embedded_firmware.py: localRenderSupported
// false). Serving one means the control plane renders every frame for it.
// The SQL in countCloudRenderedFramesForAccount mirrors this list; keep both
// in step.
export const cloudRenderedPlatformPrefixes = ["virtual", "esp32-c3", "pico"] as const;

export function hardwareIsCloudRendered(hardware: unknown): boolean {
  if (!hardware || typeof hardware !== "object") {
    return false;
  }
  const record = hardware as { localRenderSupported?: unknown; platform?: unknown };
  if (record.localRenderSupported === false) {
    return true;
  }
  const platform = typeof record.platform === "string" ? record.platform.toLowerCase() : "";
  return cloudRenderedPlatformPrefixes.some((prefix) => platform.startsWith(prefix));
}

// A board with its own runtime (every ESP32-S3) whose owner set `render_mode`
// to "remote" (docs/server-rendering.md): the cloud runs its scenes and hands
// it the packed picture at every pull. The setting the plane keeps decides,
// never the device's word: a board set to remote over its USB console but not
// here is refused at the pull. The SQL in countCloudRenderedFramesForAccount
// reads the same key.
export function settingsRenderOnServer(settings: unknown): boolean {
  return (
    !!settings &&
    typeof settings === "object" &&
    !Array.isArray(settings) &&
    (settings as { render_mode?: unknown }).render_mode === "remote"
  );
}

// Every frame the cloud renders for: a virtual frame, a board without a
// runtime, or a board with one that was set to render on the server.
export function frameIsCloudRendered(frame: { hardware: unknown; settings: unknown }): boolean {
  return hardwareIsCloudRendered(frame.hardware) || settingsRenderOnServer(frame.settings);
}

// Whether keeping `reported` as a frame's hardware has the cloud draw for a
// frame it did not draw for: the one change in what a device says of itself
// that takes one of the plan's cloud-rendered frames. Nothing a device says
// is taken on trust, so such a report is kept only while the plan has a
// place for it (usage.ts reportedHardwareToKeep).
export function reportTakesCloudRenderedPlace(
  frame: { hardware: unknown; settings: unknown },
  reported: unknown,
): boolean {
  return hardwareIsCloudRendered(reported) && !frameIsCloudRendered(frame);
}

// A hardware frame whose scenes run on the cloud (docs/server-rendering.md):
// its scene state and the scene it shows are the plane's
// (frame_server_renders), not what the device says. In remote mode the
// device runs no scene of its own, so the `active_scene` and `states` it
// reports in hello, `state` and the scene ack are stale; the plane writes
// frames.last_state itself when a render commits (server-render.ts), and the
// hub leaves the device's out. A virtual frame is not one of these: the hub's
// own virtual device is its runtime, and its report is the truth.
export function planeKeepsSceneState(frame: { hardware: unknown; settings: unknown }): boolean {
  if (!frameIsCloudRendered(frame)) {
    return false;
  }
  const platform =
    frame.hardware && typeof frame.hardware === "object"
      ? (frame.hardware as { platform?: unknown }).platform
      : undefined;
  return !(typeof platform === "string" && platform.toLowerCase().startsWith("virtual"));
}

// The refresh-interval floor for a cloud-rendered frame (§0.2: 5 minutes).
// Displayed nowhere as a headline number — the plan sells "N frames" — but
// enforced on every settings push to such a frame and by the hub's render
// tick. The hub reads the same variable from its own environment.
export const cloudRenderedMinIntervalSeconds = (() => {
  const raw = process.env.FRAMEOS_CLOUD_RENDERED_MIN_INTERVAL_SECONDS?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  if (raw && (!Number.isInteger(parsed) || parsed < 1)) {
    logWarn("usage.invalid_limit_env", {
      fallback: 300,
      name: "FRAMEOS_CLOUD_RENDERED_MIN_INTERVAL_SECONDS",
      value: raw,
    });
  }
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : 300;
})();

// What a board the cloud renders for holds in place of its scenes
// (docs/server-rendering.md "Nothing to keep on the board"): one scene with
// nothing in it. Its scenes run here, and what they hold (field values, an
// app's settings, a photo album's share link) never goes to the board. One
// and not none: the board's scene store always keeps a scene, and a set of
// one replaces what it had, each scene's kept state with it. The backend
// sends the same one (server_render.py SERVER_RENDERED_BOARD_SCENE); the
// corpus is docs/server-rendered-board-scene.json.
export const serverRenderedBoardScene = Object.freeze({
  edges: [],
  fields: [],
  id: "rendered-on-server",
  name: "Rendered on the server",
  nodes: [],
  settings: { execution: "interpreted" },
});

/**
 * A queued command as a board the cloud renders for receives it
 * (planeKeepsSceneState), from the message it would otherwise get. The board
 * runs no scene: a scene set becomes the empty scene, whole (never a patch
 * against what it holds), a switch loses its state and a scene event its
 * payload, which the plane holds already (holdServerRenderVerb) and the board
 * would only pull on. The checksum and the scene to show stay: the push is
 * acked and shown as before. Everything else goes as it is.
 */
export function messageForServerRenderedBoard(message: Record<string, unknown>): Record<string, unknown> {
  const type = message.type;
  if (type === "set_scenes" || type === "scenes_patch") {
    return {
      id: message.id,
      type: "set_scenes",
      ...(typeof message.checksum === "string" ? { checksum: message.checksum } : {}),
      ...(typeof message.scene_id === "string" && message.scene_id ? { scene_id: message.scene_id } : {}),
      scenes: [serverRenderedBoardScene],
    };
  }
  if (type === "set_current_scene") {
    const { state: _state, ...rest } = message;
    return rest;
  }
  if (type === "scene_event") {
    return { ...message, payload: {} };
  }
  return message;
}
