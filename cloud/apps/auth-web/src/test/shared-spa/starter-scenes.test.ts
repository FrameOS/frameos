// The scenes a new cloud ESP32 can start with (cloud-frontend, which has no
// test runner): what is offered, and the few that are ticked by default, whose
// names must be samples the repository publishes to the store.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_STARTER_SCENES,
  STARTER_KEYS_TITLES,
  STARTER_TITLES,
  STARTER_TOUCH_TITLES,
  starterListingUrl,
  starterScenesOf,
  togglePick,
} from "../../../../../../cloud-frontend/src/components/starterScenes";
import {
  sceneAccessFlagIsRisky,
  sceneAccessFlagLabel,
  SCENE_PERMISSIONS,
} from "../../../../../../frontend/src/utils/sceneAccess";
import { maxScenesPerFrame } from "../../lib/frame-scenes";

describe("starter scenes", () => {
  it("names scenes the repository has", () => {
    const samples = path.resolve(__dirname, "../../../../../../repo/scenes/samples");
    const titles = new Set(
      readdirSync(samples, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => (JSON.parse(readFileSync(path.join(samples, entry.name, "template.json"), "utf8")) as { name: string }).name),
    );
    for (const title of [...STARTER_TITLES, ...STARTER_TOUCH_TITLES, ...STARTER_KEYS_TITLES]) {
      expect(titles).toContain(title);
    }
  });

  it("picks no more than a frame holds", () => {
    expect(MAX_STARTER_SCENES).toBe(maxScenesPerFrame);
    const full = Array.from({ length: MAX_STARTER_SCENES }, (_, i) => String(i));
    expect(togglePick(full, "one more")).toEqual(full);
    expect(togglePick(full, "0")).toHaveLength(MAX_STARTER_SCENES - 1);
    expect(togglePick(["a"], "b")).toEqual(["a", "b"]);
  });

  it("asks the store for what the release runs", () => {
    expect(starterListingUrl("v2026.12.2")).toBe("/api/store/2026.12.2/repository.json");
    expect(starterListingUrl("local-dev")).toBe("/api/store/repository.json");
    expect(starterListingUrl(null)).toBe("/api/store/repository.json");
  });

  // The list is the whole store, anybody's scenes among them.
  it("says what a scene may do on the frame before it is ticked", () => {
    const [scene] = starterScenesOf([
      { flags: ["store", "frame", "unheard-of"], name: "Pretty clock", sceneId: "s1" } as Parameters<typeof starterScenesOf>[0][number],
    ]);
    expect(scene?.access).toEqual(["frame", "store"]);
  });

  // The Android frame's own picker (android-frame/) reads the same listing.
  it("says it in the same words on an Android frame", () => {
    const java = readFileSync(
      path.resolve(__dirname, "../../../../../../android-frame/src/net/frameos/frame/SceneStore.java"),
      "utf8",
    );
    const table = /ASKS = \{(.*?)\n {4}\};/s.exec(java)?.[1] ?? "";
    const asks = [...table.matchAll(/\{"([^"]+)", "([^"]+)"\}/g)].map(([, flag, words]) => [flag, words]);
    // No frame of this kind runs shell commands: such a scene is not listed at all.
    const risky = SCENE_PERMISSIONS.filter((flag) => sceneAccessFlagIsRisky(flag) && flag !== "shell");
    expect(asks).toEqual(risky.map((flag) => [flag, sceneAccessFlagLabel(flag)]));
  });
});
