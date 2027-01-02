// A standalone ESP32 set up by flash.frameos.net
// (cloud-frontend/src/flasher/standalone.ts, cloud/docs/flasher.md): what the
// console is told, in what order, and which scenes the frame starts with.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  flasherSampleIndex,
  type FlasherLayout,
  type FlasherSample,
} from "../../../../../../cloud-frontend/src/flasher/sampleCatalog";
import { readRepoScenes } from "../../../../../../frontend/scripts/repoScenes.mjs";
import { BOARD_KEYS } from "../../../../../../frontend/src/generated/boardKeys.gen";
import {
  SCENE_APP_FIRST_RUNTIME,
  sceneAppEdges,
  sceneAppNodes,
} from "../../../../../../frontend/src/utils/sceneApp";
import { esp32SceneStoreScenes, esp32SceneStoreScenesFor } from "../../lib/scenes-patch";
import {
  accountLinkSettings,
  CUSTOM_BOARD,
  LAYOUT_PLACES,
  STANDALONE_MAX_SCENES,
  STANDALONE_MAX_SCENES_BEFORE,
  STANDALONE_MAX_SCENES_SINCE,
  TOUCH_PRESETS,
  boardFromQuery,
  boardLayoutPicks,
  boardLayouts,
  boardScenePresets,
  defaultScenePreset,
  flasherLayoutGroups,
  pickedSceneCount,
  pickedScenes,
  pickedScenesProblem,
  pinSpecProblem,
  presetLayoutPicks,
  presetPicks,
  samplesForBoard,
  sceneUploadSeconds,
  standaloneBoard,
  standaloneBoardKind,
  standaloneBoards,
  scenesForRelease,
  standaloneHostname,
  standaloneMaxScenes,
  standaloneProblem,
  standaloneProvisioning,
  standaloneSceneRoom,
  starterSceneSet,
  withLayoutsPicked,
  type StandaloneChoices,
} from "../../../../../../cloud-frontend/src/flasher/standalone";
import {
  BEST_FOR_BOARD,
  CONNECTED_APPS,
  DASHBOARD_SCENES,
  PRESET_LAYOUTS,
  REAL_APPS,
  ROUND_BOARDS,
} from "../../../../../../cloud-frontend/src/flasher/scenePicks";
import { storeCoversFromListing } from "../../../../../../cloud-frontend/src/flasher/sampleList";
import { EMBEDDED_PRESETS_WITH_MICROPHONE } from "../../../../../../frontend/src/utils/voiceChat";

function choices(overrides: Partial<StandaloneChoices> = {}): StandaloneChoices {
  return {
    board: "seeed_reterminal_e1002",
    panel: "",
    pins: "",
    name: "Kitchen frame",
    timeZone: "Europe/Brussels",
    wifi: { ssid: "Home", password: "hunter2" },
    ...overrides,
  };
}

describe("standalone boards", () => {
  it("offers the ESP32-S3 presets and nothing a frame would need a plane to draw for", () => {
    const keys = standaloneBoards.map((board) => board.key);
    expect(keys).toContain("seeed_reterminal_e1002");
    expect(keys).toContain("seeed_sensecap_indicator_d1");
    expect(keys).toContain("seeed_xiao_ee04");
    // The X4 Pro is an S3 with PSRAM, unlike the X4: it runs on its own.
    expect(keys).toContain("xteink_x4_pro");
    // The RLCD-4.2's reflective LCD is a 1-bit panel and a fast one: an LCD.
    expect(standaloneBoards.find((board) => board.key === "waveshare_esp32_s3_rlcd_4_2")).toMatchObject({
      platform: "esp32-s3",
      panelSelectable: false,
      touch: false,
      fast: true,
      flashSize: "16MB",
    });
    // Good Display's 13.3" board: its own panel, an e-paper that refreshes slowly.
    expect(standaloneBoards.find((board) => board.key === "gooddisplay_esp32_133c02")).toMatchObject({
      platform: "esp32-s3",
      panelSelectable: false,
      defaultPanel: "EPD_13in3e",
      touch: false,
      fast: false,
      flashSize: "16MB",
    });
    // Seeed's 7.09" kit: the EE02 with a smaller panel of as many pixels.
    expect(standaloneBoards.find((board) => board.key === "seeed_xiao_ee02_7in09")).toMatchObject({
      platform: "esp32-s3",
      panelSelectable: false,
      defaultPanel: "EPD_13in3e",
      touch: false,
      fast: false,
      flashSize: "16MB",
    });
    // The ESP-Mosaico is an ESP32-S31, flashed with that chip's own image.
    expect(standaloneBoards.find((board) => board.key === "espressif_esp_mosaico")?.platform).toBe("esp32-s31");
    expect(standaloneBoards.find((board) => board.key === "seeed_reterminal_e1002")?.platform).toBe("esp32-s3");
    // A C3 or a Pico is a thin client.
    for (const thin of ["trmnl_og", "trmnl_bwry", "xteink_x4", "picpak", "esp32_c3_042_oled"]) {
      expect(keys).not.toContain(thin);
    }
    expect(keys.some((key) => key.startsWith("pimoroni"))).toBe(false);
  });

  it("reads a ?board= link", () => {
    expect(boardFromQuery("?board=seeed_reterminal_e1002")).toBe("seeed_reterminal_e1002");
    expect(boardFromQuery("?board=custom")).toBe(CUSTOM_BOARD);
    expect(boardFromQuery("?board=xteink_x4_pro")).toBe("xteink_x4_pro");
    expect(boardFromQuery("?board=espressif_esp_mosaico")).toBe("espressif_esp_mosaico");
    expect(boardFromQuery("?board=trmnl_og")).toBeNull();
    expect(boardFromQuery("")).toBeNull();
  });
});

