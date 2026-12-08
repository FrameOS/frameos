// A scene that is one app (docs/scene-apps.md): the SPA's and the cloud's
// frontend/src/utils/sceneApp.ts and what the cloud sends a frame
// (scenesForRuntime) replaying docs/scene-app-fixtures.json, which the
// runtime (test_scene_app.nim) and the backend (test_scene_app.py) replay
// too, and the editor's check that a one-app scene's nodes are still its
// app's (graphIsSceneApp).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  SCENE_APP_FIRST_RUNTIME,
  expandSceneApp,
  expandSceneApps,
  graphIsSceneApp,
  sceneAppEdges,
  sceneAppKey,
  sceneAppNodes,
  sceneEdges,
  sceneNodes,
  scenesJsonForPreviewRuntime,
} from "../../../../../../frontend/src/utils/sceneApp";
import { runtimeReadsSceneApps, scenesForRuntime } from "../../lib/retired-apps";

const fixtures = JSON.parse(
  readFileSync(new URL("../../../../../../docs/scene-app-fixtures.json", import.meta.url), "utf8"),
);

describe("docs/scene-app-fixtures.json", () => {
  it("names the first runtime", () => {
    expect(SCENE_APP_FIRST_RUNTIME).toBe(fixtures.firstRuntime);
    expect(runtimeReadsSceneApps(fixtures.firstRuntime)).toBe(true);
    expect(runtimeReadsSceneApps("2026.12.2")).toBe(false);
  });

  it("pins the graph", () => {
    const graph = JSON.parse(JSON.stringify(fixtures.graph).replaceAll("$app", "clockFace"));
    expect(sceneAppNodes("clockFace")).toEqual(graph.nodes);
    expect(sceneAppEdges()).toEqual(graph.edges);
  });

  for (const testCase of fixtures.key) {
    it(`key: ${testCase.name}`, () => {
      expect(sceneAppKey(testCase.scene)).toBe(testCase.app);
      if (testCase.app) {
        expect(sceneNodes(testCase.scene)).toEqual(sceneAppNodes(testCase.app));
        expect(sceneEdges(testCase.scene)).toEqual(sceneAppEdges());
        expect("app" in (expandSceneApp(testCase.scene) as object)).toBe(false);
      } else {
        expect(expandSceneApp(testCase.scene)).toBe(testCase.scene);
      }
    });
  }

  for (const testCase of fixtures.runtime) {
    it(`runtime: ${testCase.name}`, () => {
      // What the cloud sends a frame of that runtime (buildScenesPayloadForFrame)
      // and hands its own release-pinned renderer; what is stored is left alone.
      const stored = structuredClone(testCase.scene);
      expect(scenesForRuntime([stored], testCase.runtimeVersion)).toEqual([testCase.result]);
      expect(stored).toEqual(testCase.scene);
    });
  }

  it("expands only the scenes that are one app", () => {
    const graph = { id: "g", nodes: [{ id: "n", type: "event", data: { keyword: "render" } }], edges: [] };
    const app = { id: "a", app: "x", apps: { x: { sources: {} } } };
    expect(expandSceneApps([graph])).toEqual([graph]);
    const expanded = expandSceneApps([graph, app]) as Array<Record<string, unknown>>;
    expect(expanded[0]).toBe(graph);
    expect(expanded[1]?.nodes).toEqual(sceneAppNodes("x"));
    expect("app" in (expanded[1] ?? {})).toBe(false);
  });
});

describe("scenesJsonForPreviewRuntime: what a browser preview runtime is handed", () => {
  it("a scene that is one app goes as its graph, for a runtime from before `app`", () => {
    const graph = { id: "g", nodes: [{ id: "n", type: "event", data: { keyword: "render" } }], edges: [] };
    const app = { id: "a", app: "x", apps: { x: { sources: {} } }, fields: [] };
    const sent = JSON.parse(scenesJsonForPreviewRuntime([graph, app])) as Record<string, unknown>[];
    expect(sent[0]).toEqual(graph);
    expect("app" in (sent[1] ?? {})).toBe(false);
    expect(sent[1]?.nodes).toEqual(sceneAppNodes("x"));
    expect(sent[1]?.edges).toEqual(sceneAppEdges());
    expect(sent[1]?.apps).toEqual(app.apps);
    // The scenes themselves are left as they are.
    expect("nodes" in app).toBe(false);
  });
});

