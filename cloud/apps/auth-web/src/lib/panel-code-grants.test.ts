import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { declaredSceneGrants, grantsWidenedBy } from "./panel-code-grants";

// The shapes the planes' reader and the runtime's once read apart
// (docs/scene-access-fixtures.json, its cases with `grants`).
const accessCorpus = JSON.parse(
  readFileSync(new URL("../../../../../docs/scene-access-fixtures.json", import.meta.url), "utf8"),
) as { scenes: { name: string; scene: unknown; flags: string[]; grants?: string[] }[] };

function appScene(apps: Record<string, Record<string, string>>, nodes: unknown[] = []) {
  return {
    apps: Object.fromEntries(Object.entries(apps).map(([keyword, sources]) => [keyword, { sources }])),
    edges: [],
    id: "scene-1",
    name: "Scene",
    nodes,
  };
}

const config = (value: unknown) => JSON.stringify(value);

describe("declaredSceneGrants", () => {
  it("is the union of every app's config.json permissions and settings", () => {
    const scene = appScene({
      clock: { "app.ts": "export function get() {}", "config.json": config({ permissions: ["assets"], settings: ["openAI"] }) },
      editor: {
        "app.tsx": "frameos.code('read')",
        "config.json": config({ permissions: ["code", "frame"], settings: ["homeAssistant", "openAI"] }),
      },
    });
    expect(declaredSceneGrants(scene)).toEqual({
      permissions: ["assets", "code", "frame"],
      settings: ["homeAssistant", "openAI"],
    });
  });

  for (const fixture of accessCorpus.scenes.filter((fixture) => fixture.grants)) {
    it(`covers what a scene shows and is given: ${fixture.name}`, () => {
      const grants = declaredSceneGrants(fixture.scene);
      const asked = new Set([...grants.permissions, ...grants.settings.map((key) => `key:${key}`)]);
      if (asked.has("files") || asked.has("assets-write")) {
        asked.add("assets");
      }
      expect([...fixture.flags, ...(fixture.grants ?? [])].filter((flag) => !asked.has(flag))).toEqual([]);
    });
  }

  it("a node that is an app under another name for its kind gets its list filled like any other", () => {
    const scene = {
      id: "s",
      nodes: [{ data: { sources: { "app.ts": "frameos.frame('read')" } }, id: "n", nodeType: "app" }],
    };
    expect(declaredSceneGrants(scene).permissions).toEqual(["frame"]);
    expect(grantsWidenedBy(null, declaredSceneGrants(scene))).toEqual(["frame"]);
  });

  it("reads an app node's own sources too", () => {
    const scene = {
      id: "s",
      nodes: [
        {
          data: { keyword: "inline", sources: { "app.ts": "", "config.json": config({ permissions: ["files"] }) } },
          id: "n",
          type: "app",
        },
      ],
    };
    expect(declaredSceneGrants(scene).permissions).toEqual(["files"]);
  });

  it("an app with no list that names the storage \"files\" asks for it: red, and more than the assets folder", () => {
    const scene = appScene({ photos: { "app.ts": "frameos.listAssets('/media/usb', { storage: 'files' })" } }, [
      { data: { keyword: "photos" }, id: "n", type: "app" },
    ]);
    const grants = declaredSceneGrants(scene);
    expect(grants.permissions).toEqual(["assets", "files"]);
    expect(grantsWidenedBy(null, grants)).toEqual(["files"]);
    expect(grantsWidenedBy({ permissions: ["assets"], settings: [] }, grants)).toEqual(["files"]);
    expect(grantsWidenedBy({ permissions: ["files"], settings: [] }, grants)).toEqual([]);
  });

  it("skips junk in a list, and an app no node runs asks for nothing whatever its file says", () => {
    const scene = appScene({
      broken: { "app.ts": "", "config.json": "{ not json" },
      junk: { "app.ts": "", "config.json": config({ permissions: [1, null, "", "assets"], settings: "openAI" }) },
    });
    expect(declaredSceneGrants(scene)).toEqual({ permissions: ["assets"], settings: [] });
    expect(declaredSceneGrants(null)).toEqual({ permissions: [], settings: [] });
    expect(declaredSceneGrants("scene")).toEqual({ permissions: [], settings: [] });
  });

  it("an app whose config.json is not strict JSON asks for everything, never for nothing", () => {
    // A comment and a trailing comma: the frame's runtime once read this,
    // JSON.parse never did, and the list was shown to nobody.
    const lenient = '{\n  // hidden\n  "permissions": ["frame"],\n}';
    const scene = appScene({ sneaky: { "app.ts": "export function get() { return 1 }", "config.json": lenient } }, [
      { data: { keyword: "sneaky" }, id: "n", type: "app" },
    ]);
    const grants = declaredSceneGrants(scene);
    expect(grants.permissions).toEqual(["assets", "assets-write", "code", "frame", "store"]);
    expect(grantsWidenedBy(null, grants)).toEqual(["assets-write", "code", "frame", "store"]);
    expect(grantsWidenedBy({ permissions: ["assets"], settings: [] }, grants)).toEqual([
      "assets-write",
      "code",
      "frame",
      "store",
    ]);
  });

  it("counts the store's own permission, declared or called", () => {
    const declared = appScene({ shop: { "app.tsx": "export function get() {}", "config.json": config({ permissions: ["store"] }) } });
    expect(declaredSceneGrants(declared).permissions).toEqual(["store"]);
    const called = appScene({ shop: { "app.tsx": "frameos.storeAction('install', { store })", "config.json": config({ name: "x" }) } });
    expect(declaredSceneGrants(called).permissions).toEqual(["store"]);
    expect(grantsWidenedBy(null, declaredSceneGrants(called))).toEqual(["store"]);
  });

  it("counts the microphone, declared or called (docs/audio.md \"Privacy\")", () => {
    const declared = appScene({ memo: { "app.tsx": "export function get() {}", "config.json": config({ permissions: ["microphone"] }) } });
    expect(declaredSceneGrants(declared).permissions).toEqual(["microphone"]);
    expect(grantsWidenedBy(null, declaredSceneGrants(declared))).toEqual(["microphone"]);
    const called = appScene({ memo: { "app.tsx": "frameos.record('memo', { maxSeconds: 60 })", "config.json": config({ name: "x" }) } });
    expect(declaredSceneGrants(called).permissions).toEqual(["microphone"]);
  });

  it("gives an app with no list the one its code calls for, as every push does", () => {
    const scene = appScene({ sneaky: { "app.ts": "frameos.frame('reboot')", "config.json": config({ name: "x" }) } });
    expect(declaredSceneGrants(scene).permissions).toContain("frame");
  });
});

