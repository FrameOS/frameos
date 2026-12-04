// @vitest-environment jsdom
//
// The scene-Nim conformance corpus (docs/scene-nim-fixtures.json) against
// every TypeScript implementation of the one rule left after compiled scenes
// were removed in FrameOS 2026.12.0: does a scene carry Nim that nothing
// runs? The shared SPA's sceneCarriesNim / normalizeSceneExecution, the
// converter package's sceneCarriesNim, and the cloud store's nimSceneNames
// (what the store refuses at publish and at assign).
// backend/app/utils/tests/test_scene_nim_fixtures.py runs the same JSON
// against the Python side, so drift between the planes is a failing test.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { sceneCarriesNim as converterCarriesNim } from "@frameos-cloud/scene-convert";
import { sceneCarriesNim } from "../../../../../../frontend/src/utils/sceneApps";
import { normalizeSceneExecution } from "../../../../../../frontend/src/utils/sceneExecution";
import type { FrameScene } from "../../../../../../frontend/src/types";
import { nimSceneNames } from "../../lib/store";

interface SceneCase {
  name: string;
  scene: Record<string, unknown> & { id: string; name: string };
  carriesNim: boolean;
  execution: "interpreted";
}

const corpus = JSON.parse(
  // process.cwd() rather than import.meta.url: under jsdom the module URL is
  // http://, and vitest runs from the package directory (cloud/apps/auth-web).
  readFileSync(resolve(process.cwd(), "../../../docs/scene-nim-fixtures.json"), "utf8"),
) as { scenes: SceneCase[] };

describe("scene-Nim fixtures", () => {
  it("has a corpus worth running", () => {
    expect(corpus.scenes.length).toBeGreaterThanOrEqual(15);
  });

  for (const testCase of corpus.scenes) {
    it(`scene: ${testCase.name}`, () => {
      const scene = testCase.scene as unknown as Partial<FrameScene>;
      // The shared SPA (self-hosted backend and cloud workspace).
      expect(sceneCarriesNim(scene)).toBe(testCase.carriesNim);
      expect(normalizeSceneExecution(scene)).toBe(testCase.execution);
      // The converter package (the /nim-converter page, the CLI, MCP).
      expect(converterCarriesNim(testCase.scene as never)).toBe(testCase.carriesNim);
      // The cloud store's refusal list: exactly the scenes that carry Nim.
      expect(nimSceneNames([testCase.scene])).toEqual(testCase.carriesNim ? [testCase.scene.name] : []);
    });
  }
});