describe("standaloneProvisioning", () => {
  it("sends the board bundle first, then what overrides it, and no plane", () => {
    const plan = standaloneProvisioning(choices());
    expect(plan.settings).toEqual([
      { key: "hardware", value: "seeed_reterminal_e1002", secret: false },
      { key: "hostname", value: "kitchen-frame", secret: false },
      { key: "time_zone", value: "Europe/Brussels", secret: false },
      { key: "layout", value: "-", secret: false },
    ]);
    expect(plan.wifi).toEqual({ ssid: "Home", password: "hunter2" });
    const keys = plan.settings.map((setting) => setting.key as string);
    for (const plane of ["backend", "api_key", "cloud_url", "claim_token"]) {
      expect(keys).not.toContain(plane);
    }
  });

  it("holds the Sticky at its rotation and a carrier board to its panel", () => {
    expect(standaloneProvisioning(choices({ board: "seeed_reterminal_sticky" })).settings[1]).toEqual({
      key: "rotate",
      value: "270",
      secret: false,
    });
    const carrier = standaloneProvisioning(choices({ board: "seeed_xiao_ee04", panel: "EPD_7in3e" })).settings;
    expect(carrier.slice(0, 2)).toEqual([
      { key: "hardware", value: "seeed_xiao_ee04", secret: false },
      { key: "panel", value: "EPD_7in3e", secret: false },
    ]);
  });

  it("asks an X4 Pro's glass which it is, and names a batch's controller only when picked", () => {
    const x4 = standaloneBoards.find((board) => board.key === "xteink_x4_pro")!;
    expect(x4.panelSelectable).toBe(true);
    expect(x4.defaultPanel).toBe("EPD_4in26_X4PRO");
    expect(x4.panelChoices.map((choice) => choice.key)).toEqual([
      "EPD_4in26_X4PRO",
      "EPD_4in26",
      "EPD_4in26_UC8179",
      "EPD_4in26_UC8279",
    ]);
    // The default panel is the board's own: no `set panel` for it.
    const asked = standaloneProvisioning(choices({ board: "xteink_x4_pro", panel: "EPD_4in26_X4PRO" })).settings;
    expect(asked.map((setting) => setting.key)).not.toContain("panel");
    const named = standaloneProvisioning(choices({ board: "xteink_x4_pro", panel: "EPD_4in26_UC8279" })).settings;
    expect(named.slice(0, 2)).toEqual([
      { key: "hardware", value: "xteink_x4_pro", secret: false },
      { key: "panel", value: "EPD_4in26_UC8279", secret: false },
    ]);
    // Every other board picks from every panel.
    expect(standaloneBoards.find((board) => board.key === "seeed_xiao_ee04")!.panelChoices).toEqual([]);
  });

  it("offers a 7.5\" V2 in 4 grays unless black and white is picked", () => {
    for (const key of ["trmnl_og_diy_kit", "seeed_reterminal_e1001"]) {
      const board = standaloneBoards.find((candidate) => candidate.key === key)!;
      expect(board.panelSelectable).toBe(true);
      expect(board.panelChoices.map((choice) => choice.key)).toEqual(["EPD_7in5_V2_gray", "EPD_7in5_V2"]);
      const own = standaloneProvisioning(choices({ board: key, panel: "EPD_7in5_V2_gray" })).settings;
      expect(own.map((setting) => setting.key)).not.toContain("panel");
      const mono = standaloneProvisioning(choices({ board: key, panel: "EPD_7in5_V2" })).settings;
      expect(mono.slice(0, 2)).toEqual([
        { key: "hardware", value: key, secret: false },
        { key: "panel", value: "EPD_7in5_V2", secret: false },
      ]);
    }
  });

  it("wires any other S3 by its panel, the XIAO's pins unless told", () => {
    const custom = standaloneProvisioning(choices({ board: CUSTOM_BOARD, panel: "EPD_7in5_V2" })).settings;
    expect(custom[0]).toEqual({ key: "panel", value: "EPD_7in5_V2", secret: false });
    expect(custom.map((setting) => setting.key)).not.toContain("pins");
    const pinned = standaloneProvisioning(
      choices({ board: CUSTOM_BOARD, panel: "EPD_7in5_V2", pins: "rst=5, dc=4,cs=3" })
    ).settings;
    expect(pinned[1]).toEqual({ key: "pins", value: "rst=5,dc=4,cs=3", secret: false });
  });

  it("makes the layout picked the frame's own choice, and none a choice too", () => {
    // The home (the scene switcher a tap board opens on) wears the frame's
    // choice alone, never the layout the scenes name.
    const sticky = standaloneProvisioning(choices({ board: "seeed_reterminal_sticky" }), {
      id: "layout-reterminal-sticky",
    }).settings;
    expect(sticky[sticky.length - 1]).toEqual({ key: "layout", value: "layout-reterminal-sticky", secret: false });
    // A flash leaves /state, and a choice from before with it: "-" puts each
    // scene's own back.
    const none = standaloneProvisioning(choices(), null).settings;
    expect(none[none.length - 1]).toEqual({ key: "layout", value: "-", secret: false });
  });

  it("joins no network when given none", () => {
    expect(standaloneProvisioning(choices({ wifi: null })).wifi).toBeNull();
  });

  it("says what is missing", () => {
    expect(standaloneProblem(choices({ board: "" }))).toMatch(/Choose a board/);
    expect(standaloneProblem(choices({ board: CUSTOM_BOARD }))).toMatch(/panel/);
    expect(standaloneProblem(choices({ board: CUSTOM_BOARD, panel: "EPD_7in5_V2", pins: "rst five" }))).toMatch(/pin as name=GPIO/);
    expect(standaloneProblem(choices({ wifi: { ssid: "Home\nx", password: "" } }))).toMatch(/Wi-Fi/);
    expect(standaloneProblem(choices())).toBeNull();
    expect(pinSpecProblem("")).toBeNull();
  });

  it("makes a DHCP hostname of the name", () => {
    expect(standaloneHostname("Kitchen Frame")).toBe("kitchen-frame");
    expect(standaloneHostname("  ***  ")).toBe("frameos");
    expect(standaloneHostname("a".repeat(40))).toHaveLength(31);
  });
});