describe("graphIsSceneApp: the nodes of a scene that says `app` are still its app's", () => {
  type GraphNode = {
    id: string;
    type: string;
    position?: { x: number; y: number };
    data: { keyword: string; config?: Record<string, unknown>; cache?: unknown };
  };
  type GraphEdge = { id: string; source: string; target: string; sourceHandle: string; targetHandle: string };
  type Scene = { app?: string; apps: Record<string, unknown>; nodes: GraphNode[]; edges: GraphEdge[] };
  const held = (): Scene => ({
    app: "clock",
    apps: { clock: { sources: {} }, other: { sources: {} } },
    nodes: structuredClone(sceneAppNodes("clock")) as GraphNode[],
    edges: structuredClone(sceneAppEdges()) as GraphEdge[],
  });
  const changed = (change: (scene: Scene) => void): Scene => {
    const scene = held();
    change(scene);
    return scene;
  };
  const node = (scene: Scene, id: string): GraphNode => {
    const found = scene.nodes.find((candidate) => candidate.id === id);
    if (!found) {
      throw new Error(`no node ${id}`);
    }
    return found;
  };

  it("the graph the app stands for, whatever its ids and positions", () => {
    expect(graphIsSceneApp(held(), "clock")).toBe(true);
    const renamed = changed((scene) => {
      for (const each of scene.nodes) {
        each.position = { x: 9, y: 9 };
      }
      node(scene, "render").id = "r1";
      for (const edge of scene.edges) {
        if (edge.source === "render") {
          edge.source = "r1";
        }
      }
    });
    expect(graphIsSceneApp(renamed, "clock")).toBe(true);
    // The default blend mode and no offset, spelled out, are the same picture.
    const spelled = changed((scene) => {
      node(scene, "image").data.config = { placement: "stretch", blendMode: "normal", offsetX: 0, offsetY: "0" };
    });
    expect(graphIsSceneApp(spelled, "clock")).toBe(true);
  });

  it("another app's graph, or no app named, is not", () => {
    expect(graphIsSceneApp(held(), "other")).toBe(false);
    expect(graphIsSceneApp(held(), "")).toBe(false);
  });

  const edge = (scene: Scene, index: number): GraphEdge => {
    const found = scene.edges[index];
    if (!found) {
      throw new Error(`no edge ${index}`);
    }
    return found;
  };

  const cases: Array<[string, (scene: Scene) => void]> = [
    ["a fourth node", (scene) => void scene.nodes.push({ id: "x", type: "state", data: { keyword: "x" } })],
    ["a third edge", (scene) => void scene.edges.push({ ...edge(scene, 0), id: "again" })],
    ["another placement", (scene) => void (node(scene, "image").data.config = { placement: "cover" })],
    [
      "a blend mode",
      (scene) => void (node(scene, "image").data.config = { placement: "stretch", blendMode: "multiply" }),
    ],
    ["a cached image", (scene) => void (node(scene, "image").data.cache = { enabled: true })],
    ["a config on the app's node", (scene) => void (node(scene, "app").data.config = { size: 3 })],
    ["a cached app", (scene) => void (node(scene, "app").data.cache = { enabled: true })],
    ["an app the scene does not carry", (scene) => void (node(scene, "app").data.keyword = "render/text")],
    ["a filter on the event", (scene) => void (node(scene, "render").data.config = { label: "x" })],
    ["another event", (scene) => void (node(scene, "render").data.keyword = "button")],
    ["an inline value in place of the app's", (scene) => void (edge(scene, 1).sourceHandle = "code/'x'")],
    ["the flow going elsewhere", (scene) => void (edge(scene, 0).target = "app")],
  ];
  for (const [name, change] of cases) {
    it(`not with ${name}`, () => {
      expect(graphIsSceneApp(changed(change), "clock")).toBe(false);
    });
  }
});
