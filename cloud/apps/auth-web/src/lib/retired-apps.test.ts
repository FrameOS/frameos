import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { RETIRED_APPS } from "./retired-apps.gen";
import {
  isAppTestFile,
  keywordsRuntimeLacks,
  replacementAppEntry,
  restoreAppsInScenes,
  retireAppsInScenes,
  scenesForEmbeddedRuntime,
  scenesForRuntime,
  withRetiredAppsReplaced,
} from "./retired-apps";

const repoRoot = join(__dirname, "..", "..", "..", "..", "..");
const contract = JSON.parse(readFileSync(join(repoRoot, "docs", "retired-apps.json"), "utf8"));
const fixtures = JSON.parse(readFileSync(join(repoRoot, "docs", "retired-apps-fixtures.json"), "utf8"));

type Case = {
  name: string;
  op: "retire" | "restore" | "forRuntime";
  runtimeVersion?: string | null;
  input: unknown[];
  output: unknown[];
};

// Swap the fixtures' "@repo/apps/<folder>/<app>" placeholders for the real entry.
function expand(value: unknown): unknown {
  if (typeof value === "string" && value.startsWith("@repo/")) {
    return replacementAppEntry(value.slice(1));
  }
  if (Array.isArray(value)) {
    return value.map(expand);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]));
  }
  return value;
}

