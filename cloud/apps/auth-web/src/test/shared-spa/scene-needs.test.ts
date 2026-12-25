// What a scene needs of a frame (frontend/src/utils/sceneNeeds.ts): the
// store's badges and screen filter, and what a frame's own store leaves out
// (docs/scene-store.md "What a scene needs").
import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readRepoScenes } from "../../../../../../frontend/scripts/repoScenes.mjs";
import { sceneFitsFrame, sceneNeeds } from "../../../../../../frontend/src/utils/sceneNeeds";
import {
  storeKindCountsOf,
  storeShelfCountsOf,
  storeShelvesOf,
} from "../../../../../../frontend/src/scenes/store/storeShelves";
import type { TemplateType } from "../../../../../../frontend/src/types";

const samples = join(__dirname, "../../../../../../repo/scenes/samples");
const needsOf = (name: string) => sceneNeeds(readRepoScenes(join(samples, name, "scenes.json")));

describe("scene needs", () => {
  it("reads a fast screen from a refresh under a second, never for a layout", () => {
    expect(sceneNeeds([{ settings: { refreshInterval: 0.03 } }])).toEqual(["fast"]);
    expect(sceneNeeds([{ settings: { refreshInterval: 1 } }])).toEqual([]);
    expect(sceneNeeds([{ settings: { refreshInterval: 0.03, isLayout: true } }])).toEqual([]);
  });

  it("reads touch & mouse, a keyboard and the frame's buttons from handlers and events, and Linux from the apps that spawn", () => {
    const tap = { apps: { a: { sources: { "app.tsx": "<div onClick={() => go()} />" } } } };
    expect(sceneNeeds([tap])).toEqual(["touch"]);
    const keys = { nodes: [{ type: "event", data: { keyword: "keyDown" } }] };
    expect(sceneNeeds([keys])).toEqual(["keys"]);
    const buttons = { nodes: [{ type: "event", data: { keyword: "button" } }] };
    expect(sceneNeeds([buttons])).toEqual(["buttons"]);
    // A button the screen draws is no key.
    expect(sceneNeeds([{ apps: { a: { sources: { "app.tsx": '<div look="button" />' } } } }])).toEqual([]);
    const chromium = { nodes: [{ type: "app", data: { keyword: "data/chromiumScreenshot" } }] };
    expect(sceneNeeds([chromium])).toEqual(["linux"]);
    expect(needsOf("Counter")).toEqual(["buttons", "round"]);
    expect(sceneNeeds([{}], ["shell"])).toEqual(["linux"]);
  });

  it("reads video from the calls that play it or read its frames, unless the scene states its needs", () => {
    const player = { apps: { a: { sources: { "app.tsx": "const v = frameos.video('main', { src })" } } } };
    expect(sceneNeeds([player])).toEqual(["video"]);
    const still = { nodes: [{ type: "code", data: { code: "frameos.videoFrame(src, { at: 3 })" } }] };
    expect(sceneNeeds([still])).toEqual(["video"]);
    // A scene that states its needs is taken at its word: a player names
    // video, and Files, which lists no videos on an ESP32, does not.
    expect(sceneNeeds([{ ...player, settings: { needs: ["fast", "video"] } }])).toEqual(["fast", "video"]);
    expect(sceneNeeds([{ ...player, settings: { needs: ["touch", "keys", "buttons"] } }])).toEqual(["touch", "keys", "buttons"]);
    // A word in a comment or a name is no call.
    expect(sceneNeeds([{ apps: { a: { sources: { "app.tsx": "// frameos.video plays it\nconst videoUrl = 1" } } } }])).toEqual([]);
    // A Pi plays it, cloud-managed or not; an ESP32 does not.
    expect(sceneFitsFrame(["video"], { linux: false, video: true })).toBe(true);
    expect(sceneFitsFrame(["video"], { video: false })).toBe(false);
  });

  it("reads sound from the call that plays it, never from a tone or a video (docs/audio.md)", () => {
    const radio = { apps: { a: { sources: { "app.tsx": "const a = frameos . audio('radio', { src, loop: true })" } } } };
    expect(sceneNeeds([radio])).toEqual(["sound"]);
    const node = { nodes: [{ type: "code", data: { code: "frameos.audio('bell', { src: 'bell.ogg' })" } }] };
    expect(sceneNeeds([node])).toEqual(["sound"]);
    // A tone sounds on every frame, a video's soundtrack is the video's.
    expect(sceneNeeds([{ apps: { a: { sources: { "app.tsx": "frameos.tone(440, 200)" } } } }])).toEqual([]);
    expect(sceneNeeds([{ apps: { a: { sources: { "app.tsx": "frameos.video('v', { src })" } } } }])).toEqual(["video"]);
    expect(sceneNeeds([{ apps: { a: { sources: { "app.tsx": "// frameos.audio plays it\nconst audioUrl = 1" } } } }])).toEqual([]);
    // Stated needs win, as for video.
    expect(sceneNeeds([{ ...radio, settings: { needs: ["touch"] } }])).toEqual(["touch"]);
    // A Pi plays it, cloud-managed or not; an ESP32 does not yet.
    expect(sceneFitsFrame(["sound"], { linux: false, sound: true })).toBe(true);
    expect(sceneFitsFrame(["sound"], { sound: false })).toBe(false);
    expect(sceneFitsFrame(["sound"], {})).toBe(true);
  });

  it("reads a microphone from the call that records, and leaves it out where nothing hears (docs/audio.md)", () => {
    const memos = { apps: { a: { sources: { "app.tsx": "const r = frameos . record('memo', { maxSeconds: 60 })" } } } };
    expect(sceneNeeds([memos])).toEqual(["microphone"]);
    expect(sceneNeeds([{ apps: { a: { sources: { "app.tsx": "frameos.stopRecord('memo')" } } } }])).toEqual(["microphone"]);
    // Playing a recording back is sound, not a microphone.
    expect(sceneNeeds([{ apps: { a: { sources: { "app.tsx": "frameos.audio('memo', { src })" } } } }])).toEqual(["sound"]);
    expect(sceneNeeds([{ apps: { a: { sources: { "app.tsx": "const recordings = app.frame.sound?.record" } } } }])).toEqual([]);
    expect(sceneFitsFrame(["microphone"], { microphone: true })).toBe(true);
    expect(sceneFitsFrame(["microphone"], { microphone: false })).toBe(false);
    expect(sceneFitsFrame(["microphone"], {})).toBe(true);
  });

  it("reads a climate sensor from the call that reads it, never from asking whether there is one", () => {
    const app = (source: string) => [{ apps: { a: { sources: { "app.tsx": source } } } }];
    expect(sceneNeeds(app("const air = frameos.climate(-2)"))).toEqual(["climate"]);
    expect(sceneNeeds(app("if (app.frame.climate) hint()"))).toEqual([]);
    expect(sceneFitsFrame(["climate"], { fast: false, linux: false, video: false })).toBe(true);
  });

  it("reads an accelerometer from the call that reads it or the motion events, never from asking whether there is one", () => {
    const reads = { apps: { a: { sources: { "app.tsx": "const g = frameos.accelerometer()" } } } };
    expect(sceneNeeds([reads])).toEqual(["accelerometer"]);
    const tilt = { nodes: [{ type: "event", data: { keyword: "tilt" } }] };
    expect(sceneNeeds([tilt])).toEqual(["accelerometer"]);
    const config = JSON.stringify({ events: ["shake"] });
    expect(sceneNeeds([{ apps: { a: { sources: { "config.json": config, "app.ts": "" } } } }])).toEqual(["accelerometer"]);
    const onEvent = { apps: { a: { sources: { "app.ts": "if (event === 'flick') next()" } } } };
    expect(sceneNeeds([onEvent])).toEqual(["accelerometer"]);
    // Whether the frame has one is no need, nor is a photo's EXIF orientation.
    expect(sceneNeeds([{ apps: { a: { sources: { "app.tsx": "if (app.frame.accelerometer) hint()" } } } }])).toEqual([]);
    expect(sceneNeeds([{ apps: { a: { sources: { "app.ts": "const o = exif['orientation'] ?? 1" } } } }])).toEqual([]);
    // It rules nothing out: such a scene plays by touch or keys elsewhere.
    expect(sceneFitsFrame(["accelerometer"], { fast: false, linux: false, video: false })).toBe(true);
  });

  it("files the samples as their descriptions say", () => {
    expect(needsOf("Star shooter")).toContain("fast");
    // Snake turns into a slow puzzle on e-paper, and says so (settings.needs).
    expect(needsOf("Snake")).toEqual(["touch", "keys", "buttons", "round"]);
    expect(needsOf("Sudoku")).not.toContain("fast");
    expect(needsOf("Sudoku")).toContain("touch");
    // Weather keeps its place, date and hours inside a round panel's circle.
    expect(needsOf("Weather")).toEqual(["round"]);
    // A still through frameos.videoFrame, which a cloud-managed Pi draws.
    expect(needsOf("Webcam RSTP")).toEqual(["video"]);
    expect(needsOf("Windows 98 layout")).not.toContain("fast");
    // Round: the clocks lay out in the circle, a photo fills it, a layout says nothing.
    expect(needsOf("Analog clock face")).toContain("round");
    expect(needsOf("Immich")).toContain("round");
    expect(needsOf("Webcam RSTP")).not.toContain("round");
    expect(needsOf("Windows 98 layout")).not.toContain("round");
    // Book highlights takes taps, keys and buttons and needs none of them: a
    // picture that changes by itself (settings.needs: []), set in a round one's circle.
    expect(needsOf("Book highlights")).toEqual(["round"]);
    for (const name of readdirSync(samples)) {
      if (existsSync(join(samples, name, "scenes.json"))) {
        expect(Array.isArray(needsOf(name))).toBe(true);
      }
    }
  });

  it("takes what a scene states over what it reads, and Linux from the risk flags whatever it says", () => {
    const stated = { settings: { needs: ["touch", "nonsense"], refreshInterval: 0.03 } };
    expect(sceneNeeds([stated])).toEqual(["touch"]);
    expect(sceneNeeds([stated], ["shell"])).toEqual(["touch", "linux"]);
  });

  it("reads a round screen from code that asks whether it is one, or from settings.round either way", () => {
    const asks = (code: string) => ({ apps: { a: { sources: { "app.tsx": code } } } });
    expect(sceneNeeds([asks("const round = context.round === true")])).toEqual(["round"]);
    expect(sceneNeeds([asks("if (app.frame.round) layoutInCircle()")])).toEqual(["round"]);
    expect(sceneNeeds([asks("const round = context?.round === true")])).toEqual(["round"]);
    // Math.round is no round screen, nor is a layout's own code.
    expect(sceneNeeds([asks("const x = Math.round(w / 2)")])).toEqual([]);
    expect(sceneNeeds([{ ...asks("context.round"), settings: { isLayout: true } }])).toEqual([]);
    // Said by the scene: a photo that fills the screen has no code to ask.
    expect(sceneNeeds([{ settings: { round: true } }])).toEqual(["round"]);
    expect(sceneNeeds([{ ...asks("context.round"), settings: { round: false } }])).toEqual([]);
    // Stated needs keep it: round is no need of its own.
    expect(sceneNeeds([{ ...asks("context.round"), settings: { needs: ["touch", "round"] } }])).toEqual([
      "touch",
      "round",
    ]);
    expect(sceneNeeds([{ settings: { needs: ["round"] } }])).toEqual([]);
    // And it rules nothing out.
    expect(sceneFitsFrame(["round"], { fast: false, linux: false })).toBe(true);
  });

  it("rules out only what a frame cannot run", () => {
    expect(sceneFitsFrame(["fast", "touch"], { fast: false })).toBe(false);
    expect(sceneFitsFrame(["touch", "keys"], { fast: false, linux: false })).toBe(true);
    expect(sceneFitsFrame(["linux"], { linux: false })).toBe(false);
    expect(sceneFitsFrame(undefined, { fast: false })).toBe(true);
  });
});