// cloud/docs/flasher.md "A frame for a FrameOS Cloud account": the claim code
// the person approved in the cloud's own window (flasher-cloud-link.test.ts,
// flasher-cloud-form.test.tsx).
describe("standaloneProvisioning for a frame of an account", () => {
  const cloud = "https://cloud.example";
  const choices = {
    board: "seeed_reterminal_e1002",
    name: "Kitchen",
    panel: "",
    pins: "",
    timeZone: "Europe/Brussels",
    wifi: { password: "secret", ssid: "Home" },
  };

  it("has no cloud in it for a frame with no account", () => {
    const keys = standaloneProvisioning(choices, { id: "layout-reterminal" }).settings.map((setting) => setting.key);
    expect(keys).not.toContain("cloud_url");
    expect(keys).not.toContain("claim_token");
  });

  it("gets the cloud's address and the claim code, a secret, after everything else", () => {
    const plan = standaloneProvisioning(choices, null);
    // No layout of the frame's own: what its scenes wear is the account's.
    expect(plan.settings.at(-1)).toEqual({ key: "layout", secret: false, value: "-" });
    expect(plan.settings[0]).toMatchObject({ key: "hardware", value: "seeed_reterminal_e1002" });
    expect(plan.wifi).toEqual({ password: "secret", ssid: "Home" });
    // Either key starts the board's cloud link: the address first.
    expect(accountLinkSettings(cloud, "FRCT_abcdefghijklmnop")).toEqual([
      { key: "cloud_url", secret: false, value: cloud },
      { key: "claim_token", secret: true, value: "FRCT_abcdefghijklmnop" },
    ]);
  });
});

describe("starterSceneSet", () => {
  const store = [{ id: "scene-store", default: true }];
  const clock = [{ id: "clock" }];
  const layoutAndScene = [{ id: "a-layout", settings: { isLayout: true } }, { id: "flip-clock", default: true }];

  it("boots a board of keys into the first picked scene that is not the store", () => {
    const scenes = starterSceneSet([clock, store], { touch: false });
    expect(scenes.map((scene) => scene.id)).toEqual(["scene-store", "clock"]);
    expect(scenes.filter((scene) => scene.default).map((scene) => scene.id)).toEqual(["clock"]);
    // What was fetched is left as it was.
    expect(store[0]).toEqual({ id: "scene-store", default: true });
  });

  it("never marks a layout", () => {
    const scenes = starterSceneSet([store, layoutAndScene], { touch: false });
    expect(scenes.filter((scene) => scene.default).map((scene) => scene.id)).toEqual(["flip-clock"]);
  });

  it("shows the store when it is all there is", () => {
    expect(starterSceneSet([store], { touch: false })).toEqual([{ id: "scene-store", default: true }]);
  });

  it("marks nothing on a board that takes taps: it opens on its scene list", () => {
    const scenes = starterSceneSet([store, clock, layoutAndScene], { touch: true });
    expect(scenes.some((scene) => "default" in scene)).toBe(false);
  });

  it("puts every scene in the layout picked, as a plane installs one, and sends it after the store", () => {
    const layout = { id: "layout-reterminal-sticky", settings: { isLayout: true }, default: true };
    const scenes = starterSceneSet([clock, store], { touch: false }, [layout], layout.id);
    expect(scenes.map((scene) => scene.id)).toEqual(["scene-store", "layout-reterminal-sticky", "clock"]);
    expect(scenes.map((scene) => scene.layout)).toEqual([
      { sceneId: "layout-reterminal-sticky" },
      undefined,
      { sceneId: "layout-reterminal-sticky" },
    ]);
    // A layout is never what a frame boots to.
    expect(scenes.filter((scene) => scene.default).map((scene) => scene.id)).toEqual(["clock"]);
    expect(clock[0]).toEqual({ id: "clock" });
    expect(starterSceneSet([clock, store], { touch: false }).some((scene) => "layout" in scene)).toBe(false);
  });
});

describe("scenesForRelease", () => {
  // Most samples are one app (docs/scene-apps.md): the firmware the flasher
  // writes reads that from SCENE_APP_FIRST_RUNTIME on, and an older one would
  // show a scene with nothing in it.
  const clock = { id: "clock", app: "face", apps: { face: { sources: { "app.tsx": "" } } }, fields: [] };
  const graph = { id: "chart", nodes: [{ id: "n", type: "event", data: { keyword: "render" } }], edges: [] };

  it("sends a release from before `app` the graph a one-app scene stands for", () => {
    for (const release of ["v2026.12.2", "2026.11.17", "", null, undefined]) {
      const [sent, kept] = scenesForRelease([clock, graph], release) as Record<string, unknown>[];
      expect("app" in sent!, String(release)).toBe(false);
      expect(sent!.nodes, String(release)).toEqual(sceneAppNodes("face"));
      expect(sent!.edges, String(release)).toEqual(sceneAppEdges());
      expect(sent!.apps, String(release)).toEqual(clock.apps);
      expect(kept, String(release)).toEqual(graph);
    }
    // What was fetched is left as it was.
    expect(clock).toEqual({ id: "clock", app: "face", apps: { face: { sources: { "app.tsx": "" } } }, fields: [] });
  });

  it("sends a release that reads `app` the scenes as they are written", () => {
    expect(SCENE_APP_FIRST_RUNTIME).toBe("2026.12.3");
    for (const release of ["v2026.12.3", "2026.12.10", "v2027.1.0"]) {
      const scenes = [clock, graph];
      expect(scenesForRelease(scenes, release), release).toBe(scenes);
    }
  });
});

