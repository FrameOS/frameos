// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useRef, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sceneDraftKey, writeSceneDraft } from "../lib/scene-draft";
import { singlePanelFor } from "../../../../../frontend/src/sceneWorkspace/lib/scene-views";
import {
  PANELS_STORAGE_KEY,
  SceneEditorModal,
  editorViewportForWidthChange,
  listingIconFor,
  panelColumnTemplate,
} from "./SceneEditorModal";

// The embedded editor is kea + reactflow + Monaco: stood in for by a stub
// that shows the props this workspace is responsible for, lets a test push
// an edit through onScenesChanged, switch scene tabs, and answers the host's
// rename through apiRef the way the real editor does (an echo of the
// renamed scenes through onScenesChanged).
type StubEditorApi = {
  renameScene: (sceneId: string, name: string) => void;
  setSceneIsLayout: (sceneId: string, isLayout: boolean) => void;
  panBy: (dx: number, dy: number) => void;
  fitView: () => void;
};
type StubEditorProps = {
  scenes: unknown[];
  showPreviewButton?: boolean | undefined;
  onScenesChanged?: ((scenes: unknown[]) => void) | undefined;
  onSelectedSceneChanged?: ((sceneId: string | null) => void) | undefined;
  apiRef?: { current: StubEditorApi | null } | undefined;
  /** What the real editor shows as template.json's form (the info panel). */
  templateContent?: ReactNode;
  initialFile?: "template" | "diagram" | undefined;
  initialAppFile?: string | undefined;
  initialTreeOpen?: boolean | undefined;
  theme?: "light" | "dark" | undefined;
};
const renameCalls: Array<[string, string]> = [];
const isLayoutCalls: Array<[string, boolean]> = [];
const panCalls: Array<[number, number]> = [];
let fitCalls = 0;
function StubEditor(props: StubEditorProps) {
  const currentRef = useRef(props.scenes);
  useEffect(() => {
    currentRef.current = props.scenes;
  }, [props.scenes]);
  const emit = (scenes: unknown[]) => {
    currentRef.current = scenes;
    props.onScenesChanged?.(scenes);
  };
  useEffect(() => {
    const apiRef = props.apiRef;
    if (!apiRef) {
      return;
    }
    apiRef.current = {
      fitView: () => {
        fitCalls += 1;
      },
      panBy: (dx, dy) => {
        panCalls.push([dx, dy]);
      },
      renameScene: (sceneId, name) => {
        renameCalls.push([sceneId, name]);
        emit(
          currentRef.current.map((scene) => {
            const entry = scene as { id: string };
            return entry.id === sceneId ? { ...entry, name } : entry;
          }),
        );
      },
      setSceneIsLayout: (sceneId, isLayout) => {
        isLayoutCalls.push([sceneId, isLayout]);
        emit(
          currentRef.current.map((scene) => {
            const entry = scene as { id: string };
            return entry.id === sceneId ? { ...entry, settings: isLayout ? { isLayout: true } : {} } : entry;
          }),
        );
      },
    };
    return () => {
      apiRef.current = null;
    };
  });
  return (
    <div
      data-initial-app-file={props.initialAppFile}
      data-initial-tree-open={String(props.initialTreeOpen ?? true)}
      data-theme={props.theme}
      data-initial-file={props.initialFile}
      data-scenes={JSON.stringify(props.scenes)}
      data-show-preview={String(props.showPreviewButton)}
      data-testid="editor"
    >
      {props.templateContent}
      <button onClick={() => emit([{ id: "s1", name: "Edited" }])} type="button">
        emit edit
      </button>
      <button
        // What the real editor does right after init: the same scenes,
        // normalised (keys reordered, defaults filled in).
        onClick={() => emit([{ edges: [], id: "s1", name: "Loaded", nodes: [], default: true }])}
        type="button"
      >
        emit echo
      </button>
      <button onClick={() => props.onSelectedSceneChanged?.("s2")} type="button">
        select s2
      </button>
    </div>
  );
}
vi.mock("next/dynamic", () => ({ default: () => StubEditor }));

type PanelProps = {
  scenes: readonly unknown[];
  editorSceneId?: string | null | undefined;
  onViewportChange?: ((size: { width: number; height: number }) => void) | undefined;
  initialDevice?: string | undefined;
  initialMemoryDevice?: string | undefined;
  rememberSettings?: boolean | undefined;
};
vi.mock("../../../../../frontend/src/sceneWorkspace/SceneLivePreview", () => ({
  SceneLivePreviewPanel: (props: PanelProps) => (
    <div
      data-device={props.initialDevice ?? ""}
      data-editor-scene={props.editorSceneId ?? ""}
      data-memory={props.initialMemoryDevice ?? ""}
      data-remember={String(props.rememberSettings ?? true)}
      data-props={JSON.stringify(Object.keys(props).sort())}
      data-scenes={JSON.stringify(props.scenes)}
      data-testid="preview-panel"
    >
      <button onClick={() => props.onViewportChange?.({ height: 1600, width: 1200 })} type="button">
        rotate preview
      </button>
    </div>
  ),
}));
type AiPanelProps = {
  initialPrompt?: string | undefined;
  width: number;
  height: number;
  onScenes: (event: { type: "scenes"; tool: "modify_scene"; title?: string; scenes: unknown[] }) => unknown;
};
vi.mock("../../../../../frontend/src/sceneWorkspace/SceneAiPanel", () => ({
  SceneAiPanel: (props: AiPanelProps) => (
    <div data-prompt={props.initialPrompt ?? ""} data-size={`${props.width}x${props.height}`} data-testid="ai-panel">
      <button
        onClick={() =>
          props.onScenes({
            scenes: [{ default: true, edges: [], id: "s1", name: "Loaded", nodes: [] }],
            title: "Made the clock bigger",
            tool: "modify_scene",
            type: "scenes",
          })
        }
        type="button"
      >
        emit ai scenes
      </button>
    </div>
  ),
}));
type InfoProps = {
  heading?: ReactNode;
  scene: { name: string };
  isLayout?: boolean | undefined;
  draft?: { onIsLayoutChange?: ((isLayout: boolean) => void) | undefined } | undefined;
};
vi.mock("./SceneInfoPanel", () => ({
  SceneInfoPanel: (props: InfoProps) => (
    <div data-is-layout={String(props.isLayout)} data-scene={props.scene.name} data-testid="info-panel">
      <div data-testid="info-heading">{props.heading}</div>
      <button onClick={() => props.draft?.onIsLayoutChange?.(true)} type="button">
        make layout
      </button>
      <button onClick={() => props.draft?.onIsLayoutChange?.(false)} type="button">
        make normal
      </button>
    </div>
  ),
}));
type InstallDialogProps = {
  installVersion: number | null;
  signedIn: boolean;
  returnTo: string;
  pageUrl: string;
  onClose: () => void;
};
vi.mock("./SceneInstallDialog", () => ({
  SceneInstallDialog: (props: InstallDialogProps) => (
    <div
      data-page-url={props.pageUrl}
      data-return-to={props.returnTo}
      data-signed-in={String(props.signedIn)}
      data-testid="install-dialog"
      data-version={props.installVersion ?? ""}
    >
      <button onClick={props.onClose} type="button">
        close install
      </button>
    </div>
  ),
}));
const { pushMock, refreshMock } = vi.hoisted(() => ({ pushMock: vi.fn(), refreshMock: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, refresh: refreshMock }),
}));

const loadedScenes = [{ default: true, id: "s1", name: "Loaded" }];
const twoScenes = [...loadedScenes, { id: "s2", name: "Second" }];
/** What scenes.json serves for ?version=1 (the latest is `scenesJson`). */
const v1Scenes = [{ default: true, id: "s1", name: "Loaded v1" }];
let scenesJson: unknown[] = loadedScenes;
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.includes("/scenes.json")) {
    return Response.json(url.includes("version=1") ? v1Scenes : scenesJson);
  }
  if (url.endsWith("/content") && init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as { message?: string };
    return Response.json({ ok: true, scene: { message: body.message || null, version: 3 } });
  }
  throw new Error(`Unexpected fetch: ${url}`);
});

/** The body of the most recent save (a retry after a failed one counts). */
function postedContent() {
  const call = [...fetchMock.mock.calls].reverse().find(([input]) => String(input).endsWith("/content"));
  return call ? (JSON.parse(String(call[1]?.body)) as { message?: string; scenes: { name: string }[] }) : null;
}

function scenesJsonUrls() {
  return fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => url.includes("/scenes.json"));
}

function scenesJsonInits() {
  return fetchMock.mock.calls.filter(([input]) => String(input).includes("/scenes.json")).map(([, init]) => init);
}

function versionSelect() {
  return screen.getByRole("combobox", { name: "Version" }) as HTMLSelectElement;
}

function versionOptions() {
  return Array.from(versionSelect().options).map((option) => option.textContent);
}

/** The bar's Save, through the dialog it opens: types the "what changed"
 * note when one is given, then publishes. */
async function saveVersion(message?: string) {
  fireEvent.click(screen.getByRole("button", { name: /Save as new version/ }));
  const dialog = await screen.findByRole("dialog", { name: /^Save / });
  if (message !== undefined) {
    fireEvent.change(within(dialog).getByLabelText("What changed? (optional)"), {
      target: { value: message },
    });
  }
  fireEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
}

function renameInput() {
  return screen.getByRole("textbox", { name: "Scene name" }) as HTMLInputElement;
}