describe("the store front's split and screen filter", () => {
  const templates: TemplateType[] = [
    { name: "Snake", category: "games", needs: ["fast", "keys"] },
    { name: "Sudoku", category: "games", needs: ["touch", "keys"] },
    { name: "Weather", category: "weather" },
    { name: "Top bar", category: "layouts" },
    { name: "Windows 98", category: "desktops", needs: ["touch"] },
    { name: "Sand", category: "games", needs: ["accelerometer"] },
  ];
  const shelf = (groups: ReturnType<typeof storeShelvesOf>) =>
    groups.map((group) => [group.shelf.slug, group.templates.map((template) => template.name)]);

  it("shows scenes or layouts, never both", () => {
    expect(storeKindCountsOf(templates)).toEqual({ layout: 2, scene: 4 });
    expect(shelf(storeShelvesOf(templates, { category: null, kind: "scene", search: "", sort: "name" }))).toEqual([
      ["weather", ["Weather"]],
      ["games", ["Sand", "Snake", "Sudoku"]],
    ]);
    expect(shelf(storeShelvesOf(templates, { category: null, kind: "layout", search: "", sort: "name" }))).toEqual([
      ["desktops", ["Windows 98"]],
      ["layouts", ["Top bar"]],
    ]);
    expect(storeShelfCountsOf(templates, "layout").map((count) => count.shelf.slug)).toEqual(["desktops", "layouts"]);
  });

  it("filters by screen and input from what each scene needs", () => {
    const names = (fit: "epaper" | "fast" | "touch" | "keys" | "accelerometer") =>
      storeShelvesOf(templates, { category: null, fit, kind: "scene", search: "", sort: "name" }).flatMap((group) =>
        group.templates.map((template) => template.name),
      );
    expect(names("epaper")).toEqual(["Weather", "Sand", "Sudoku"]);
    expect(names("fast")).toEqual(["Snake"]);
    expect(names("touch")).toEqual(["Sudoku"]);
    expect(names("keys")).toEqual(["Snake", "Sudoku"]);
    expect(names("accelerometer")).toEqual(["Sand"]);
  });
});