describe("retired apps (docs/retired-apps-fixtures.json)", () => {
  it("carries the contract's table", () => {
    expect(RETIRED_APPS).toEqual(contract.apps);
  });

  for (const testCase of fixtures.cases as Case[]) {
    it(testCase.name, () => {
      const scenes = expand(testCase.input) as unknown[];
      const original = structuredClone(scenes);
      let result: unknown[];
      if (testCase.op === "retire") {
        retireAppsInScenes(scenes);
        result = scenes;
      } else if (testCase.op === "restore") {
        restoreAppsInScenes(scenes);
        result = scenes;
      } else {
        result = scenesForRuntime(scenes, testCase.runtimeVersion);
        // A copy for the device: what was read is never touched.
        expect(scenes).toEqual(original);
      }
      expect(result).toEqual(expand(testCase.output));
    });
  }

  it("the generated replacement is the repo app", () => {
    const entry = replacementAppEntry("repo/apps/image/immich");
    const sources = entry.sources as Record<string, string>;
    expect(entry.origin).toBe("repo/apps/image/immich");
    expect(entry.settings).toEqual(["immich"]);
    expect(sources["app.ts"]).toBe(readFileSync(join(repoRoot, "repo/apps/image/immich/app.ts"), "utf8"));
  });

  it("knows which runtimes lack the replacement", () => {
    expect(keywordsRuntimeLacks("2026.10.10")).toEqual(["data/immich", "data/frameOSGallery", "data/unsplash", "data/wikicommons", "data/googlePhotos", "data/openaiImage", "data/openaiText", "data/haSensor", "data/weather", "data/beRecycle", "render/chart", "data/eventsToAgenda", "render/calendar", "data/icalJson", "data/clock", "data/xmlToJson"]);
    expect(keywordsRuntimeLacks("v2026.10.10+abc")).toEqual(["data/immich", "data/frameOSGallery", "data/unsplash", "data/wikicommons", "data/googlePhotos", "data/openaiImage", "data/openaiText", "data/haSensor", "data/weather", "data/beRecycle", "render/chart", "data/eventsToAgenda", "render/calendar", "data/icalJson", "data/clock", "data/xmlToJson"]);
    expect(keywordsRuntimeLacks("2026.10.12")).toEqual(["data/frameOSGallery", "data/unsplash", "data/wikicommons", "data/googlePhotos", "data/openaiImage", "data/beRecycle", "render/chart", "data/eventsToAgenda", "render/calendar", "data/icalJson", "data/clock", "data/xmlToJson"]);
    expect(keywordsRuntimeLacks("2026.10.11")).toEqual(["data/frameOSGallery", "data/unsplash", "data/wikicommons", "data/googlePhotos", "data/openaiImage", "data/beRecycle", "render/chart", "data/eventsToAgenda", "render/calendar", "data/icalJson", "data/clock", "data/xmlToJson"]);
    // 2026.10.22 is the first release without the Nim agenda.
    expect(keywordsRuntimeLacks("2026.10.13")).toEqual(["data/eventsToAgenda", "render/calendar", "data/icalJson", "data/clock", "data/xmlToJson"]);
    expect(keywordsRuntimeLacks("2026.10.21")).toEqual(["data/eventsToAgenda", "render/calendar", "data/icalJson", "data/clock", "data/xmlToJson"]);
    // 2026.11.5 is the first release without the Nim calendar.
    expect(keywordsRuntimeLacks("2026.10.22")).toEqual(["render/calendar", "data/icalJson", "data/clock", "data/xmlToJson"]);
    expect(keywordsRuntimeLacks("2026.11.4")).toEqual(["render/calendar", "data/icalJson", "data/clock", "data/xmlToJson"]);
    // 2026.11.6 is the first release without the Nim iCal parser.
    expect(keywordsRuntimeLacks("2026.11.5")).toEqual(["data/icalJson", "data/clock", "data/xmlToJson"]);
    expect(keywordsRuntimeLacks("2026.11.6")).toEqual(["data/clock", "data/xmlToJson"]);
    // 2026.11.11 is the first release without the Nim clock.
    expect(keywordsRuntimeLacks("2026.11.10")).toEqual(["data/clock", "data/xmlToJson"]);
    expect(keywordsRuntimeLacks("2026.11.11")).toEqual(["data/xmlToJson"]);
    // 2026.12.3 is the first release without the Nim XML reader.
    expect(keywordsRuntimeLacks("2026.12.2")).toEqual(["data/xmlToJson"]);
    expect(keywordsRuntimeLacks("2026.12.3")).toEqual([]);
    expect(keywordsRuntimeLacks(null)).toEqual([]);
    expect(keywordsRuntimeLacks("nightly")).toEqual([]);
  });

  it("an embedded runtime gets no app test files", () => {
    const scenes = [
      {
        apps: {
          panel: { sources: { "app.ts": "x", "app.test.ts": "y", "util.TEST.jsx": "z", "config.json": "{}" } },
          odd: { sources: "not a map" },
        },
        id: "a",
      },
      { id: "b" },
    ];
    expect(isAppTestFile("app.test.ts")).toBe(true);
    expect(isAppTestFile("app.ts")).toBe(false);
    expect(isAppTestFile("test.ts")).toBe(false);
    const stripped = scenesForEmbeddedRuntime(scenes, "2026.10.15");
    expect((stripped[0] as (typeof scenes)[0]).apps!.panel!.sources).toEqual({ "app.ts": "x", "config.json": "{}" });
    expect(Object.keys(scenes[0]!.apps!.panel!.sources)).toContain("app.test.ts");
  });

  it("converts a copy for readers", () => {
    const stored = [{ id: "s", nodes: [{ id: "a", type: "app", data: { keyword: "data/immich", config: {} } }] }];
    const read = withRetiredAppsReplaced(stored);
    expect(read[0]?.nodes[0]?.data.keyword).toBe("immich");
    expect(stored[0]?.nodes[0]?.data.keyword).toBe("data/immich");
  });
});

describe("what a frame is sent", () => {
  it("carries no app tests, and a scene saved back keeps the store's", async () => {
    const { keepAppTestFiles, scenesForFrame } = await import("./retired-apps");
    const scenes = [{ id: "s", nodes: [], apps: { a: { sources: { "app.ts": "x", "app.test.ts": "t" } } } }];
    expect(scenesForFrame(scenes, null)[0]!.apps.a.sources).toEqual({ "app.ts": "x" });
    expect(scenes[0]!.apps.a.sources["app.test.ts"]).toBe("t");
    const stored = {
      id: "s",
      apps: { a: { sources: { "app.ts": "old", "app.test.ts": "t", "lib.test.ts": "u" } }, gone: { sources: { "x.test.ts": "v" } } },
    };
    const saved = {
      id: "s",
      apps: { a: { name: "A", sources: { "app.ts": "new", "lib.test.ts": "mine" } }, b: { sources: { "app.ts": "b" } } },
    };
    const kept = keepAppTestFiles(saved, stored) as unknown as { apps: Record<string, { sources: Record<string, string> }> };
    expect(kept.apps.a!.sources).toEqual({ "app.ts": "new", "lib.test.ts": "mine", "app.test.ts": "t" });
    expect(kept.apps.b).toEqual({ sources: { "app.ts": "b" } });
    expect(kept.apps.gone).toBeUndefined();
    expect(keepAppTestFiles(saved, undefined)).toBe(saved);
  });
});