const versions = [
  { createdAt: "2026-08-10T10:00:00.000Z", message: null, version: 1, yankedAt: null },
  { createdAt: "2026-08-24T10:00:00.000Z", message: "Warmer palette", version: 2, yankedAt: null },
];

// What the page hands the workspace for its Info panel (the panel itself is
// stubbed above; only the plumbing is under test here).
const info = {
  framesUrl: "https://cloud.frameos.net/frames/",
  images: [],
  installableFrames: null,
  isAdmin: false,
  isOwner: true,
  pageUrl: "https://scenes.frameos.net/s/clock",
  scene: {
    accountId: "acc-1",
    category: null,
    description: null,
    downloadCount: 0,
    frameosVersion: null,
    icon: null,
    id: "scene-1",
    latestVersion: 2,
    name: "Clock",
    publisher: "Marius",
    pulledReason: null,
    riskFlags: [],
    slug: "clock",
    status: "active",
    tags: [],
    updatedAt: "2026-08-24T10:00:00.000Z",
    visibility: "public",
  },
  signedIn: true,
  versions: versions.map((version) => ({
    ...version,
    frameosVersion: null,
    images: [],
    listing: { category: null, description: null, frameosVersion: null, tags: [] },
    sha256: "0123456789abcdef0123456789abcdef",
    sizeBytes: 1024,
  })),
};

type ToggleName = "Editor" | "AI" | "Preview";

/** The bar's copy of the toggles: with every panel closed the workspace
 * shows a second, larger set in the middle of the page. */
function barToggles(): HTMLElement {
  return document.querySelector(".editor-modal__bar .editor-modal__panels") as HTMLElement;
}

function panelToggle(name: ToggleName) {
  return within(barToggles()).getByRole("button", { name }) as HTMLButtonElement;
}

function pressed(): Record<ToggleName, boolean | null> {
  const read = (name: ToggleName) => {
    const button = within(barToggles()).queryByRole("button", { name });
    return button ? button.getAttribute("aria-pressed") === "true" : null;
  };
  return { AI: read("AI"), Editor: read("Editor"), Preview: read("Preview") };
}

function toggleOrder() {
  return Array.from(barToggles().querySelectorAll("button")).map((button) => button.textContent);
}

function editorCell() {
  return document.querySelector(".editor-modal__editor") as HTMLElement;
}

function backButton() {
  return screen.getByRole("button", { name: "Back" });
}

function storedPanels() {
  return JSON.parse(window.localStorage.getItem(PANELS_STORAGE_KEY) ?? "null");
}

function remember(panels: Record<string, boolean>) {
  window.localStorage.setItem(PANELS_STORAGE_KEY, JSON.stringify(panels));
}

function setReferrer(value: string) {
  Object.defineProperty(document, "referrer", { configurable: true, value });
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  window.localStorage.clear();
  window.history.replaceState(null, "", "/s/clock");
  setReferrer("");
  scenesJson = loadedScenes;
  renameCalls.length = 0;
  isLayoutCalls.length = 0;
  panCalls.length = 0;
  fitCalls = 0;
  pushMock.mockClear();
  refreshMock.mockClear();
});

afterEach(() => {
  cleanup();
  fetchMock.mockClear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SceneEditorModal embedded", () => {
  const embed = {
    device: "sensecap-indicator",
    file: "app.tsx",
    memory: "esp32",
    pageUrl: "https://scenes.frameos.net/s/clock",
    storeUrl: "https://scenes.frameos.net/",
  };

  it("is Editor and Preview on the asked file and device, whatever this browser remembers", async () => {
    remember({ ai: true, editor: false, preview: false });
    window.history.replaceState(null, "", "/s/clock?embed=1#scene-ai");
    writeSceneDraft("scene-1", {
      baseVersion: 2,
      images: [],
      listing: { category: null, description: null, frameosVersion: null, tags: [] },
      savedAt: new Date().toISOString(),
      scenes: [{ id: "s1", name: "A visitor's old edit" }],
    });
    render(<SceneEditorModal embed={embed} sceneId="scene-1" versions={versions} />);
    // The remembered set and the hash are ignored.
    expect(toggleOrder()).toEqual(["Editor", "AI", "Preview"]);
    expect(pressed()).toEqual({ AI: false, Editor: true, Preview: true });
    const editor = await screen.findByTestId("editor");
    expect(editor.dataset.initialAppFile).toBe("app.tsx");
    // The embed's column is narrow: the file tree starts folded away.
    expect(editor.dataset.initialTreeOpen).toBe("false");
    // The published scene, not the draft.
    expect(editor.dataset.scenes).toBe(JSON.stringify(loadedScenes));
    expect(screen.queryByText("Restored unsaved edits")).toBeNull();
    const panel = await screen.findByTestId("preview-panel");
    expect(panel.dataset.device).toBe("sensecap-indicator");
    expect(panel.dataset.memory).toBe("esp32");
    expect(panel.dataset.remember).toBe("false");

    // An edit is kept nowhere, and a panel change is written nowhere.
    fireEvent.click(within(editor).getByRole("button", { name: "emit edit" }));
    fireEvent.click(panelToggle("Preview"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    // The old draft is left as it was for the store's own page.
    expect(JSON.parse(window.localStorage.getItem(sceneDraftKey("scene-1")) ?? "null")?.scenes).toEqual([
      { id: "s1", name: "A visitor's old edit" },
    ]);
    expect(storedPanels()).toEqual({ ai: true, editor: false, preview: false });
    expect(window.location.hash).toBe("#scene-ai");
  });

  it("opens the scene's page in the whole window for what needs it, with the visitor's edits", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(
      <SceneEditorModal
        canFork={false}
        canSave={false}
        downloadUrl="/api/store/scenes/scene-1/download"
        embed={embed}
        loginUrl="https://cloud.frameos.net/login"
        sceneId="scene-1"
        versions={versions}
      />,
    );
    const editor = await screen.findByTestId("editor");
    // The store's own bar: each link leaves the frame for the whole window.
    const signIn = screen.getByRole("link", { name: /Sign in to edit/ });
    expect(signIn.getAttribute("target")).toBe("_top");
    expect(signIn.getAttribute("href")).toBe(
      `https://cloud.frameos.net/login?return_to=${encodeURIComponent(embed.pageUrl)}`,
    );
    const install = screen.getByRole("link", { name: /Install/ });
    expect([install.getAttribute("href"), install.getAttribute("target")]).toEqual([embed.pageUrl, "_top"]);
    expect(screen.getByRole("link", { name: /Download/ }).getAttribute("target")).toBe("_top");

    // An edit goes along, as the draft the page restores (on the version it loads).
    fireEvent.click(within(editor).getByRole("button", { name: "emit echo" }));
    fireEvent.click(within(editor).getByRole("button", { name: "emit edit" }));
    fireEvent.click(signIn);
    expect(JSON.parse(window.localStorage.getItem(sceneDraftKey("scene-1"))!)).toMatchObject({
      baseVersion: 2,
      scenes: [{ id: "s1", name: "Edited" }],
    });

    // Back: the store's front page, as from the scene's own page.
    fireEvent.click(screen.getByRole("button", { name: "Back to the scene store" }));
    expect(open).toHaveBeenLastCalledWith(embed.storeUrl, "_top");
    // The AI and another version: the scene's page, in the whole window.
    fireEvent.click(panelToggle("AI"));
    expect(open).toHaveBeenLastCalledWith(`${embed.pageUrl}#scene-editor-preview-ai`, "_top");
    expect(screen.queryByTestId("ai-panel")).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "Version" }), { target: { value: "1" } });
    expect(open).toHaveBeenLastCalledWith(`${embed.pageUrl}?version=1`, "_top");
  });

  it("offers a signed-in visitor Fork, which opens the scene's page with the edits", async () => {
    render(<SceneEditorModal canFork={false} embed={embed} sceneId="scene-1" signedIn versions={versions} />);
    await screen.findByTestId("editor");
    const fork = screen.getByRole("link", { name: /Fork & save copy/ });
    expect([fork.getAttribute("href"), fork.getAttribute("target")]).toEqual([embed.pageUrl, "_top"]);
    expect(screen.queryByRole("link", { name: /Sign in to edit/ })).toBeNull();
  });

  it("wears the page's theme and follows it when it changes", async () => {
    render(<SceneEditorModal embed={embed} sceneId="scene-1" versions={versions} />);
    const editor = await screen.findByTestId("editor");
    expect(editor.dataset.theme).toBe("light");
    act(() => {
      document.documentElement.classList.add("theme-dark");
    });
    await waitFor(() => expect(screen.getByTestId("editor").dataset.theme).toBe("dark"));
    act(() => {
      document.documentElement.classList.remove("theme-dark");
    });
    await waitFor(() => expect(screen.getByTestId("editor").dataset.theme).toBe("light"));
  });

  it("tells the page framing it once the scene is in", async () => {
    const postMessage = vi.fn();
    vi.spyOn(window, "parent", "get").mockReturnValue({ postMessage } as unknown as Window);
    render(<SceneEditorModal embed={embed} sceneId="scene-1" versions={versions} />);
    await screen.findByTestId("editor");
    await waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: "frameos-store:embed-ready" }, "*"));
  });
});

