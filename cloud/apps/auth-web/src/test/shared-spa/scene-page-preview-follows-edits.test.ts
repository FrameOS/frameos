// @vitest-environment jsdom
//
// The open Preview of a scene page runs the scenes as they are edited, like
// the scene store's. A frame's page and a backend's saved scene's handed it
// the scenes as they were when the panel opened and nothing after: an app
// edited and saved beside the preview never showed in it (2026-12-13).
import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiFetchMock = vi.hoisted(() => vi.fn<(input: string, init?: RequestInit) => Promise<Response>>());
vi.mock("../../../../../../frontend/src/utils/apiFetch", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, apiFetch: (input: string, init?: RequestInit) => apiFetchMock(input, init) };
});
// The page resolves its frame's preview proxy through the project.
vi.mock("../../../../../../frontend/src/utils/projectApi", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, cachedProjectId: () => 1 };
});

import { initKea } from "../../../../../../frontend/src/initKea";
import { framesModel } from "../../../../../../frontend/src/models/framesModel";
import { frameLogic } from "../../../../../../frontend/src/scenes/frame/frameLogic";
import { editAppLogic } from "../../../../../../frontend/src/scenes/frame/panels/EditApp/editAppLogic";
import {
  applyAiEventToTemplate,
  localSceneEditorLogic,
} from "../../../../../../frontend/src/scenes/workspace/localSceneEditorLogic";
import { sceneEditorPageLogic } from "../../../../../../frontend/src/scenes/workspace/sceneEditorPageLogic";
import type { FrameType } from "../../../../../../frontend/src/types";

type TestWindow = Window & { FRAMEOS_EMBEDDED_NO_BACKEND?: boolean };
const testWindow = window as TestWindow;
const frameId = 7 as unknown as FrameType["id"];

const config = JSON.stringify({ name: "Hello", category: "data", output: [{ name: "image", type: "image" }] });
const source = (word: string) => `export function get() { return frameos.svg("<svg>${word}</svg>") }`;

/** A scene that is one app, as a sample is written (docs/scene-apps.md). */
function oneAppScene(word: string): Record<string, unknown> {
  return {
    id: "hello",
    name: "Hello",
    app: "hello_app",
    apps: { hello_app: { name: "Hello", sources: { "config.json": config, "app.ts": source(word) } } },
    fields: [],
    settings: { refreshInterval: 60 },
  };
}

function appSource(scenes: readonly unknown[] | null): string | undefined {
  const scene = scenes?.[0] as { apps?: Record<string, { sources?: Record<string, string> }> } | undefined;
  return scene?.apps?.["hello_app"]?.sources?.["app.ts"];
}

beforeEach(() => {
  testWindow.FRAMEOS_EMBEDDED_NO_BACKEND = true;
  const frame = { id: 7, project_id: 1, name: "Desk", mode: "rpios", scenes: [oneAppScene("before")] };
  const template = { id: "saved", name: "Hello", scenes: [oneAppScene("before")] };
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith("/api/templates/")) {
      return Response.json(template);
    }
    if (url === "/api/assets") {
      return Response.json([]);
    }
    return /\/api\/frames$/.test(url) ? Response.json({ frames: [frame] }) : Response.json({ frame });
  });
  initKea();
});

afterEach(() => {
  delete testWindow.FRAMEOS_EMBEDDED_NO_BACKEND;
});

async function openFramePage() {
  framesModel.mount();
  const page = sceneEditorPageLogic({ frameId });
  page.mount();
  await waitFor(() => expect(page.values.scenes).toHaveLength(1));
  if (!page.values.panels.preview) {
    page.actions.togglePanel("preview", false);
  }
  await waitFor(() => expect(appSource(page.values.previewScenes)).toBe(source("before")));
  return page;
}

async function openApp() {
  const app = editAppLogic({ frameId, sceneId: "hello", nodeId: "app" });
  app.mount();
  await waitFor(() => expect(app.values.sources["app.ts"]).toBe(source("before")));
  return app;
}

describe("a frame's scene page", () => {
  it("runs an app's saved changes in the open preview", async () => {
    const page = await openFramePage();
    const app = await openApp();

    app.actions.updateFile("app.ts", source("after"));
    // The editor's own draft: not the scene's until it is saved there.
    expect(appSource(page.values.previewScenes)).toBe(source("before"));

    app.actions.saveChanges();
    expect(appSource(page.values.scenes)).toBe(source("after"));
    expect(appSource(page.values.previewScenes)).toBe(source("after"));
  });

  it("keeps a closed preview as it was, and opens it on the scenes of now", async () => {
    const page = await openFramePage();
    page.actions.togglePanel("preview", false);
    const app = await openApp();
    app.actions.updateFile("app.ts", source("after"));
    app.actions.saveChanges();
    expect(appSource(page.values.previewScenes)).toBe(source("before"));

    page.actions.togglePanel("preview", false);
    expect(appSource(page.values.previewScenes)).toBe(source("after"));
  });

  it("starts nothing again for a form rebuilt with the same scenes", async () => {
    const page = await openFramePage();
    const rendered = [oneAppScene("rendered by the AI")] as never;
    page.actions.showInPreview(rendered, "hello", false);

    // A broadcast, or a save's answer: new objects, the same scenes.
    const form = frameLogic({ frameId });
    form.actions.setFrameFormValues({ scenes: JSON.parse(JSON.stringify(form.values.scenes)) });
    expect(page.values.previewScenes).toBe(rendered);
  });
});

describe("a backend's saved scene", () => {
  async function openSavedScene() {
    const logic = localSceneEditorLogic({ templateId: "saved" });
    logic.mount();
    await waitFor(() => expect(logic.values.editorScenes).toHaveLength(1));
    if (!logic.values.panels.preview) {
      logic.actions.togglePanel("preview", false);
    }
    expect(appSource(logic.values.previewScenes)).toBe(source("before"));
    return logic;
  }

  it("runs what the editor reports in the open preview", async () => {
    const logic = await openSavedScene();
    logic.actions.editorScenesChanged([oneAppScene("after")] as never);
    expect(appSource(logic.values.previewScenes)).toBe(source("after"));
  });

  it("runs what the AI delivers in the open preview", async () => {
    const logic = await openSavedScene();
    applyAiEventToTemplate("saved", {
      type: "scenes",
      tool: "modify_scene",
      scenes: [oneAppScene("after")],
    } as never);
    expect(appSource(logic.values.latestScenes)).toBe(source("after"));
    expect(appSource(logic.values.previewScenes)).toBe(source("after"));
  });
});