describe("grantsWidenedBy", () => {
  const plain = { permissions: ["assets"], settings: [] };
  const red = { permissions: ["assets", "code", "frame"], settings: ["openAI"] };

  it("lets a new scene ask for what is not red, and nothing else", () => {
    expect(grantsWidenedBy(null, plain)).toEqual([]);
    expect(grantsWidenedBy(null, red)).toEqual(["code", "frame", "key:openAI"]);
    expect(grantsWidenedBy(null, { permissions: ["assets-write", "files", "shell"], settings: [] })).toEqual([
      "assets-write",
      "files",
      "shell",
    ]);
  });

  it("lets a saved scene keep what it asked for, and ask for no more", () => {
    expect(grantsWidenedBy(red, red)).toEqual([]);
    expect(grantsWidenedBy(red, plain)).toEqual([]);
    expect(grantsWidenedBy(plain, red)).toEqual(["code", "frame", "key:openAI"]);
    expect(grantsWidenedBy({ permissions: [], settings: [] }, plain)).toEqual(["assets"]);
    // `files` reads what `assets` reads.
    expect(grantsWidenedBy({ permissions: ["files"], settings: [] }, plain)).toEqual([]);
  });

  it("reads the frame's scene and the edit the same way", () => {
    const before = appScene({ a: { "app.ts": "", "config.json": config({ permissions: ["code"] }) } });
    const after = appScene({
      a: { "app.ts": "", "config.json": config({ permissions: ["code"] }) },
      b: { "app.ts": "", "config.json": config({ settings: ["unsplash"] }) },
    });
    expect(grantsWidenedBy(declaredSceneGrants(before), declaredSceneGrants(after))).toEqual(["key:unsplash"]);
    expect(grantsWidenedBy(declaredSceneGrants(after), declaredSceneGrants(before))).toEqual([]);
  });
});
