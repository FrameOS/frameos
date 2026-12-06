// The embedded editor (frameos-editor, the store's Editor panel) is a file
// tree: template.json, then each scene of the template as a folder holding
// its diagram and the apps it carries the source of, as folders of files. What the tree lists and the template.json
// it edits are pinned here; how the selection follows the diagram is in
// embedded-editor-file-tree-logic.test.ts.

import { describe, expect, it } from "vitest";
import type { FrameScene } from "../../../../../../frontend/src/types";
import {
  SCENE_DIAGRAM_FILE,
  isSceneApp,
  oneAppEntry,
  oneAppFile,
  sceneAppEntries,
  sceneAppWithFile,
  sceneFolderName,
  shownSelection,
  templateChangesFromJson,
  templateJsonText,
  type SceneTemplateMetadata,
} from "../../../../../../frontend/src/embed/sceneFiles";
import { expandSceneApp } from "../../../../../../frontend/src/utils/sceneApp";

function appNode(id: string, data: Record<string, unknown>) {
  return { id, type: "app", position: { x: 0, y: 0 }, data: { config: {}, ...data } };
}

const clock = {
  id: "clock",
  name: "Clock",
  nodes: [
    { id: "render", type: "event", position: { x: 0, y: 0 }, data: { keyword: "render" } },
    appNode("face", { keyword: "face", name: "Clock face" }),
    appNode("text1", { keyword: "render/text" }),
    appNode("text2", { keyword: "render/text" }),
    appNode("inline", { keyword: "inline", sources: { "app.ts": "", "config.json": "{}" } }),
    appNode("shared", { keyword: "weatherApp" }),
  ],
  edges: [],
  apps: {
    face: { name: "Face", sources: { "app.tsx": "" } },
    weatherApp: { name: "Weather", sources: {} },
  },
  settings: { execution: "interpreted" },
} as unknown as FrameScene;

const photos = {
  id: "photos",
  name: "  ",
  nodes: [appNode("album", { keyword: "repo/apps/image/photoAlbum", sources: { "app.ts": "" } })],
  edges: [],
  settings: { execution: "interpreted" },
} as unknown as FrameScene;

const template: SceneTemplateMetadata = {
  name: "Desk companion",
  description: "Two scenes",
  category: "fun",
  tags: ["clock", "photos"],
  frameosVersion: null,
};

describe("what the tree lists", () => {
  it("names a scene's folder after the scene, its id when it has no name", () => {
    expect(sceneFolderName(clock)).toBe("Clock");
    expect(sceneFolderName(photos)).toBe("photos");
    expect(SCENE_DIAGRAM_FILE).toBe("scene.json");
  });

  it("lists the scene's own apps as folders, in diagram order, and no built-in", () => {
    // The node's own name wins over the scene app's; the two render/text
    // nodes run a built-in app and are not files of the template.
    expect(sceneAppEntries(clock)).toEqual([
      { nodeId: "face", label: "Clock face", keyword: "face" },
      { nodeId: "inline", label: "inline", keyword: "inline" },
      { nodeId: "shared", label: "Weather", keyword: "weatherApp" },
    ]);
    expect(sceneAppEntries(photos)).toEqual([
      { nodeId: "album", label: "photoAlbum", keyword: "repo/apps/image/photoAlbum" },
    ]);
    expect(sceneAppEntries(null)).toEqual([]);
    expect(isSceneApp(clock, "face")).toBe(true);
    expect(isSceneApp(clock, "text1")).toBe(false);
    expect(isSceneApp(clock, "render")).toBe(false);
  });

  it("tells two nodes of one name apart by their node ids", () => {
    const twice = {
      ...clock,
      nodes: [
        appNode("a", { keyword: "x", sources: { "app.ts": "" } }),
        appNode("b", { keyword: "x", sources: { "app.ts": "" } }),
      ],
      apps: {},
    } as unknown as FrameScene;
    expect(sceneAppEntries(twice).map((entry) => entry.label)).toEqual(["x (a)", "x (b)"]);
  });

  it("falls back to the scene's diagram when the open app's node is gone", () => {
    const open = { kind: "app", sceneId: "clock", nodeId: "face" } as const;
    expect(shownSelection(open, [clock])).toEqual(open);
    expect(shownSelection({ ...open, nodeId: "deleted" }, [clock])).toEqual({ kind: "diagram" });
    expect(shownSelection({ ...open, nodeId: "text1" }, [clock])).toEqual({ kind: "diagram" });
    expect(shownSelection(open, [photos])).toEqual({ kind: "diagram" });
    expect(shownSelection({ kind: "template" }, [])).toEqual({ kind: "template" });
  });

  it("finds the first of a scene's own apps that has a file, inline or shared", () => {
    expect(sceneAppWithFile(clock, "app.tsx")).toBe("face");
    expect(sceneAppWithFile(clock, "app.ts")).toBe("inline");
    expect(sceneAppWithFile(clock, "config.json")).toBe("inline");
    expect(sceneAppWithFile(clock, "nope.ts")).toBeNull();
    // A built-in app's files are not the scene's, and a prototype key is no file.
    expect(sceneAppWithFile(clock, "toString")).toBeNull();
    expect(sceneAppWithFile(null, "app.tsx")).toBeNull();
  });
});