describe("the layout picked for a board", () => {
  const layout = (name: string, extra: Partial<FlasherLayout> = {}): FlasherLayout => ({
    name,
    title: name,
    description: "",
    id: name.toLowerCase(),
    desktop: false,
    devices: [],
    bytes: 20 * 1024,
    file: `${name}.json`,
    thumb: `${name}.jpg`,
    since: null,
    ...extra,
  });
  const layouts = [
    layout("reTerminal", { devices: ["seeed_reterminal_e1001", "seeed_reterminal_e1002", "seeed_reterminal_e1004"] }),
    layout("Table of Contents", { devices: ["seeed_reterminal_sticky", "xteink_x4_pro"], since: "2026.12.8" }),
    layout("Pocket apps", { devices: ["seeed_reterminal_sticky", "xteink_x4_pro"] }),
    layout("Windows 98", { desktop: true }),
    layout("Top bar"),
  ];

  it("starts a board with every layout made for it, the first the default, and any other board with none", () => {
    const pocket = { picked: ["Table of Contents", "Pocket apps"], worn: "Table of Contents" };
    expect(boardLayoutPicks("seeed_reterminal_sticky", layouts)).toEqual(pocket);
    expect(boardLayoutPicks("xteink_x4_pro", layouts)).toEqual(pocket);
    expect(boardLayoutPicks("seeed_reterminal_e1002", layouts)).toEqual({ picked: ["reTerminal"], worn: "reTerminal" });
    expect(boardLayoutPicks("seeed_sensecap_indicator", layouts)).toEqual({ picked: [], worn: "" });
    expect(boardLayoutPicks("", layouts)).toEqual({ picked: [], worn: "" });
  });

  it("starts no board on more layouts than a preset keeps places for", () => {
    const { layouts: offered } = repoSampleIndex();
    for (const { key } of standaloneBoards) {
      expect(boardLayoutPicks(key, offered).picked.length, key).toBeLessThanOrEqual(LAYOUT_PLACES);
    }
  });

  it("leaves out a layout the release written is too old for", () => {
    expect(boardLayoutPicks("xteink_x4_pro", layouts, "v2026.12.7")).toEqual({ picked: ["Pocket apps"], worn: "Pocket apps" });
    expect(boardLayoutPicks("xteink_x4_pro", layouts, "v2026.12.8").worn).toBe("Table of Contents");
  });

  it("keeps the default while it is ticked, and makes the first ticked one when it goes", () => {
    const none = { picked: [], worn: "" };
    expect(withLayoutsPicked(none, ["A"])).toEqual({ picked: ["A"], worn: "A" });
    expect(withLayoutsPicked({ picked: ["A"], worn: "A" }, ["A", "B"]).worn).toBe("A");
    expect(withLayoutsPicked({ picked: ["A", "B"], worn: "A" }, ["B"]).worn).toBe("B");
    expect(withLayoutsPicked({ picked: ["B"], worn: "B" }, [])).toEqual(none);
    // "No layout" chosen as the default stays chosen beside another tick.
    expect(withLayoutsPicked({ picked: ["A"], worn: "" }, ["A", "B"]).worn).toBe("");
  });

  it("sends every layout ticked, and the scenes wear the default alone", () => {
    const store = [{ id: "scene-store" }];
    const clock = [{ id: "clock" }];
    const two = [{ id: "contents", settings: { isLayout: true } }, { id: "pocket", settings: { isLayout: true } }];
    const scenes = starterSceneSet([clock, store], { touch: true }, two, "contents");
    expect(scenes.map((scene) => scene.id)).toEqual(["scene-store", "contents", "pocket", "clock"]);
    expect(scenes.map((scene) => scene.layout)).toEqual([
      { sceneId: "contents" }, undefined, undefined, { sceneId: "contents" },
    ]);
    const bare = starterSceneSet([clock, store], { touch: true }, two);
    expect(bare).toHaveLength(4);
    expect(bare.some((scene) => "layout" in scene)).toBe(false);
  });

  it("offers a board the layouts made for it and those made for any board, grouped", () => {
    expect(boardLayouts("seeed_reterminal_sticky", layouts).map((entry) => entry.name)).toEqual([
      "Table of Contents",
      "Pocket apps",
      "Windows 98",
      "Top bar",
    ]);
    expect(flasherLayoutGroups("seeed_reterminal_sticky", layouts).map((group) => group.title)).toEqual([
      "Premium layouts",
      "Desktops",
      "Full screen",
    ]);
    // No group of its own for a board nothing was made for.
    expect(flasherLayoutGroups("seeed_sensecap_indicator", layouts).map((group) => group.title)).toEqual([
      "Desktops",
      "Full screen",
    ]);
  });

  it("counts the layouts' bytes and a scene each", () => {
    const store: FlasherSample = {
      name: "Scene store",
      title: "Scene store",
      description: "",
      category: "System",
      needs: [],
      bytes: 60 * 1024,
      scenes: 1,
      file: "scene-store.json",
      thumb: null,
      store: true,
    };
    const samples = [store];
    const chosen = pickedScenes(samples, [], [layouts[1]!]);
    expect(chosen.bytes).toBe(80 * 1024);
    expect(chosen.scenes).toBe(1);
    expect(pickedSceneCount(chosen)).toBe(2);
    expect(pickedSceneCount(pickedScenes(samples, []))).toBe(1);
  });
});

