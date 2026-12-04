// A scene that is one app (docs/scene-apps.md): the SPA's and the cloud's
// frontend/src/utils/sceneApp.ts, and what the cloud sends a frame
// (scenesForRuntime), replaying docs/scene-app-fixtures.json, which the
// runtime (test_scene_app.nim) and the backend (test_scene_app.py) replay too;
// `fields` is the scene-field lowering an older runtime gets (lib/scene-fields.ts).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  SCENE_APP_FIRST_RUNTIME,
  collapseSceneApp,
  expandSceneApp,
  sceneAppEdges,
  sceneAppKey,
  sceneAppNodes,
  sceneEdges,
  sceneNodes,
} from "../../../../../../frontend/src/utils/sceneApp";
import { scenesForRuntime } from "../../lib/retired-apps";
import { lowerSceneFields } from "../../lib/scene-fields";

const fixtures = JSON.parse(
  readFileSync(new URL("../../../../../../docs/scene-app-fixtures.json", import.meta.url), "utf8"),
);

describe("docs/scene-app-fixtures.json", () => {
  it("names the first runtime", () => {
    expect(SCENE_APP_FIRST_RUNTIME).toBe(fixtures.firstRuntime);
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
      }
    });
  }

  for (const testCase of fixtures.collapse) {
    it(`collapse: ${testCase.name}`, () => {
      const original = structuredClone(testCase.scene);
      const result = collapseSceneApp(testCase.scene);
      expect(testCase.scene).toEqual(original);
      expect(result).toEqual(testCase.result ?? original);
      if (testCase.result) {
        expect(collapseSceneApp(expandSceneApp(result))).toEqual(result);
      }
    });
  }

  for (const testCase of fixtures.runtime) {
    it(`runtime: ${testCase.name}`, () => {
      const scenes = [structuredClone(testCase.scene)];
      expect(scenesForRuntime(scenes, testCase.runtimeVersion)).toEqual([testCase.result]);
      expect(scenes).toEqual([testCase.scene]);
    });
  }

  for (const testCase of fixtures.fields) {
    it(`fields: ${testCase.name}`, () => {
      const scenes = [structuredClone(testCase.scene)];
      expect(scenesForRuntime(scenes, testCase.runtimeVersion)).toEqual([testCase.result]);
      expect(scenes).toEqual([testCase.scene]);
      if (!testCase.scene.app) {
        // The lowering alone, on a graph, for every runtime it applies to.
        const lowered = lowerSceneFields(structuredClone(testCase.scene));
        if (testCase.runtimeVersion === "2026.12.0") {
          expect(lowered).toEqual(testCase.result);
        }
      }
    });
  }
});