describe("graphs sent as apps (docs/graph-to-app.md)", () => {
  type Scene = Record<string, unknown> & { id: string; nodes?: unknown[]; app?: string; apps?: Record<string, unknown> };
  const corpus = JSON.parse(readFileSync(join(repoRoot, "docs", "graph-to-app-fixtures.json"), "utf8")) as {
    written: { name: string; scene: Scene }[];
    refused: { name: string; scene: Scene }[];
  };
  const graph = corpus.written[0]!.scene;
  const refused = corpus.refused[0]!.scene;
  const oneApp: Scene = {
    id: "one",
    name: "One app",
    app: "clock",
    apps: { clock: { sources: { "app.tsx": "export function get() { return null }", "config.json": "{}" } } },
  };
  const isApp = (scene: Scene): boolean =>
    !(scene.nodes && scene.nodes.length) && typeof scene.app === "string" && !!scene.apps && scene.app in scene.apps;

  it("knows which runtimes read a written app", async () => {
    const { runtimeReadsGraphApps } = await import("./retired-apps");
    expect(runtimeReadsGraphApps("2026.12.2")).toBe(false);
    expect(runtimeReadsGraphApps("v2026.11.17")).toBe(false);
    expect(runtimeReadsGraphApps("2026.12.3")).toBe(true);
    expect(runtimeReadsGraphApps("2026.12.3+0cd686f")).toBe(true);
    expect(runtimeReadsGraphApps("2027.1.0")).toBe(true);
    // A frame that never said: a fresh install of the current release.
    expect(runtimeReadsGraphApps(null)).toBe(true);
    expect(runtimeReadsGraphApps("")).toBe(true);
  });

  it("sends a runtime that reads the calls the app, and an older one the graph", async () => {
    const { graphsForRuntime, scenesForFrame } = await import("./retired-apps");
    const stored = structuredClone([graph, oneApp, refused]);
    const before = structuredClone(stored);
    const old = scenesForFrame(stored, "2026.12.2");
    expect(old[0]).toEqual(graph);
    expect(old[2]).toEqual(refused);
    for (const version of ["2026.12.3", "v2026.12.4", null]) {
      const sent = scenesForFrame(stored, version);
      expect(isApp(sent[0]!)).toBe(true);
      expect(sent[0]!.id).toBe(graph.id);
      // A scene that is one app as it is, a graph the converter refuses as the graph.
      expect(sent[1]).toEqual(oneApp);
      expect(sent[2]).toEqual(refused);
    }
    // What is stored is never touched, and scenesForRuntime alone writes no
    // graph as an app (its corpus, above, is the apps a runtime has).
    expect(stored).toEqual(before);
    expect(scenesForRuntime(stored, null)[0]).toEqual(graph);
    expect(graphsForRuntime(stored, "2026.12.2")).toBe(stored);
    // The same scene is the same bytes each time: a frame's stored set is
    // compared by what it was sent.
    expect(JSON.stringify(scenesForFrame(stored, null))).toBe(JSON.stringify(scenesForFrame(stored, null)));
  });

  it("declares the keys of the apps that run in the written app, and the scene's own before it", async () => {
    const { requiredSettingsForScenes } = await import(
      "../../../../../frontend/src/sceneWorkspace/lib/preview-settings"
    );
    const { runtimeScenesForFrame } = await import("./retired-apps");
    // Unsplash feeds the image the render draws; the OpenAI node is wired to nothing.
    const scene = {
      id: "keys",
      name: "Keys",
      nodes: [
        { id: "render", type: "event", data: { keyword: "render" } },
        { id: "photo", type: "app", data: { keyword: "data/unsplash", config: {} } },
        { id: "draw", type: "app", data: { keyword: "render/image", config: {} } },
        { id: "stray", type: "app", data: { keyword: "data/openaiImage", config: {} } },
      ],
      edges: [
        { id: "e1", source: "render", sourceHandle: "next", target: "draw", targetHandle: "prev" },
        { id: "e2", source: "photo", sourceHandle: "fieldOutput", target: "draw", targetHandle: "fieldInput/image" },
      ],
    };
    const groups = (scenes: unknown[]): string[] =>
      requiredSettingsForScenes(scenes as Record<string, unknown>[])
        .map((group) => group.key)
        .sort();
    // What the owner is asked to grant is the scene's, every app node of it:
    // read off the scenes with the apps the runtime has (frames.ts).
    const forRuntime = scenesForRuntime([scene], null);
    expect(groups(forRuntime)).toEqual(["openAI", "unsplash"]);
    // The app written from it holds the key of the node that runs, which is
    // what the runtime lets its code read (config.json `settings`).
    const [sent] = runtimeScenesForFrame(forRuntime, null) as Scene[];
    expect(isApp(sent!)).toBe(true);
    const config = JSON.parse(
      (sent!.apps as Record<string, { sources: Record<string, string> }>)[sent!.app!]!.sources["config.json"]!,
    ) as { settings?: string[] };
    expect(config.settings).toEqual(["unsplash"]);
    expect(groups([sent])).toEqual(["unsplash"]);
  });

  it("sends a written app that says what it was written from, its test files gone before", async () => {
    const { writtenFrom, graphSum } = await import("../../../../../frontend/src/utils/sceneGraphToApp");
    const { scenesForFrame } = await import("./retired-apps");
    const withApp = corpus.written.find((entry) => entry.scene.apps && Object.keys(entry.scene.apps).length > 0)!;
    const scene = structuredClone(withApp.scene) as Scene & { apps: Record<string, { sources: Record<string, string> }> };
    const key = Object.keys(scene.apps)[0]!;
    scene.apps[key]!.sources["app.test.ts"] = "describe('nothing', () => {})\n";
    const [sent] = scenesForFrame([scene], null) as Scene[];
    expect(isApp(sent!)).toBe(true);
    const files = (sent!.apps as Record<string, { sources: Record<string, string> }>)[sent!.app!]!.sources;
    expect(Object.keys(files).some((name) => name.endsWith(".test.ts"))).toBe(false);
    // Its files are the ones written (nothing took a file out after), and
    // `from` is the sum of the scene the converter was given: the graph with
    // the apps this runtime has and no test files.
    const stamp = writtenFrom(sent);
    expect(stamp?.untouched).toBe(true);
    delete scene.apps[key]!.sources["app.test.ts"];
    expect(stamp?.from).toBe(graphSum(scenesForRuntime([scene], null)[0]));
    // A file changed on the frame shows; a graph and another app say nothing.
    files[Object.keys(files).find((name) => name.startsWith("app."))!] += "\n// changed";
    expect(writtenFrom(sent)).toEqual({ from: stamp!.from, untouched: false });
    expect(writtenFrom(graph)).toBeNull();
    expect(writtenFrom(oneApp)).toBeNull();
  });

  it("writes every graph of the corpus, and leaves every refused one", async () => {
    const { graphsForRuntime } = await import("./retired-apps");
    const given = [...corpus.written, ...corpus.refused].map((entry) => structuredClone(entry.scene));
    const sent = graphsForRuntime(given, null);
    corpus.written.forEach((entry, index) => expect(isApp(sent[index]!), entry.name).toBe(true));
    corpus.refused.forEach((entry, index) => {
      expect(sent[corpus.written.length + index], entry.name).toBe(given[corpus.written.length + index]);
    });
  });
});