describe("the boards' screens", () => {
  it("takes taps on exactly the boards whose firmware event map swipes", () => {
    // A standalone frame runs the event map its firmware has for its preset.
    // Every board's map, generated from the backend's presets
    // (frameos/tools/generate_board_keys.py): the firmware's copy is the same.
    const swiping = Object.entries(BOARD_KEYS)
      .filter(([, keys]) => keys.eventMap.some((rule) => rule.event === "edgeSwipe"))
      .map(([key]) => key);
    expect(swiping.length).toBeGreaterThan(3);
    expect(new Set(swiping)).toEqual(TOUCH_PRESETS);
    for (const option of standaloneBoards) {
      expect(option.touch).toBe(TOUCH_PRESETS.has(option.key));
    }
  });

  it("knows a fast screen, a microphone and the flash of each board", () => {
    expect(standaloneBoardKind("seeed_sensecap_indicator_d1")).toEqual({
      touch: true,
      fast: true,
      microphone: false,
      flashSize: "8MB",
    });
    expect(standaloneBoardKind("seeed_reterminal_sticky")).toEqual({
      touch: true,
      fast: false,
      microphone: true,
      flashSize: "32MB",
    });
    expect(standaloneBoardKind("seeed_reterminal_e1002")).toEqual({
      touch: false,
      fast: false,
      microphone: true,
      flashSize: "32MB",
    });
    expect(standaloneBoardKind("espressif_esp_mosaico")).toEqual({
      touch: true,
      fast: true,
      microphone: true,
      flashSize: "16MB",
    });
    expect(standaloneBoardKind(CUSTOM_BOARD)).toEqual({ touch: false, fast: false, microphone: false, flashSize: null });
    expect(standaloneBoardKind("")).toEqual({ touch: false, fast: null, microphone: false, flashSize: null });
  });

  it("knows a microphone from the one list of them (voiceChat.ts)", () => {
    for (const board of standaloneBoards) {
      expect(board.microphone).toBe((EMBEDDED_PRESETS_WITH_MICROPHONE as readonly string[]).includes(board.key));
    }
    // A PDM microphone (the reTerminals) and a codec's (the PhotoPainter).
    expect(standaloneBoardKind("seeed_reterminal_e1003").microphone).toBe(true);
    expect(standaloneBoardKind("waveshare_esp32_s3_photopainter").microphone).toBe(true);
    // The 13.3" E1004 has none.
    expect(standaloneBoardKind("seeed_reterminal_e1004").microphone).toBe(false);
  });

  it("keeps a share of /state for scenes, by layout", () => {
    expect(standaloneSceneRoom({ touch: false, fast: false, microphone: false, flashSize: "32MB" })).toEqual({
      bytes: Math.floor(24 * 1024 * 1024 * 0.7),
      flashSize: "32MB",
      assumed: false,
    });
    expect(standaloneSceneRoom({ touch: false, fast: false, microphone: false, flashSize: "16MB" }).bytes).toBe(
      Math.floor(8 * 1024 * 1024 * 0.7),
    );
    // Another S3 board: counted as the smallest layout until esptool reads it.
    expect(standaloneSceneRoom({ touch: false, fast: false, microphone: false, flashSize: null })).toEqual({
      bytes: Math.floor(1024 * 1024 * 0.7),
      flashSize: "8MB",
      assumed: true,
    });
  });
});

/** The samples as cloud-frontend/build.mjs reads them. */
function repoSampleIndex() {
  // Both shelves, as cloud-frontend/build.mjs reads them.
  const root = fileURLToPath(new URL("../../../../../../repo/scenes/", import.meta.url));
  return flasherSampleIndex(
    ["samples", "gallery"].flatMap((shelf) =>
      readdirSync(join(root, shelf), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => ({
          name: entry.name,
          title: entry.name,
          description: "",
          hasImage: true,
          frameosVersion: JSON.parse(readFileSync(join(root, shelf, entry.name, "template.json"), "utf8")).frameosVersion,
          scenes: readRepoScenes(join(root, shelf, entry.name, "scenes.json")),
        })),
    ),
  );
}