describe("a scene that is one app", () => {
  // As the editor holds it: the graph it stands for (docs/scene-apps.md).
  const snake = expandSceneApp({
    id: "snake",
    name: "Snake",
    app: "snake",
    apps: { snake: { name: "Snake", sources: { "config.json": "{}", "app.tsx": "", "core.ts": "" } } },
  }) as unknown as FrameScene;

  it("is its app's files, with no diagram file or folder of the app's", () => {
    expect(oneAppEntry(snake)).toEqual({ nodeId: "app", label: "Snake", keyword: "snake" });
    expect(oneAppFile(snake, oneAppEntry(snake)!)).toBe("app.tsx");
    // A scene of more than that, or one whose only app is built in, is a graph.
    expect(oneAppEntry(clock)).toBeNull();
    expect(oneAppEntry(photos)).toBeNull();
    expect(oneAppEntry(null)).toBeNull();
    const more = { ...snake, nodes: [...(snake.nodes ?? []), appNode("text", { keyword: "render/text" })] };
    expect(oneAppEntry(more as FrameScene)).toBeNull();
  });

  it("opens on its first file when it has no entry file", () => {
    const data = expandSceneApp({
      id: "data",
      app: "feed",
      apps: { feed: { sources: { "config.json": "{}" } } },
    }) as unknown as FrameScene;
    expect(oneAppFile(data, oneAppEntry(data)!)).toBe("config.json");
    const empty = expandSceneApp({ id: "e", app: "x", apps: { x: {} } }) as unknown as FrameScene;
    expect(oneAppFile(empty, oneAppEntry(empty)!)).toBeNull();
  });
});

describe("template.json", () => {
  it("is the zip's manifest: the listing, then the scenes' path", () => {
    expect(JSON.parse(templateJsonText(template))).toEqual({
      name: "Desk companion",
      description: "Two scenes",
      category: "fun",
      tags: ["clock", "photos"],
      scenes: "./scenes.json",
    });
    expect(
      JSON.parse(templateJsonText({ ...template, description: null, category: null, tags: [] })),
    ).toEqual({
      name: "Desk companion",
      scenes: "./scenes.json",
    });
  });

  it("turns an edited source into the listing changes it asks for", () => {
    const edited = JSON.parse(templateJsonText(template));
    edited.description = "Three scenes";
    edited.tags = ["clock"];
    edited.frameosVersion = "2026.11.3";
    delete edited.category;
    expect(templateChangesFromJson(JSON.stringify(edited), template)).toEqual({
      changes: {
        description: "Three scenes",
        category: null,
        frameosVersion: "2026.11.3",
        tags: ["clock"],
      },
    });
    expect(templateChangesFromJson(templateJsonText(template), template)).toEqual({ changes: {} });
  });

  it("refuses what it cannot apply, with a reason to show", () => {
    expect(templateChangesFromJson("{", template)).toHaveProperty("error");
    expect(templateChangesFromJson("[]", template)).toEqual({
      error: "template.json is an object",
    });
    expect(templateChangesFromJson(JSON.stringify({ name: "Renamed" }), template)).toEqual({
      error: "The name follows the scene's: rename it from the bar",
    });
    expect(
      templateChangesFromJson(JSON.stringify({ name: template.name, tags: "clock" }), template),
    ).toEqual({
      error: '"tags" is a list of strings',
    });
    expect(
      templateChangesFromJson(JSON.stringify({ name: template.name, category: 3 }), template),
    ).toEqual({
      error: '"category" is a string',
    });
  });
});