describe("SceneEditorModal landing", () => {
  it("lands on Editor + Preview with nothing remembered and no hash, the editor on template.json", async () => {
    render(<SceneEditorModal info={info} sceneId="scene-1" versions={versions} />);
    expect(toggleOrder()).toEqual(["Editor", "AI", "Preview"]);
    expect(pressed()).toEqual({ AI: false, Editor: true, Preview: true });
    // The scene page's info is the editor's template.json, and what it opens on.
    const editor = await screen.findByTestId("editor");
    expect(within(editor).getByTestId("info-panel")).toBeTruthy();
    expect(editor.dataset.initialFile).toBe("template");
    expect(screen.queryByRole("complementary", { name: "Scene info" })).toBeNull();
    expect(screen.queryByTestId("ai-panel")).toBeNull();
    // The preview mounts once scenes.json is in, on the loaded scenes.
    const panel = await screen.findByTestId("preview-panel");
    expect(panel.dataset.scenes).toBe(JSON.stringify(loadedScenes));
    // The panel runs the editor's scenes, nothing else: no source plumbing.
    expect(JSON.parse(panel.dataset.props!)).toEqual([
      "canSaveToGallery",
      "editorSceneId",
      "height",
      "onImageRegistered",
      "onViewportChange",
      "sceneId",
      "scenes",
      "settingsUrl",
      "width",
    ]);
    // The editor mounts with the scenes, in its own column.
    await screen.findByTestId("editor");
    expect(editorCell().hidden).toBe(false);
    // Landing writes neither the URL nor the memory.
    expect(window.location.hash).toBe("");
    expect(storedPanels()).toBeNull();
  });

  it("follows the remembered set, reading a pre-Editor-toggle memory as editor on", async () => {
    remember({ ai: true, preview: false });
    const { unmount } = render(<SceneEditorModal info={info} sceneId="scene-1" />);
    expect(pressed()).toEqual({ AI: true, Editor: true, Preview: false });
    await screen.findByTestId("editor");
    expect(screen.getByTestId("editor").dataset.showPreview).toBe("false");
    expect(screen.getByTestId("ai-panel")).toBeTruthy();
    unmount();

    // A remembered Info column (retired) reads as the Editor, where its
    // content is now.
    remember({ ai: false, editor: false, info: true, preview: false });
    render(<SceneEditorModal info={info} sceneId="scene-1" />);
    expect(pressed()).toEqual({ AI: false, Editor: true, Preview: false });
  });

  it("honours every hash spelling, bringing old ones onto today's", async () => {
    const cases: Array<[string, Record<ToggleName, boolean>, string]> = [
      ["#scene-editor", { AI: false, Editor: true, Preview: false }, "#scene-editor"],
      ["#scene-editor-preview", { AI: false, Editor: true, Preview: true }, "#scene-editor-preview"],
      ["#scene-editor-ai", { AI: true, Editor: true, Preview: false }, "#scene-editor-ai"],
      // The retired Info column's links open the editor (its template.json).
      ["#scene-editor-info-preview-ai", { AI: true, Editor: true, Preview: true }, "#scene-editor-preview-ai"],
      ["#live-preview", { AI: false, Editor: false, Preview: true }, "#scene-preview"],
      ["#scene-info-preview", { AI: false, Editor: true, Preview: true }, "#scene-editor-preview"],
      ["#scene-ai-info", { AI: true, Editor: true, Preview: false }, "#scene-editor-ai"],
    ];
    for (const [hash, expected, canonical] of cases) {
      window.history.replaceState(null, "", `/s/clock${hash}`);
      const { unmount } = render(<SceneEditorModal info={info} sceneId="scene-1" />);
      expect(pressed()).toEqual(expected);
      expect(window.location.hash).toBe(canonical);
      unmount();
      window.localStorage.clear();
    }
  });

  it("follows the hash live (back/forward, a hand-edited URL)", async () => {
    render(<SceneEditorModal info={info} sceneId="scene-1" />);
    expect(pressed()).toEqual({ AI: false, Editor: true, Preview: true });
    window.history.replaceState(null, "", "/s/clock#scene-editor-ai");
    act(() => window.dispatchEvent(new Event("hashchange")));
    expect(pressed()).toEqual({ AI: true, Editor: true, Preview: false });
    window.history.replaceState(null, "", "/s/clock");
    act(() => window.dispatchEvent(new Event("popstate")));
    // No hash: back to what is remembered (nothing) → the default.
    expect(pressed()).toEqual({ AI: false, Editor: true, Preview: true });
  });

  it("drops the panels a scene cannot show", async () => {
    window.history.replaceState(null, "", "/s/clock#scene-preview");
    const { unmount } = render(<SceneEditorModal canRemix={false} sceneId="scene-1" />);
    expect(toggleOrder()).toEqual(["Editor", "Preview"]);
    expect(pressed()).toEqual({ AI: null, Editor: false, Preview: true });
    expect(window.location.hash).toBe("#scene-preview");
    unmount();

    // Without page info, template.json is the editor's own form and the
    // editor opens on the diagram.
    window.history.replaceState(null, "", "/s/clock#scene-editor");
    const second = render(<SceneEditorModal sceneId="scene-1" />);
    const editor = await screen.findByTestId("editor");
    expect(editor.dataset.initialFile).toBe("diagram");
    expect(screen.queryByTestId("info-panel")).toBeNull();
    second.unmount();

    window.history.replaceState(null, "", "/s/clock");
    render(<SceneEditorModal canPreview={false} canRemix={false} sceneId="scene-1" />);
    expect(toggleOrder()).toEqual(["Editor"]);
    // Nothing of the default is available: the editor stands in.
    expect(pressed()).toEqual({ AI: null, Editor: true, Preview: null });
    expect(window.location.hash).toBe("");
  });

  it("opens the AI panel with the prompt from ?ai=", async () => {
    window.history.replaceState(null, "", "/s/clock?ai=make+it+blue");
    render(<SceneEditorModal info={info} sceneId="scene-1" />);
    expect(pressed()).toEqual({ AI: true, Editor: true, Preview: true });
    expect(screen.getByTestId("ai-panel").dataset.prompt).toBe("make it blue");
  });
});

describe("SceneEditorModal panel toggles", () => {
  it("toggles each panel, keeps the hash and the memory truthful, in layout order", async () => {
    remember({ ai: false, editor: true, preview: false });
    render(<SceneEditorModal info={info} sceneId="scene-1" />);
    await screen.findByTestId("editor");
    expect(screen.queryByTestId("preview-panel")).toBeNull();
    expect(screen.queryByTestId("ai-panel")).toBeNull();

    fireEvent.click(panelToggle("AI"));
    fireEvent.click(panelToggle("Preview"));
    expect(window.location.hash).toBe("#scene-editor-preview-ai");
    expect(storedPanels()).toEqual({ ai: true, editor: true, preview: true });
    await screen.findByTestId("preview-panel");
    // Column order: Editor, AI, Preview.
    const order = [screen.getByTestId("editor"), screen.getByTestId("ai-panel"), screen.getByTestId("preview-panel")];
    for (let index = 1; index < order.length; index += 1) {
      expect(
        order[index - 1]!.compareDocumentPosition(order[index]!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    expect(screen.getByRole("separator", { name: "Resize the AI panel" })).toBeTruthy();
    expect(screen.getByRole("separator", { name: "Resize the Preview panel" })).toBeTruthy();

    fireEvent.click(panelToggle("Editor"));
    expect(window.location.hash).toBe("#scene-preview-ai");
    expect(storedPanels()).toEqual({ ai: true, editor: false, preview: true });
    // Hidden, not unmounted.
    expect(editorCell().hidden).toBe(true);
    expect(screen.getByTestId("editor")).toBeTruthy();
    // With the editor gone the leftover width is the preview's: the handle
    // now sits on AI's right edge, and drags it.
    expect(screen.getAllByRole("separator").map((handle) => handle.getAttribute("aria-label"))).toEqual([
      "Resize the AI panel",
    ]);

    fireEvent.click(panelToggle("AI"));
    expect(window.location.hash).toBe("#scene-preview");
    expect(storedPanels()).toEqual({ ai: false, editor: false, preview: true });
    // Toggling replaces the URL in place: no history entries pile up.
    expect(window.history.state).toBeNull();
  });

  it("closes the last panel too, and offers them again in the middle of the page", async () => {
    remember({ ai: false, editor: true, preview: false });
    render(<SceneEditorModal info={info} sceneId="scene-1" />);
    const editorToggle = panelToggle("Editor");
    expect(editorToggle.disabled).toBe(false);
    fireEvent.click(editorToggle);
    expect(pressed()).toEqual({ AI: false, Editor: false, Preview: false });
    expect(window.location.hash).toBe("#scene-none");

    // The scene's name and a second, larger set of toggles.
    const empty = document.querySelector(".editor-modal__empty")!;
    expect(empty).toBeTruthy();
    expect(within(empty as HTMLElement).getByRole("heading", { level: 1 }).textContent).toBe("Clock");
    const hero = within(empty as HTMLElement).getAllByRole("button");
    expect(hero.map((button) => button.textContent)).toEqual(["Editor", "AI", "Preview"]);
    // The bar keeps its own copy.
    expect(document.querySelectorAll(".editor-modal__panels").length).toBe(2);

    // One of them opens its panel again.
    fireEvent.click(hero[2]!);
    expect(pressed().Preview).toBe(true);
    expect(document.querySelector(".editor-modal__empty")).toBeNull();
    expect(window.location.hash).toBe("#scene-preview");
  });

  it("keeps unsaved edits while the Editor is hidden", async () => {
    remember({ ai: false, editor: true, preview: true });
    render(<SceneEditorModal canSave info={info} sceneId="scene-1" />);
    await screen.findByTestId("editor");
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    expect(screen.getByTestId("preview-panel").dataset.scenes).toBe(
      JSON.stringify([{ id: "s1", name: "Edited" }]),
    );

    fireEvent.click(panelToggle("Editor"));
    expect(editorCell().hidden).toBe(true);
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    expect(screen.getByTestId("preview-panel").dataset.scenes).toBe(
      JSON.stringify([{ id: "s1", name: "Edited" }]),
    );

    fireEvent.click(panelToggle("Editor"));
    expect(editorCell().hidden).toBe(false);
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Save as new version/ })).not.toHaveProperty("disabled", true);
  });

  it("does not count the editor's normalised echo of the loaded scenes as an edit", async () => {
    remember({ ai: false, editor: true, preview: false });
    render(<SceneEditorModal canSave sceneId="scene-1" />);
    await screen.findByTestId("editor");
    expect(screen.queryByText("Unsaved changes")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    // Repeating the same payload is still not an edit…
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    // …a real change is.
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    // And back to the echoed baseline clears it again.
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });

  it("hands the Preview panel the current scenes when it is opened after edits", async () => {
    remember({ ai: false, editor: true, preview: false });
    render(<SceneEditorModal sceneId="scene-1" />);
    await screen.findByTestId("editor");
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));

    fireEvent.click(panelToggle("Preview"));
    const panel = await screen.findByTestId("preview-panel");
    expect(panel.dataset.scenes).toBe(JSON.stringify([{ id: "s1", name: "Edited" }]));
  });

  it("hands the AI panel the size the Preview draws at, a rotate or Resize included", async () => {
    remember({ ai: true, editor: false, preview: true });
    render(<SceneEditorModal height={1200} sceneId="scene-1" width={1600} />);
    await screen.findByTestId("preview-panel");
    expect(screen.getByTestId("ai-panel").dataset.size).toBe("1600x1200");
    fireEvent.click(screen.getByRole("button", { name: "rotate preview" }));
    expect(screen.getByTestId("ai-panel").dataset.size).toBe("1200x1600");
  });

});