describe("the scenes to start with", () => {
  function sample(name: string, overrides: Partial<FlasherSample> = {}): FlasherSample {
    return {
      name,
      title: name,
      description: "",
      category: "Clocks & time",
      needs: [],
      bytes: 10 * 1024,
      scenes: 1,
      file: `${name.toLowerCase().replace(/\W+/g, "-")}.json`,
      thumb: null,
      store: false,
      ...overrides,
    };
  }
  const samples = [
    sample("Scene store", { store: true, category: "Notes & tools", needs: ["touch"], bytes: 64 * 1024 }),
    sample("Clock"),
    sample("Weather", { category: "Weather" }),
    sample("Word clock"),
    sample("Year progress"),
    sample("Files", { category: "Notes & tools", needs: ["touch", "keys"] }),
    sample("Code editor", { category: "System", needs: ["touch", "keys"] }),
    sample("Calculator", { category: "Notes & tools", needs: ["touch"] }),
    sample("Snake", { category: "Games", needs: ["touch", "keys"] }),
    sample("Star shooter", { category: "Games", needs: ["fast", "touch"] }),
    sample("Touch test", { category: "Demos & examples", needs: ["touch"] }),
    sample("Big photo", { category: "Photos", bytes: 700 * 1024 }),
  ];
  const paper = { touch: false, fast: false, microphone: false, flashSize: "32MB" };
  const stickyKind = { touch: true, fast: false, microphone: true, flashSize: "32MB" };
  const lcd = { touch: true, fast: true, microphone: false, flashSize: "16MB" };
  const small = { touch: false, fast: false, microphone: false, flashSize: "8MB" };

  it("starts a board of keys on the store, a clock and a few calm scenes", () => {
    expect(defaultScenePreset()).toBe("starter");
    expect(presetPicks("starter", samples, paper).picked).toEqual([
      "Scene store",
      "Clock",
      "Weather",
      "Word clock",
      "Year progress",
    ]);
  });

  it("starts a touch board with the frame's tools", () => {
    expect(presetPicks("starter", samples, stickyKind).picked).toEqual([
      "Scene store",
      "Clock",
      "Weather",
      "Code editor",
      "Files",
      "Calculator",
    ]);
  });

  it("ticks what is used by hand on an LCD, and leaves the demos out", () => {
    expect(presetPicks("interactive", samples, lcd).picked).toEqual([
      "Scene store",
      "Files",
      "Code editor",
      "Calculator",
      "Snake",
      "Star shooter",
    ]);
  });

  it("ticks what looks good on a wall for e-paper, every AI gallery among it", () => {
    expect(presetPicks("paper", samples, paper).picked).toEqual([
      "Scene store",
      "Weather",
      "Year progress",
      "Word clock",
    ]);
    const { samples: offered } = repoSampleIndex();
    const { picked, noRoom } = presetPicks("paper", offered, paper);
    expect(picked).toEqual(["Scene store", ...DASHBOARD_SCENES]);
    expect(noRoom).toEqual([]);
    const galleries = readdirSync(fileURLToPath(new URL("../../../../../../repo/scenes/gallery/", import.meta.url)), {
      withFileTypes: true,
    }).filter((entry) => entry.isDirectory());
    expect(galleries.length).toBeGreaterThan(0);
    expect(picked).toEqual(expect.arrayContaining(galleries.map((entry) => entry.name)));
  });

  it("starts each set on a layout the board can wear", () => {
    const { layouts } = repoSampleIndex();
    const titles = (preset: Parameters<typeof presetLayoutPicks>[0], board: string, release: string | null = null) =>
      presetLayoutPicks(preset, board, layouts, release).picked.map((name) => name.replace(/ layout$/, ""));
    const sticky = "seeed_reterminal_sticky";
    expect(titles("best", sticky)).toEqual(["Table of Contents", "Pocket apps"]);
    expect(titles("apps", sticky)).toEqual(["Pocket apps"]);
    expect(titles("starter", sticky)).toEqual(["Pocket apps"]);
    expect(titles("interactive", sticky)).toEqual(["Pocket apps"]);
    expect(titles("paper", sticky)).toEqual(["Table of Contents"]);
    expect(titles("store", sticky)).toEqual([]);
    for (const preset of ["apps", "starter", "interactive", "paper", "store"] as const) {
      expect(titles(preset, "seeed_reterminal_e1002"), preset).toEqual(["reTerminal"]);
    }
    // Pocket apps suits a board no layout is made for too, but not a round glass.
    for (const board of ["seeed_sensecap_indicator_d1", "elecrow_crowpanel_epd_4in2", CUSTOM_BOARD]) {
      for (const preset of ["apps", "starter", "interactive"] as const) {
        expect(titles(preset, board), `${preset} ${board}`).toEqual(["Pocket apps"]);
      }
      expect(titles("paper", board), board).toEqual(["Front page"]);
      expect(titles("store", board), board).toEqual([]);
      expect(presetLayoutPicks("everything", board, layouts).worn, board).toBe("Pocket apps layout");
    }
    for (const board of ROUND_BOARDS) {
      expect(standaloneBoard(board), board).not.toBeNull();
      expect(titles("starter", board), board).toEqual([]);
      expect(presetLayoutPicks("everything", board, layouts).worn, board).toBe("");
    }
    // The release written is too old for Table of Contents; and no board picked yet.
    expect(titles("paper", sticky, "v2026.12.7")).toEqual(["Pocket apps"]);
    expect(titles("starter", "")).toEqual([]);
    expect(Object.values(PRESET_LAYOUTS).flat().filter((id) => !layouts.some((entry) => entry.id === id))).toEqual([]);
  });

  it("fills Everything with the layouts too, on every board", () => {
    const { samples: offered, layouts } = repoSampleIndex();
    for (const board of [...standaloneBoards.map(({ key }) => key), CUSTOM_BOARD]) {
      const kind = standaloneBoardKind(board);
      for (const most of [STANDALONE_MAX_SCENES_BEFORE, STANDALONE_MAX_SCENES]) {
        const { picked, worn } = presetLayoutPicks("everything", board, layouts);
        const chosen = layouts.filter((entry) => picked.includes(entry.name));
        expect(chosen.length, board).toBeGreaterThan(5);
        const own = boardLayoutPicks(board, layouts).worn;
        if (own) {
          expect(worn, board).toBe(own);
        }
        if (kind.flashSize !== "8MB" && board !== CUSTOM_BOARD) {
          expect(chosen, board).toEqual(boardLayouts(board, layouts));
        }
        const scenes = presetPicks("everything", offered, kind, most, board, chosen).picked;
        expect(pickedScenesProblem(pickedScenes(offered, scenes, chosen), kind, offered, most), board).toBeNull();
      }
    }
  });

  it("ticks everything on any board: a fast scene runs on e-paper too", () => {
    expect(presetPicks("everything", samples, paper).picked).toContain("Star shooter");
    expect(presetPicks("everything", samples, lcd).picked).toHaveLength(samples.length);
    expect(presetPicks("store", samples, lcd)).toEqual({ picked: ["Scene store"], noRoom: [] });
  });

  it("offers a scene that records only to a board with a microphone", () => {
    const withMemos = [
      ...samples,
      sample("Voice memos", { category: "Notes & tools", needs: ["touch", "microphone"] }),
    ];
    // The list the person ticks.
    expect(samplesForBoard(withMemos, paper).map((entry) => entry.name)).not.toContain("Voice memos");
    expect(samplesForBoard(withMemos, stickyKind)).toEqual(withMemos);
    // Every preset.
    for (const preset of ["starter", "interactive", "paper", "everything"] as const) {
      expect(presetPicks(preset, withMemos, lcd).picked).not.toContain("Voice memos");
      expect(presetPicks(preset, withMemos, lcd).noRoom).not.toContain("Voice memos");
    }
    expect(presetPicks("everything", withMemos, { ...lcd, microphone: true }).picked).toContain("Voice memos");
    expect(presetPicks("interactive", withMemos, { ...lcd, microphone: true }).picked).toContain("Voice memos");
  });

  it("fills a small board while it has room, and says what did not fit", () => {
    const { picked, noRoom } = presetPicks("everything", samples, small);
    expect(picked).not.toContain("Big photo");
    expect(noRoom).toEqual(["Big photo"]);
    const chosen = pickedScenes(samples, picked);
    expect(chosen.bytes).toBeLessThanOrEqual(standaloneSceneRoom(small).bytes);
    expect(pickedScenesProblem(chosen, small, samples)).toBeNull();
  });

  it("keeps the places of the layouts when a preset fills a set", () => {
    const many = [
      sample("Scene store", { store: true }),
      ...Array.from({ length: 130 }, (_, index) => sample(`Scene ${index}`, { bytes: 1024 })),
    ];
    // Until the release is known, what a set holds on the releases before
    // 2026.11.17.
    const { picked, noRoom } = presetPicks("everything", many, paper);
    expect(picked).toHaveLength(126);
    expect(noRoom).toEqual(["Scene 125", "Scene 126", "Scene 127", "Scene 128", "Scene 129"]);
    // The release that holds 256: all of them, and places for the layouts still.
    const lots = [...many, ...Array.from({ length: 130 }, (_, index) => sample(`More ${index}`, { bytes: 1024 }))];
    const roomy = presetPicks("everything", lots, paper, standaloneMaxScenes("v2026.11.17"));
    expect(roomy.picked).toHaveLength(254);
    expect(roomy.noRoom).toHaveLength(lots.length - 254);
    const layout: FlasherLayout = {
      name: "Top bar layout",
      title: "Top bar",
      description: "",
      id: "layout-top-bar",
      desktop: false,
      devices: [],
      bytes: 2048,
      file: "top-bar-layout.json",
      thumb: null,
      since: null,
    };
    const chosen = pickedScenes(many, picked, [layout, { ...layout, name: "Bottom bar layout" }]);
    expect(pickedSceneCount(chosen)).toBe(128);
    expect(pickedScenesProblem(chosen, paper, many)).toBeNull();
  });

  it("ticks of the repo's samples, for Everything, a set a board takes with a layout", () => {
    // More scenes than a set holds.
    const index = repoSampleIndex();
    const board = { touch: true, fast: true, microphone: true, flashSize: "32MB" };
    for (const most of [STANDALONE_MAX_SCENES_BEFORE, STANDALONE_MAX_SCENES]) {
      const { picked, noRoom } = presetPicks("everything", index.samples, board, most);
      const everything = pickedScenes(index.samples, picked, index.layouts.slice(0, LAYOUT_PLACES));
      expect(pickedSceneCount(everything)).toBeLessThanOrEqual(most);
      expect(pickedScenesProblem(everything, board, index.samples, most)).toBeNull();
      expect(picked.length + noRoom.length).toBe(index.samples.length);
    }
  });

  it("has a set of its own for the Sticky and the X4 Pro, first and picked to start with", () => {
    const labels = (board: string) => boardScenePresets(board).map((preset) => preset.label);
    expect(labels("seeed_reterminal_sticky").slice(0, 2)).toEqual(["Best for Sticky", "Real Applications"]);
    expect(labels("xteink_x4_pro").slice(0, 2)).toEqual(["Best for X4 Pro", "Real Applications"]);
    expect(labels("seeed_reterminal_e1002")[0]).toBe("Real Applications");
    expect(defaultScenePreset("seeed_reterminal_sticky")).toBe("best");
    expect(defaultScenePreset("xteink_x4_pro")).toBe("best");
    expect(defaultScenePreset("seeed_reterminal_e1002")).toBe("starter");
  });

  it("ticks, for the hand-picked sets, samples the flasher offers, and all of them fit", () => {
    const { samples: offered, layouts } = repoSampleIndex();
    const names = offered.map((entry) => entry.name);
    const allApps = [...REAL_APPS, ...CONNECTED_APPS];
    expect(allApps.filter((name) => !names.includes(name))).toEqual([]);
    expect(new Set(allApps).size).toBe(allApps.length);
    const touch = presetPicks("apps", offered, standaloneBoardKind("seeed_reterminal_sticky"));
    expect(touch.picked).toEqual(["Scene store", ...allApps]);
    for (const [board, best] of Object.entries(BEST_FOR_BOARD)) {
      const listed = [...REAL_APPS, ...best!.scenes];
      expect(listed.filter((name) => !names.includes(name)), board).toEqual([]);
      expect(new Set(listed).size, board).toBe(listed.length);
      const kind = standaloneBoardKind(board);
      const { picked, noRoom } = presetPicks("best", offered, kind, undefined, board);
      expect(noRoom, board).toEqual([]);
      // Every real app the board can run that needs no account, then the rest.
      const { picked: apps } = presetPicks("apps", offered, kind);
      expect(picked).toEqual(expect.arrayContaining(apps.filter((name) => !CONNECTED_APPS.includes(name))));
      const worn = layouts.filter((entry) => entry.devices.includes(board));
      expect(worn.map((entry) => entry.title), board).toEqual(["Table of Contents", "Pocket apps"]);
      expect(pickedScenesProblem(pickedScenes(offered, picked, worn), kind, offered), board).toBeNull();
    }
    // It has no microphone and no accelerometer.
    const reader = presetPicks("best", offered, standaloneBoardKind("xteink_x4_pro"), undefined, "xteink_x4_pro").picked;
    expect(reader).not.toContain("Voice memos");
    expect(reader).not.toContain("Marble maze");
  });

  it("leaves an app that takes only taps out of the real applications on a board of keys", () => {
    const apps = [
      sample("Scene store", { store: true }),
      sample("Browser", { needs: ["touch", "keys", "buttons"] }),
      sample("Sketchbook", { needs: ["touch"] }),
      sample("Weather"),
    ];
    expect(presetPicks("apps", apps, paper).picked).toEqual(["Scene store", "Browser", "Weather"]);
    expect(presetPicks("apps", apps, stickyKind).picked).toEqual(["Scene store", "Browser", "Sketchbook", "Weather"]);
  });

  it("holds as many scenes as the firmware of the release it writes", () => {
    // The flasher writes the newest signed release: the number its listing names.
    expect(standaloneMaxScenes("v2026.11.16")).toBe(STANDALONE_MAX_SCENES_BEFORE);
    expect(standaloneMaxScenes("v2026.11.17")).toBe(STANDALONE_MAX_SCENES);
    expect(standaloneMaxScenes("2026.12.0")).toBe(STANDALONE_MAX_SCENES);
    // Before the listing is in, or a listing that names none: the fewer.
    expect(standaloneMaxScenes(null)).toBe(STANDALONE_MAX_SCENES_BEFORE);
    expect(standaloneMaxScenes("local-dev")).toBe(STANDALONE_MAX_SCENES_BEFORE);
    // The firmware's number (FOS_SCENE_STORE_SCENES), and the control planes'.
    const header = readFileSync(
      fileURLToPath(new URL("../../../../../../embedded/esp32/main/fos_scene_store.h", import.meta.url)),
      "utf8",
    );
    expect(Number(/#define\s+FOS_SCENE_STORE_SCENES\s+(\d+)/.exec(header)?.[1])).toBe(STANDALONE_MAX_SCENES);
    expect(esp32SceneStoreScenes).toBe(STANDALONE_MAX_SCENES);
    for (const release of ["2026.11.12", "2026.11.16", STANDALONE_MAX_SCENES_SINCE, "2027.1.0"]) {
      expect(standaloneMaxScenes(`v${release}`), release).toBe(esp32SceneStoreScenesFor(release));
    }
  });

  it("refuses a set the board cannot take", () => {
    const tooBig = pickedScenes(samples, ["Big photo", "Clock"]);
    expect(pickedScenesProblem(tooBig, small, samples)).toMatch(/room for about 717 KB.*Untick some/);
    // No panel holds a scene back: the DVD logo runs on a fast e-paper.
    expect(pickedScenesProblem(pickedScenes(samples, ["Star shooter"]), paper, samples)).toBeNull();
    const many = Array.from({ length: 130 }, (_, index) => sample(`Scene ${index}`, { bytes: 1024 }));
    const all = pickedScenes(many, many.map((entry) => entry.name));
    expect(pickedScenesProblem(all, paper, many)).toMatch(/at most 128 scenes/);
    // On the release that holds 256, 130 go; 257 do not.
    expect(pickedScenesProblem(all, paper, many, standaloneMaxScenes("v2026.11.17"))).toBeNull();
    const more = Array.from({ length: 257 }, (_, index) => sample(`Scene ${index}`, { bytes: 1024 }));
    expect(
      pickedScenesProblem(pickedScenes(more, more.map((entry) => entry.name)), paper, more, STANDALONE_MAX_SCENES),
    ).toMatch(/at most 256 scenes/);
    // The store is always among the picked, ticked or not.
    expect(pickedScenes(samples, []).samples.map((entry) => entry.name)).toEqual(["Scene store"]);
  });

  it("reads the store's listing for the samples' thumbnails, by name", () => {
    const listingUrl = "https://flash.frameos.net/api/store/repository.json";
    const covers = storeCoversFromListing(
      {
        templates: [
          {
            name: "Clock",
            image: "./scenes/49f88a34-92ac-4090-9afd-1c5affb4bfec/image?v=8",
            url: "https://scenes.frameos.net/s/clock",
          },
          { name: "No page", image: "./scenes/x/image" },
          { name: "Bad page", image: "./scenes/x/image", url: "javascript:alert(1)" },
        ],
      },
      listingUrl,
    );
    expect(covers).toEqual({
      clock: {
        image: "https://flash.frameos.net/api/store/scenes/49f88a34-92ac-4090-9afd-1c5affb4bfec/image?v=8",
        url: "https://scenes.frameos.net/s/clock",
      },
    });
    expect(storeCoversFromListing(null, listingUrl)).toEqual({});
    expect(storeCoversFromListing({ templates: "nope" }, listingUrl)).toEqual({});
  });

  it("says how long the scenes take over the cable and onto the board", () => {
    // Every sample (105 scenes, 4.2 MB) took 302 s onto a reTerminal Sticky
    // (32 MB of flash): 100 s on the cable, deflated, the rest storing them.
    expect(sceneUploadSeconds(4168234, 105, "32MB")).toBe(304);
    // A scene's slot file costs a walk of /state: less on a smaller one.
    expect(sceneUploadSeconds(110 * 1024, 4, "8MB")).toBe(5);
    expect(sceneUploadSeconds(1100 * 1024, 20, "16MB")).toBe(51);
    expect(sceneUploadSeconds(1100 * 1024, 20, "unknown")).toBe(sceneUploadSeconds(1100 * 1024, 20, "8MB"));
  });
});
