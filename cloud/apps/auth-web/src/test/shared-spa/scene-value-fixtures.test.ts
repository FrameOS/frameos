// Typed values in scenes.json (docs/greenfield.md step 1.3): the SPA's rule
// (frontend/src/utils/sceneValues.ts) replays docs/scene-value-fixtures.json, as
// frameos/tools/convert_scene_fields.py does.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { typedFieldValue, typedSceneValues } from "../../../../../../frontend/src/utils/sceneValues";
import { embeddedBuiltinAppConfigs } from "../../../../../../frontend/src/generated/builtinApps";

const docs = join(__dirname, "../../../../../../docs");
const fixtures = JSON.parse(readFileSync(join(docs, "scene-value-fixtures.json"), "utf8")) as {
  value: { name: string; type: string; in: unknown; out: unknown }[];
  scene: { name: string; in: Record<string, unknown>; out: Record<string, unknown> }[];
};
const builtin = (keyword: string) => (embeddedBuiltinAppConfigs as Record<string, unknown>)[keyword];

describe("docs/scene-value-fixtures.json", () => {
  for (const kase of fixtures.value) {
    it(`value: ${kase.name}`, () => {
      expect(typedFieldValue(kase.in, kase.type)).toStrictEqual(kase.out);
    });
  }
  for (const kase of fixtures.scene) {
    it(`scene: ${kase.name}`, () => {
      const input = JSON.parse(JSON.stringify(kase.in));
      expect(typedSceneValues(input, builtin)).toStrictEqual(kase.out);
      // The input is not changed in place.
      expect(input).toStrictEqual(kase.in);
    });
  }
});