describe("SceneEditorModal versions", () => {
  it("lists the versions in the bar, newest first, the latest marked, and loads the one picked into the workspace", async () => {
    window.history.replaceState(null, "", "/s/clock#scene-editor-info-preview");
    render(
      <SceneEditorModal
        canSave
        downloadUrl="/api/store/scenes/scene-1/download"
        info={info}
        sceneId="scene-1"
        versions={versions}
      />,
    );
    await screen.findByTestId("editor");
    // The dropdown sits right after the panel toggles.
    const left = document.querySelector(".editor-modal__title")!;
    // (Then the scene's name.)
    expect(Array.from(left.children).slice(0, 3).map((child) => child.getAttribute("aria-label"))).toEqual([
      "Back",
      "Panels",
      "Version",
    ]);
    expect(versionOptions()).toEqual(["v2 (latest) — Warmer palette", "v1", "──────", "Manage versions…"]);
    expect(versionSelect().value).toBe("2");
    expect(scenesJsonUrls()).toEqual(["/api/store/scenes/scene-1/scenes.json?app=1"]);
    expect(screen.getByRole("link", { name: /Download \.zip/ }).getAttribute("href")).toBe(
      "/api/store/scenes/scene-1/download",
    );

    // v1: its scenes.json goes into the editor (a fresh array — the editor
    // re-initialises) and to the preview; the URL and the zip follow.
    fireEvent.change(versionSelect(), { target: { value: "1" } });
    expect(versionSelect().value).toBe("1");
    await waitFor(() => expect(screen.getByTestId("editor").dataset.scenes).toBe(JSON.stringify(v1Scenes)));
    expect(scenesJsonUrls()).toEqual([
      "/api/store/scenes/scene-1/scenes.json?app=1",
      "/api/store/scenes/scene-1/scenes.json?app=1&version=1",
    ]);
    // The newest version's URL is the same before and after a save, so it
    // never comes from the browser's cache (a page opened just after a save
    // showed the old version under the new number, #695); a pinned one may.
    expect(scenesJsonInits()).toEqual([{ cache: "no-store" }, undefined]);
    expect(screen.getByTestId("preview-panel").dataset.scenes).toBe(JSON.stringify(v1Scenes));
    expect(screen.getByText("Loaded v1")).toBeTruthy();
    expect(`${window.location.search}${window.location.hash}`).toBe("?version=1#scene-editor-preview");
    expect(screen.getByRole("link", { name: /Download \.zip/ }).getAttribute("href")).toBe(
      "/api/store/scenes/scene-1/download?version=1",
    );
    // A cloud install pins it (v1 is not the latest).
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    expect(screen.getByTestId("install-dialog").dataset.version).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "close install" }));

    // Back to the latest: no ?version=, nothing pinned.
    fireEvent.change(versionSelect(), { target: { value: "2" } });
    await waitFor(() => expect(screen.getByTestId("editor").dataset.scenes).toBe(JSON.stringify(loadedScenes)));
    expect(`${window.location.search}${window.location.hash}`).toBe("#scene-editor-preview");
    expect(screen.getByRole("link", { name: /Download \.zip/ }).getAttribute("href")).toBe(
      "/api/store/scenes/scene-1/download",
    );
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    expect(screen.getByTestId("install-dialog").dataset.version).toBe("");
  });

  it("asks before a load would discard unsaved edits, and resets the unsaved state on loading", async () => {
    render(<SceneEditorModal canSave info={info} sceneId="scene-1" versions={versions} />);
    await screen.findByTestId("editor");
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.change(versionSelect(), { target: { value: "1" } });
    expect(confirm).toHaveBeenCalledWith("Discard your unsaved changes and load v1?");
    // Declined: nothing loads, the edits stay.
    expect(versionSelect().value).toBe("2");
    expect(scenesJsonUrls()).toHaveLength(1);
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    confirm.mockReturnValue(true);
    fireEvent.change(versionSelect(), { target: { value: "1" } });
    await waitFor(() => expect(screen.getByTestId("editor").dataset.scenes).toBe(JSON.stringify(v1Scenes)));
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    expect((screen.getByRole("button", { name: "Save as new version" }) as HTMLButtonElement).disabled).toBe(true);
    // The editor's normalised echo of the loaded version is not an edit either.
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    // A clean workspace loads without asking.
    fireEvent.change(versionSelect(), { target: { value: "2" } });
    expect(confirm).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.getByTestId("editor").dataset.scenes).toBe(JSON.stringify(loadedScenes)));
  });

  it("loads the pinned version first when the page is pinned to one", async () => {
    window.history.replaceState(null, "", "/s/clock?version=1");
    render(<SceneEditorModal info={info} pinnedVersion={1} sceneId="scene-1" versions={versions} />);
    await screen.findByTestId("editor");
    expect(scenesJsonUrls()).toEqual(["/api/store/scenes/scene-1/scenes.json?app=1&version=1"]);
    expect(versionSelect().value).toBe("1");
    await waitFor(() => expect(screen.getByTestId("editor").dataset.scenes).toBe(JSON.stringify(v1Scenes)));
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    expect(screen.getByTestId("install-dialog").dataset.version).toBe("1");
  });

  it("moves to the version a save publishes, before the page's list knows it", async () => {
    render(<SceneEditorModal canSave info={info} sceneId="scene-1" versions={versions} />);
    await screen.findByTestId("editor");
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));
    await saveVersion("Bigger clock");
    await waitFor(() => expect(screen.queryByText("Unsaved changes")).toBeNull());
    expect(postedContent()?.message).toBe("Bigger clock");
    expect(versionSelect().value).toBe("3");
    // The note travels with the version the dropdown gains, before the
    // page's list knows about either.
    expect(versionOptions()).toEqual([
      "v3 (latest) — Bigger clock",
      "v2 — Warmer palette",
      "v1",
      "──────",
      "Manage versions…",
    ]);
    expect(refreshMock).toHaveBeenCalled();
  });

  it("opens the versions dialog from the dropdown's last entry, with the table and its loads", async () => {
    render(<SceneEditorModal canSave info={info} sceneId="scene-1" versions={versions} />);
    await screen.findByTestId("editor");
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.change(versionSelect(), { target: { value: "manage" } });
    // The dropdown stays on the loaded version.
    expect(versionSelect().value).toBe("2");
    const dialog = screen.getByRole("dialog", { name: "Versions of Clock" });
    expect(dialog.parentElement).toBe(document.body);
    const rows = within(dialog).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    expect(within(dialog).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual([
      "Version",
      "Published",
      "Action",
    ]);
    expect(within(rows[0]!).getByRole("link", { name: "v2" }).getAttribute("href")).toBe("/s/clock?version=2");
    expect(within(rows[0]!).getByText("Latest")).toBeTruthy();
    expect(within(rows[0]!).getByText("Warmer palette")).toBeTruthy();
    expect(within(rows[0]!).getByText("In the editor")).toBeTruthy();
    expect(within(rows[0]!).getByRole("button", { name: "Unpublish" })).toBeTruthy();
    expect(within(rows[1]!).getByText("Published")).toBeTruthy();
    expect(within(rows[1]!).getByText("1.0 KB")).toBeTruthy();
    expect(within(rows[1]!).getByText("0123456789ab…").getAttribute("title")).toBe(
      "SHA-256 0123456789abcdef0123456789abcdef",
    );

    // Esc closes it; so does its ×.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.change(versionSelect(), { target: { value: "manage" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    // A version in the table loads it and closes the dialog.
    fireEvent.change(versionSelect(), { target: { value: "manage" } });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("link", { name: "v1" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(versionSelect().value).toBe("1");
    await waitFor(() => expect(screen.getByTestId("editor").dataset.scenes).toBe(JSON.stringify(v1Scenes)));
    expect(window.location.search).toBe("?version=1");
  });

  it("offers a visitor the details, not the management, and no dropdown without versions", async () => {
    const { unmount } = render(
      <SceneEditorModal info={{ ...info, isOwner: false }} sceneId="scene-1" versions={versions} />,
    );
    expect(versionOptions()).toEqual(["v2 (latest) — Warmer palette", "v1", "──────", "Version details…"]);
    fireEvent.change(versionSelect(), { target: { value: "manage" } });
    const dialog = screen.getByRole("dialog", { name: "Versions of Clock" });
    expect(within(dialog).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual([
      "Version",
      "Published",
    ]);
    expect(within(dialog).queryByRole("button", { name: "Unpublish" })).toBeNull();
    await screen.findByTestId("editor");
    unmount();

    render(<SceneEditorModal sceneId="scene-1" />);
    expect(screen.queryByRole("combobox", { name: "Version" })).toBeNull();
    await screen.findByTestId("editor");
  });
});

describe("SceneEditorModal save dialog", () => {
  it("asks what changed, sends the note with the scenes, and closes on the save", async () => {
    render(<SceneEditorModal canSave info={info} sceneId="scene-1" versions={versions} />);
    await screen.findByTestId("editor");
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));

    fireEvent.click(screen.getByRole("button", { name: /Save as new version/ }));
    const dialog = screen.getByRole("dialog", { name: "Save Edited" });
    // On <body>, and headed by the version the save will publish.
    expect(dialog.parentElement).toBe(document.body);
    expect(within(dialog).getByRole("heading").textContent).toBe("Save v3");
    const field = within(dialog).getByLabelText("What changed? (optional)") as HTMLInputElement;
    expect(field.value).toBe("");
    expect(field.maxLength).toBe(200);

    fireEvent.change(field, { target: { value: "Bigger clock, warmer palette" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The whole draft goes: scenes, the listing and the image set are one
    // version.
    expect(postedContent()).toEqual({
      images: [],
      listing: { category: null, description: null, frameosVersion: null, tags: [] },
      message: "Bigger clock, warmer palette",
      scenes: [{ id: "s1", name: "Edited" }],
    });
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });

  it("publishes without a note, and cancelling posts nothing", async () => {
    render(<SceneEditorModal canSave info={info} sceneId="scene-1" versions={versions} />);
    await screen.findByTestId("editor");
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));

    // Cancel: the dialog goes, the edits stay, nothing is published.
    fireEvent.click(screen.getByRole("button", { name: /Save as new version/ }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(postedContent()).toBeNull();
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    // Esc closes it too.
    fireEvent.click(screen.getByRole("button", { name: /Save as new version/ }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(postedContent()).toBeNull();

    // The note is optional: an empty field publishes.
    await saveVersion();
    await waitFor(() => expect(postedContent()).not.toBeNull());
    expect(postedContent()?.message).toBe("");
    expect(versionOptions()[0]).toBe("v3 (latest)");
  });

  it("keeps the dialog and the note when the save fails, so the retry needs no retyping", async () => {
    render(<SceneEditorModal canSave info={info} sceneId="scene-1" versions={versions} />);
    await screen.findByTestId("editor");
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));

    fetchMock.mockImplementationOnce(async () =>
      Response.json({ error: "content_rejected" }, { status: 422 }),
    );
    await saveVersion("Something rude");
    const dialog = await screen.findByRole("dialog", { name: "Save Edited" });
    await within(dialog).findByText(/flagged by moderation/);
    expect((within(dialog).getByLabelText("What changed? (optional)") as HTMLInputElement).value).toBe(
      "Something rude",
    );
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    // Reworded, the retry goes through.
    fireEvent.change(within(dialog).getByLabelText("What changed? (optional)"), {
      target: { value: "Something nice" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(postedContent()?.message).toBe("Something nice");
  });

  it("starts the note off with what the AI panel was asked for", async () => {
    remember({ ai: true, editor: true, preview: false });
    render(<SceneEditorModal canSave canRemix sceneId="scene-1" versions={versions} />);
    await screen.findByTestId("editor");
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    fireEvent.click(screen.getByRole("button", { name: "emit ai scenes" }));
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Save as new version/ }));
    const field = within(screen.getByRole("dialog")).getByLabelText(
      "What changed? (optional)",
    ) as HTMLInputElement;
    expect(field.value).toBe("Made the clock bigger");
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(postedContent()?.message).toBe("Made the clock bigger"));
  });
});

describe("SceneEditorModal Install dialog", () => {
  it("opens from the bar for everyone, pinning the previewed version when it is not the latest", async () => {
    remember({ ai: false, editor: false, preview: true });
    window.history.replaceState(null, "", "/s/clock?share=tok#scene-preview");
    render(<SceneEditorModal info={info} sceneId="scene-1" versions={versions} />);
    expect(screen.queryByTestId("install-dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    let dialog = screen.getByTestId("install-dialog");
    expect(dialog.dataset.version).toBe("");
    expect(dialog.dataset.signedIn).toBe("true");
    expect(dialog.dataset.pageUrl).toBe("https://scenes.frameos.net/s/clock");
    expect(dialog.dataset.returnTo).toBe("/s/clock?share=tok#scene-preview");
    fireEvent.click(screen.getByRole("button", { name: "close install" }));
    expect(screen.queryByTestId("install-dialog")).toBeNull();

    // The workspace holds v1 (not the latest, v2): a cloud install pins it.
    await screen.findByTestId("preview-panel");
    fireEvent.change(versionSelect(), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    dialog = screen.getByTestId("install-dialog");
    expect(dialog.dataset.version).toBe("1");
  });

  it("is not offered without page info to install from", async () => {
    render(<SceneEditorModal sceneId="scene-1" />);
    expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });
});

// A ResizeObserver stand-in: one callback per observed element, fired by
// the test with the width it wants the element to have.
const observers = new Map<Element, ResizeObserverCallback>();
class FakeResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(element: Element) {
    observers.set(element, this.callback);
  }
  unobserve() {}
  disconnect() {}
}
function fakeResize(element: Element, width: number) {
  act(() => observers.get(element)?.([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver));
}
function frameElement() {
  return document.querySelector(".editor-modal__frame") as HTMLElement;
}

describe("SceneEditorWorkspace diagram centring", () => {
  beforeEach(() => {
    observers.clear();
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    // Fits are deferred a frame; run them right away.
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
  });

  it("fits the diagram when its column appears or jumps, pans it by half a smaller change, skips a hidden column", async () => {
    remember({ ai: false, editor: true, preview: false });
    render(<SceneEditorModal info={info} sceneId="scene-1" />);
    await screen.findByTestId("editor");
    // The column's first measure: fit to it.
    fakeResize(editorCell(), 1000);
    expect(fitCalls).toBe(1);
    expect(panCalls).toEqual([]);
    // A handle dragged: half the change, sideways.
    fakeResize(editorCell(), 900);
    expect(panCalls).toEqual([[-50, 0]]);
    // Nothing changed, nothing done.
    fakeResize(editorCell(), 900);
    expect(panCalls).toEqual([[-50, 0]]);
    expect(fitCalls).toBe(1);
    // A panel opened beside it (more than 40% lost): a fit, not a pan.
    fakeResize(editorCell(), 500);
    expect(fitCalls).toBe(2);
    expect(panCalls).toEqual([[-50, 0]]);

    // Hidden (0 wide, nothing painted): skipped; shown again, it is a
    // column that just appeared: fitted, whatever its width.
    fireEvent.click(panelToggle("Editor"));
    expect(editorCell().hidden).toBe(true);
    fakeResize(editorCell(), 0);
    expect(fitCalls).toBe(2);
    fireEvent.click(panelToggle("Editor"));
    fakeResize(editorCell(), 520);
    expect(fitCalls).toBe(3);
    expect(panCalls).toEqual([[-50, 0]]);
  });

  it("decides between fit, pan and nothing from the width change (the pure helper)", () => {
    expect(editorViewportForWidthChange(null, 640)).toEqual({ kind: "fit" });
    expect(editorViewportForWidthChange(640, 640)).toEqual({ kind: "none" });
    expect(editorViewportForWidthChange(1000, 900)).toEqual({ dx: -50, kind: "pan" });
    expect(editorViewportForWidthChange(600, 601)).toEqual({ dx: 0.5, kind: "pan" });
    // 40% of the wider of the two is the line, either way round.
    expect(editorViewportForWidthChange(1000, 600)).toEqual({ dx: -200, kind: "pan" });
    expect(editorViewportForWidthChange(1000, 599)).toEqual({ kind: "fit" });
    expect(editorViewportForWidthChange(599, 1000)).toEqual({ kind: "fit" });
    expect(editorViewportForWidthChange(142, 528)).toEqual({ kind: "fit" });
  });
});

describe("SceneEditorWorkspace column widths", () => {
  const widths = { ai: 380, editor: 640, preview: 520 };
  const all = ["editor", "ai", "preview"] as const;

  it("gives the fixed columns their widths while they fit beside the editor's floor", () => {
    // 1400 wide: the editor's floor is 30% = 420; AI + Preview fit as stored.
    expect(panelColumnTemplate(all, "editor", widths, 1400)).toBe("minmax(420px, 1fr) 6px 380px 6px 520px");
    // Narrow enough that 360 beats 30%.
    expect(panelColumnTemplate(["editor", "preview"], "editor", widths, 1000)).toBe(
      "minmax(360px, 1fr) 6px 520px",
    );
    // Not measured yet: the widths as stored.
    expect(panelColumnTemplate(all, "editor", widths, null)).toBe("minmax(360px, 1fr) 6px 380px 6px 520px");
  });

  it("shrinks the fixed columns uniformly, down to their minimums, when they do not", () => {
    // 1200 - 2 handles (12) - the editor's 360 leaves 828 for 900 stored:
    // each keeps 828/900 of its width.
    expect(panelColumnTemplate(all, "editor", widths, 1200)).toBe("minmax(360px, 1fr) 6px 349px 6px 478px");
    // 1000 - 12 - 360 = 628: AI 265, Preview 362.
    expect(panelColumnTemplate(all, "editor", widths, 1000)).toBe("minmax(360px, 1fr) 6px 265px 6px 362px");
    // 900 - 12 - 360 = 528: even the minimums (240 + 320) overflow, so they
    // all give the same share below them.
    expect(panelColumnTemplate(all, "editor", widths, 900)).toBe("minmax(360px, 1fr) 6px 226px 6px 301px");
  });

  it("lets the Preview take the leftover width when the editor is closed", () => {
    expect(panelColumnTemplate(["ai", "preview"], "preview", widths, 1400)).toBe("380px 6px minmax(320px, 1fr)");
    expect(panelColumnTemplate(["ai", "preview"], "preview", widths, 600)).toBe("274px 6px minmax(320px, 1fr)");
  });

  it("lays the columns out from the measured frame width, following resizes", async () => {
    observers.clear();
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    remember({ ai: true, editor: true, preview: true });
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 1400 } as DOMRect);
    render(<SceneEditorModal info={info} sceneId="scene-1" />);
    await screen.findByTestId("editor");
    expect(frameElement().style.gridTemplateColumns).toBe("minmax(420px, 1fr) 6px 380px 6px 520px");
    // The frame's own observer…
    rect.mockReturnValue({ width: 1100 } as DOMRect);
    fakeResize(frameElement(), 1100);
    expect(frameElement().style.gridTemplateColumns).toBe("minmax(360px, 1fr) 6px 307px 6px 420px");
    // …and the window's resize (the frame spans the viewport) both re-measure.
    rect.mockReturnValue({ width: 2000 } as DOMRect);
    act(() => window.dispatchEvent(new Event("resize")));
    expect(frameElement().style.gridTemplateColumns).toBe("minmax(600px, 1fr) 6px 380px 6px 520px");
  });
});

describe("SceneEditorModal bar", () => {
  it("offers the store zip the page links to, when it has one", async () => {
    const { unmount } = render(
      <SceneEditorModal downloadUrl="/api/store/scenes/scene-1/download?share=tok" sceneId="scene-1" />,
    );
    const link = screen.getByRole("link", { name: /Download \.zip/ });
    expect(link.getAttribute("href")).toBe("/api/store/scenes/scene-1/download?share=tok");
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    unmount();

    render(<SceneEditorModal sceneId="scene-1" />);
    expect(screen.queryByRole("link", { name: /Download \.zip/ })).toBeNull();
  });

  it("lays the bar out as Back, the panel toggles, the version, then Save / Fork / Download / Install on the right", async () => {
    render(
      <SceneEditorModal
        canFork
        canSave
        downloadUrl="/api/store/scenes/scene-1/download"
        info={info}
        sceneId="scene-1"
        versions={versions}
      />,
    );
    const left = document.querySelector(".editor-modal__title")!;
    const label = (child: Element) => child.getAttribute("aria-label") ?? child.textContent?.trim();
    expect(Array.from(left.children).slice(0, 3).map(label)).toEqual(["Back", "Panels", "Version"]);
    const right = document.querySelector(".editor-modal__bar .button-row")!;
    expect(Array.from(right.children).map(label)).toEqual([
      "Save as new version",
      "Fork & save copy",
      "Download .zip",
      "Install",
    ]);
    expect(left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The bar carries the scene's name; template.json's info is headed by
    // the template's (the store listing's) own.
    await waitFor(() => expect(left.textContent).toContain("Loaded"));
    expect(screen.getByTestId("info-heading").textContent).toBe("Clock");
    // Editing puts the Unsaved pill immediately left of Save (its long and
    // its phone-length spelling; CSS shows one), and the left side is
    // untouched.
    fireEvent.click(await screen.findByRole("button", { name: "emit echo" }));
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));
    expect(Array.from(left.children).slice(0, 3).map(label)).toEqual(["Back", "Panels", "Version"]);
    expect(Array.from(right.children).map(label)).toEqual([
      "Unsaved changesUnsaved",
      "Save as new version",
      "Fork & save copy",
      "Download .zip",
      "Install",
    ]);
    expect(within(right.children[0] as HTMLElement).getByText("Unsaved changes")).toBeTruthy();
  });

  it("keeps the scene's name in the bar, with page info and without", async () => {
    remember({ ai: false, editor: true, preview: false });
    const { unmount } = render(<SceneEditorModal info={info} sceneId="scene-1" />);
    await waitFor(() => expect(document.querySelector(".editor-modal__title")!.textContent).toContain("Loaded"));
    unmount();

    render(<SceneEditorModal sceneId="scene-1" />);
    await waitFor(() => expect(screen.getByText("Loaded")).toBeTruthy());
    expect(document.querySelector(".editor-modal__title")!.textContent).toContain("Loaded");
  });

  it("puts Back first in the bar, going back in history when there is a page to go back to", async () => {
    // A history with an entry before this one: pushState leaves jsdom's
    // history at two entries. The referrer does not matter: a self-hosted
    // backend's scene library links here too.
    setReferrer("http://localhost:8989/scenes");
    window.history.pushState(null, "", "/s/clock");
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    render(<SceneEditorModal info={info} sceneId="scene-1" />);
    const bar = document.querySelector(".editor-modal__bar")!;
    expect(bar.querySelector("button, a")).toBe(backButton());
    expect(backButton().getAttribute("title")).toBe("Back");
    expect(screen.queryByRole("button", { name: /Close/ })).toBeNull();

    fireEvent.click(backButton());
    expect(back).toHaveBeenCalledOnce();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("asks the Navigation API whether there is a previous entry, when it exists", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    const navigation = {
      currentEntry: { index: 1 },
      entries: () => [{ url: "https://www.example.com/" }, { url: window.location.href }],
    };
    Object.defineProperty(window, "navigation", { configurable: true, value: navigation });
    try {
      const { unmount } = render(<SceneEditorModal sceneId="scene-1" />);
      fireEvent.click(backButton());
      expect(back).toHaveBeenCalledOnce();
      unmount();

      // The first entry of the tab: nowhere to go back to.
      navigation.currentEntry = { index: 0 };
      render(<SceneEditorModal backUrl="/store" sceneId="scene-1" />);
      fireEvent.click(backButton());
      expect(back).toHaveBeenCalledOnce();
      expect(pushMock).toHaveBeenCalledWith("/store");
    } finally {
      delete (window as { navigation?: unknown }).navigation;
    }
  });

  it("goes to the store front when this is the tab's first page", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    const length = vi.spyOn(window.history, "length", "get").mockReturnValue(1);
    try {
      const { unmount } = render(<SceneEditorModal backUrl="/store" sceneId="scene-1" />);
      fireEvent.click(backButton());
      expect(back).not.toHaveBeenCalled();
      expect(pushMock).toHaveBeenCalledWith("/store");
      unmount();

      pushMock.mockClear();
      render(<SceneEditorModal sceneId="scene-1" />);
      fireEvent.click(backButton());
      expect(pushMock).toHaveBeenCalledWith("/");
    } finally {
      length.mockRestore();
    }
  });
});

describe("listingIconFor", () => {
  it("is the icon publishing would list: the main scene's, the default one or else the first", () => {
    const house = "M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z";
    expect(listingIconFor(null)).toBeNull();
    expect(listingIconFor([{ id: "a", settings: { icon: house } }])).toBe(house);
    expect(
      listingIconFor([
        { id: "a", settings: { icon: house } },
        { default: true, id: "b", settings: {} },
      ]),
    ).toBeNull();
    expect(listingIconFor([{ id: "a" }, { default: true, id: "b", settings: { icon: ` ${house}` } }])).toBe(house);
    expect(listingIconFor([{ id: "a", settings: { icon: "<svg/>" } }])).toBeNull();
  });
});

describe("SceneEditorModal scene name", () => {
  async function openEditor() {
    remember({ ai: false, editor: true, preview: false });
    render(<SceneEditorModal canSave sceneId="scene-1" />);
    await screen.findByTestId("editor");
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    expect(screen.getByText("Loaded")).toBeTruthy();
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  }

  it("shows the scene's name and renames it through the editor, into Save", async () => {
    await openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Rename scene" }));
    const input = renameInput();
    expect(input.value).toBe("Loaded");

    fireEvent.change(input, { target: { value: "  Birthdays  " } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(screen.queryByRole("textbox", { name: "Scene name" })).toBeNull();
    expect(screen.getByText("Birthdays")).toBeTruthy();
    // Through the editor's own rename path (the diagram keeps its layout)…
    expect(renameCalls).toEqual([["s1", "Birthdays"]]);
    // …and the echo marks the scenes dirty, so Save lights up.
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    await saveVersion();
    await waitFor(() => expect(postedContent()).not.toBeNull());
    expect(postedContent()?.scenes[0]?.name).toBe("Birthdays");
    // Saved: the workspace stays, clean, and the page's data is refreshed.
    await waitFor(() => expect(screen.queryByText("Unsaved changes")).toBeNull());
    expect(refreshMock).toHaveBeenCalled();
    expect(screen.getByTestId("editor")).toBeTruthy();
  });

  it("switches the scene between a layout and a normal one through the editor, into Save", async () => {
    remember({ ai: false, editor: true, info: true, preview: false });
    render(<SceneEditorModal canSave info={info} sceneId="scene-1" />);
    await screen.findByTestId("editor");
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    const panel = screen.getByTestId("info-panel");
    expect(panel.dataset.isLayout).toBe("false");
    expect(screen.queryByText("Unsaved changes")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "make layout" }));
    expect(isLayoutCalls).toEqual([["s1", true]]);
    expect(panel.dataset.isLayout).toBe("true");
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "make normal" }));
    expect(isLayoutCalls).toEqual([
      ["s1", true],
      ["s1", false],
    ]);
    expect(panel.dataset.isLayout).toBe("false");
  });

  it("follows the editor's own rename", async () => {
    await openEditor();
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));
    expect(screen.getByText("Edited")).toBeTruthy();
    expect(screen.queryByText("Loaded")).toBeNull();
  });

  it("cancels the rename on Escape", async () => {
    await openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Rename scene" }));
    const input = renameInput();
    fireEvent.change(input, { target: { value: "Nope" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(screen.queryByRole("textbox", { name: "Scene name" })).toBeNull();
    expect(screen.getByText("Loaded")).toBeTruthy();
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    expect(renameCalls).toEqual([]);
  });

  it("refuses an empty name on Enter and drops it on blur", async () => {
    await openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Rename scene" }));
    const input = renameInput();
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });

    // Still editing, flagged.
    expect(renameInput().getAttribute("aria-invalid")).toBe("true");
    expect(renameCalls).toEqual([]);

    fireEvent.blur(renameInput());
    expect(screen.queryByRole("textbox", { name: "Scene name" })).toBeNull();
    expect(screen.getByText("Loaded")).toBeTruthy();
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    expect(renameCalls).toEqual([]);
  });

  it("commits on blur", async () => {
    await openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Rename scene" }));
    fireEvent.change(renameInput(), { target: { value: "Blurred" } });
    fireEvent.blur(renameInput());
    expect(screen.getByText("Blurred")).toBeTruthy();
    expect(renameCalls).toEqual([["s1", "Blurred"]]);
  });

  it("renames before the editor has mounted, by handing it the renamed scenes", async () => {
    remember({ ai: false, editor: false, preview: true });
    render(<SceneEditorModal canSave sceneId="scene-1" />);
    await waitFor(() => expect(screen.getByText("Loaded")).toBeTruthy());
    expect(screen.queryByTestId("editor")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Rename scene" }));
    fireEvent.change(renameInput(), { target: { value: "Early" } });
    fireEvent.keyDown(renameInput(), { key: "Enter" });
    expect(screen.getByText("Early")).toBeTruthy();
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    expect(renameCalls).toEqual([]);
    // The preview runs the renamed scenes…
    expect(screen.getByTestId("preview-panel").dataset.scenes).toBe(
      JSON.stringify([{ default: true, id: "s1", name: "Early" }]),
    );
    // …and so does the editor once it opens.
    fireEvent.click(panelToggle("Editor"));
    expect(screen.getByTestId("editor")).toBeTruthy();
  });

  it("follows the scene selected in the editor when there are several", async () => {
    scenesJson = twoScenes;
    remember({ ai: false, editor: true, preview: true });
    render(<SceneEditorModal canSave sceneId="scene-1" />);
    await screen.findByTestId("preview-panel");
    await screen.findByTestId("editor");
    expect(screen.getByText("Loaded")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "select s2" }));
    expect(screen.getByText("Second")).toBeTruthy();
    expect(screen.queryByText("Loaded")).toBeNull();
    // The preview and the AI panel follow the tab too.
    expect(screen.getByTestId("preview-panel").dataset.editorScene).toBe("s2");

    fireEvent.click(screen.getByRole("button", { name: "Rename scene" }));
    fireEvent.change(renameInput(), { target: { value: "Party" } });
    fireEvent.keyDown(renameInput(), { key: "Enter" });
    expect(renameCalls).toEqual([["s2", "Party"]]);
    expect(screen.getByText("Party")).toBeTruthy();
    expect(screen.getByTestId("preview-panel").dataset.scenes).toBe(
      JSON.stringify([loadedScenes[0], { id: "s2", name: "Party" }]),
    );
  });
});

// The bar's overflow measurement, as the test wants it: the bar's right
// edge, the title's right edge (what is left between them is the actions'
// room) and every other element `childWidth` wide (each action button).
// The bar measures its own inner width and the widths of the title's and
// the cluster's children (jsdom measures nothing): a bar of `barWidth` with
// three title children and four actions, each `childWidth` wide.
function barRects(childWidth = 120) {
  return function (this: HTMLElement) {
    return { width: childWidth } as DOMRect;
  };
}
function stubBarWidth(barWidth: number) {
  return vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("editor-modal__bar") ? barWidth : 0;
  });
}
function barElement() {
  return document.querySelector(".editor-modal__bar") as HTMLElement;
}
function moreButton() {
  return screen.getByRole("button", { name: "More actions" });
}

describe("SceneEditorModal bar overflow", () => {
  beforeEach(() => {
    observers.clear();
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  });

  it("collapses the actions into a … menu when the bar has no room, and brings them back when it does", async () => {
    // Four actions of 120 need 480; 1400 − a 360-wide title leaves 1040.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(barRects());
    const width = stubBarWidth(1400);
    render(<SceneEditorModal canFork canSave downloadUrl="/dl.zip" info={info} sceneId="scene-1" />);
    expect(screen.getByRole("button", { name: "Install" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Download \.zip/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();

    // 700 − 360 leaves 340: not enough.
    width.mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("editor-modal__bar") ? 700 : 0;
    });
    fakeResize(barElement(), 700);
    const more = moreButton();
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
    expect(screen.queryByRole("link", { name: /Download \.zip/ })).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();

    // The menu lists the same actions, the primary (Save, for an owner)
    // first, with the same disabled states and the same link.
    fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Save as new version",
      "Fork & save copy",
      "Download .zip",
      "Install",
    ]);
    expect((items[0] as HTMLButtonElement).disabled).toBe(true);
    expect((items[1] as HTMLButtonElement).disabled).toBe(false);
    expect(items[2]!.getAttribute("href")).toBe("/dl.zip");
    expect((items[3] as HTMLButtonElement).disabled).toBe(false);

    // Escape closes it and puts focus back on the button.
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(more);

    // An outside click closes it; a click inside does not.
    fireEvent.click(more);
    fireEvent.pointerDown(screen.getByRole("menu"));
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();

    // Wide again: the buttons are back.
    width.mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("editor-modal__bar") ? 1400 : 0;
    });
    fakeResize(barElement(), 1400);
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
    expect(screen.getByRole("button", { name: "Install" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save as new version" })).toBeTruthy();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  it("moves between the enabled items with the arrow keys, and runs the chosen one", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(barRects());
    stubBarWidth(700);
    render(<SceneEditorModal canFork canSave downloadUrl="/dl.zip" info={info} sceneId="scene-1" />);
    await screen.findByTestId("editor");
    fireEvent.click(moreButton());
    const menu = screen.getByRole("menu");
    const item = (name: string) => within(menu).getByRole("menuitem", { name });
    // Save is disabled (nothing edited): the first enabled item gets focus.
    expect(document.activeElement).toBe(item("Fork & save copy"));
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Download .zip"));
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Install"));
    // Wraps, both ways.
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Fork & save copy"));
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(item("Install"));
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(item("Fork & save copy"));
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(item("Install"));

    // A choice runs the action and closes the menu.
    fireEvent.click(item("Install"));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByTestId("install-dialog")).toBeTruthy();

    // After an edit the Unsaved pill shows beside the collapsed actions
    // (never inside the menu), and Save is live.
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));
    const cluster = document.querySelector(".editor-modal__bar .button-row")!;
    expect(cluster.contains(screen.getByText("Unsaved changes"))).toBe(true);
    expect(Array.from(cluster.children).map((child) => child.className)).toEqual([
      "pill pill-warning editor-modal__unsaved",
      "editor-modal__more",
    ]);
    fireEvent.click(moreButton());
    expect((within(screen.getByRole("menu")).getByRole("menuitem", { name: "Save as new version" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("offers a signed-out visitor a sign-in link back to this page", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(barRects());
    stubBarWidth(1400);
    render(<SceneEditorModal info={info} loginUrl="https://cloud.example/login" sceneId="scene-1" />);
    const link = screen.getByRole("link", { name: /Sign in to edit/ }) as HTMLAnchorElement;
    expect(link.href).toBe(
      `https://cloud.example/login?return_to=${encodeURIComponent(window.location.href)}`,
    );
    expect(screen.getByText("Playground — changes are not saved")).toBeTruthy();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  it("does not offer sign-in to a visitor who can fork", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(barRects());
    stubBarWidth(1400);
    render(<SceneEditorModal canFork info={info} sceneId="scene-1" />);
    expect(screen.queryByRole("link", { name: /Sign in to edit/ })).toBeNull();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  it("puts Fork first in the menu for a visitor who cannot save", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(barRects());
    stubBarWidth(700);
    render(<SceneEditorModal canFork downloadUrl="/dl.zip" info={info} sceneId="scene-1" />);
    fireEvent.click(moreButton());
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Fork & save copy",
      "Download .zip",
      "Install",
    ]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });
});

// The single-panel media query, flipped by the test.
const mediaListeners = new Set<() => void>();
let narrowViewport = false;
function stubMatchMedia() {
  vi.stubGlobal("matchMedia", (media: string) => ({
    addEventListener: (_type: string, listener: () => void) => mediaListeners.add(listener),
    get matches() {
      return media === "(max-width: 900px)" && narrowViewport;
    },
    media,
    removeEventListener: (_type: string, listener: () => void) => mediaListeners.delete(listener),
  }));
}
function setViewport(narrow: boolean) {
  narrowViewport = narrow;
  act(() => mediaListeners.forEach((listener) => listener()));
}
function tabs() {
  return within(screen.getByRole("tablist", { name: "Panels" }))
    .getAllByRole("tab")
    .map((tab) => `${tab.textContent}${tab.getAttribute("aria-selected") === "true" ? "*" : ""}`);
}

describe("SceneEditorModal single-panel mode", () => {
  beforeEach(() => {
    mediaListeners.clear();
    narrowViewport = false;
    stubMatchMedia();
  });

  it("shows one panel of the set at a time on a narrow viewport, the toggles as tabs", async () => {
    narrowViewport = true;
    remember({ ai: false, editor: true, preview: true });
    render(<SceneEditorModal info={info} sceneId="scene-1" />);
    // The Preview, being in the set, is the one shown first.
    expect(tabs()).toEqual(["Editor", "AI", "Preview*"]);
    await screen.findByTestId("preview-panel");
    expect(screen.queryByTestId("ai-panel")).toBeNull();
    expect(editorCell().hidden).toBe(true);
    expect(screen.queryByRole("separator")).toBeNull();
    await waitFor(() => expect(document.querySelector(".editor-modal__title")!.textContent).toContain("Loaded"));

    // A tab shows just that panel; the set (and its hash / memory) is as it was.
    fireEvent.click(screen.getByRole("tab", { name: "Editor" }));
    expect(tabs()).toEqual(["Editor*", "AI", "Preview"]);
    expect(editorCell().hidden).toBe(false);
    expect(screen.queryByTestId("preview-panel")).toBeNull();
    expect(window.location.hash).toBe("");
    expect(storedPanels()).toEqual({ ai: false, editor: true, preview: true });

    // A panel outside the set joins it (a wide viewport shows it too).
    fireEvent.click(screen.getByRole("tab", { name: "AI" }));
    expect(tabs()).toEqual(["Editor", "AI*", "Preview"]);
    expect(screen.getByTestId("ai-panel")).toBeTruthy();
    expect(editorCell().hidden).toBe(true);
    expect(window.location.hash).toBe("#scene-editor-preview-ai");
    expect(storedPanels()).toEqual({ ai: true, editor: true, preview: true });

    // Wide again: the whole set, side by side.
    setViewport(false);
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(pressed()).toEqual({ AI: true, Editor: true, Preview: true });
    expect(screen.getByTestId("ai-panel")).toBeTruthy();
    await screen.findByTestId("preview-panel");
    expect(editorCell().hidden).toBe(false);
    expect(screen.getAllByRole("separator")).toHaveLength(2);

    // Narrow once more: the last panel picked there.
    setViewport(true);
    expect(tabs()).toEqual(["Editor", "AI*", "Preview"]);
    expect(screen.getByTestId("ai-panel")).toBeTruthy();
    // Dropping it from the set on a wide viewport forgets the pick.
    setViewport(false);
    fireEvent.click(panelToggle("AI"));
    setViewport(true);
    expect(tabs()).toEqual(["Editor", "AI", "Preview*"]);
  });

  it("starts on the Preview when the set has one, else on the first open one", async () => {
    narrowViewport = true;
    remember({ ai: true, editor: true, preview: false });
    render(<SceneEditorModal info={info} sceneId="scene-1" />);
    expect(tabs()).toEqual(["Editor*", "AI", "Preview"]);
    await screen.findByTestId("editor");
    expect(editorCell().hidden).toBe(false);
    expect(screen.queryByTestId("ai-panel")).toBeNull();
  });

  it("picks the panel to show from the set (the pure helper)", () => {
    const set = (names: string[]) => ({
      ai: names.includes("ai"),
      editor: names.includes("editor"),
      preview: names.includes("preview"),
    });
    expect(singlePanelFor(set(["editor", "preview"]), null)).toBe("preview");
    expect(singlePanelFor(set(["editor", "preview"]), "editor")).toBe("editor");
    // A pick that left the set does not count.
    expect(singlePanelFor(set(["editor", "preview"]), "ai")).toBe("preview");
    expect(singlePanelFor(set(["editor", "ai"]), null)).toBe("editor");
    expect(singlePanelFor(set(["ai"]), null)).toBe("ai");
    expect(singlePanelFor(set([]), null)).toBeNull();
  });
});

describe("SceneEditorModal draft persistence", () => {
  function storedDraft() {
    const raw = window.localStorage.getItem(sceneDraftKey("scene-1"));
    return raw
      ? (JSON.parse(raw) as { baseVersion: number | null; images: string[]; scenes: { name: string }[] })
      : null;
  }

  it("persists edits to localStorage and restores them on the next visit, with a Discard", async () => {
    const { unmount } = render(<SceneEditorModal canSave info={info} sceneId="scene-1" versions={versions} />);
    await screen.findByTestId("editor");
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));
    // The draft lands after the debounce, stamped with the loaded version.
    await waitFor(() => expect(storedDraft()).not.toBeNull());
    expect(storedDraft()).toMatchObject({ baseVersion: 2, scenes: [{ id: "s1", name: "Edited" }] });
    unmount();

    // The next visit picks the draft up: the editor opens on the edited
    // scenes, unsaved, with the restored pill and its Discard.
    render(<SceneEditorModal canSave info={info} sceneId="scene-1" versions={versions} />);
    const editor = await screen.findByTestId("editor");
    expect(editor.dataset.scenes).toBe(JSON.stringify([{ id: "s1", name: "Edited" }]));
    expect(screen.getByText("Restored unsaved edits")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save as new version" }) as HTMLButtonElement).disabled).toBe(false);

    // Discard: back to the published scenes, the draft gone, the pill gone.
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(confirm).toHaveBeenCalledWith("Discard your unsaved changes and reload the published version?");
    await waitFor(() => expect(screen.getByTestId("editor").dataset.scenes).toBe(JSON.stringify(loadedScenes)));
    expect(storedDraft()).toBeNull();
    expect(screen.queryByText("Restored unsaved edits")).toBeNull();
  });

  it("leaves a draft made on another version alone, loading clean", async () => {
    writeSceneDraft("scene-1", {
      baseVersion: 1,
      images: [],
      listing: { category: null, description: null, frameosVersion: null, tags: [] },
      savedAt: new Date().toISOString(),
      scenes: [{ id: "s1", name: "Edited on v1" }],
    });
    render(<SceneEditorModal canSave info={info} sceneId="scene-1" versions={versions} />);
    const editor = await screen.findByTestId("editor");
    expect(editor.dataset.scenes).toBe(JSON.stringify(loadedScenes));
    expect(screen.queryByText("Restored unsaved edits")).toBeNull();
    // Kept for its own version.
    expect(storedDraft()).toMatchObject({ baseVersion: 1 });
  });

  it("flushes an edit still inside the debounce window when the workspace unmounts", async () => {
    const { unmount } = render(<SceneEditorModal canSave info={info} sceneId="scene-1" versions={versions} />);
    await screen.findByTestId("editor");
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));
    unmount();
    expect(storedDraft()).toMatchObject({ scenes: [{ id: "s1", name: "Edited" }] });
  });

  it("clears the draft when a save publishes it", async () => {
    render(<SceneEditorModal canSave info={info} sceneId="scene-1" versions={versions} />);
    await screen.findByTestId("editor");
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));
    await waitFor(() => expect(storedDraft()).not.toBeNull());
    await saveVersion("Bigger clock");
    await waitFor(() => expect(screen.queryByText("Unsaved changes")).toBeNull());
    expect(storedDraft()).toBeNull();
  });

  it("clears the draft when a version load discards the edits", async () => {
    render(<SceneEditorModal canSave info={info} sceneId="scene-1" versions={versions} />);
    await screen.findByTestId("editor");
    fireEvent.click(screen.getByRole("button", { name: "emit echo" }));
    fireEvent.click(screen.getByRole("button", { name: "emit edit" }));
    await waitFor(() => expect(storedDraft()).not.toBeNull());
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.change(versionSelect(), { target: { value: "1" } });
    await waitFor(() => expect(screen.getByTestId("editor").dataset.scenes).toBe(JSON.stringify(v1Scenes)));
    expect(storedDraft()).toBeNull();
  });
});
