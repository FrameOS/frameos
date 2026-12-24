// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceLimits } from "frameos-wasm";
import {
  AUTO_APPLY_DEBOUNCE_MS,
  EDITOR_RELOAD_DEBOUNCE_MS,
  LAYOUT_SETTINGS_DEBOUNCE_MS,
  measureFps,
  normalizeHexColor,
  NOTICE_HIDE_MS,
  SceneLivePreviewPanel,
} from "../../../../../frontend/src/sceneWorkspace/SceneLivePreview";
import { loadLayoutStarters } from "../../../../../frontend/src/sceneWorkspace/lib/preview-layouts";

type PreviewMemoryUsage = {
  limitBytes: number;
  usedBytes: number;
  peakBytes: number;
};

type PreviewCallbacks = {
  onReady?: (info: unknown) => void;
  onFrame?: (frame: { width: number; height: number; renderMs: number }) => void;
  onState?: (state: Record<string, unknown>) => void;
  onFastRenderRequest?: (intervalMs: number) => void;
  onAssetsChanged?: () => void;
  onMemory?: (usage: PreviewMemoryUsage) => void;
  onOutOfMemory?: (info: PreviewMemoryUsage & { refusedBytes: number }) => void;
  fastMode?: boolean;
  panelPalette?: string | null;
  deviceLimits?: DeviceLimits | null;
};

// The wasm runtime is a worker + emscripten bundle — not something jsdom can
// run. Stand in for FrameOSPreview, capture the options, and drive the
// callbacks by hand; the showIf helpers are the real ones.
const previews = vi.hoisted(
  () =>
    [] as Array<{
      options: PreviewCallbacks & { scenes: unknown[] };
      destroy: ReturnType<typeof vi.fn>;
      setSceneState: ReturnType<typeof vi.fn>;
      sendEvent: ReturnType<typeof vi.fn>;
      selectScene: ReturnType<typeof vi.fn>;
      setFastMode: ReturnType<typeof vi.fn>;
      setPanelPalette: ReturnType<typeof vi.fn>;
      render: ReturnType<typeof vi.fn>;
      listAssets: ReturnType<typeof vi.fn>;
      deleteAsset: ReturnType<typeof vi.fn>;
      writeAsset: ReturnType<typeof vi.fn>;
    }>,
);
// What the fake runtime's browser folder holds; tests replace it.
const fakeAssets = vi.hoisted(() => ({
  entries: [] as Array<{ path: string; size: number; mtime: number; isDir: boolean }>,
}));
vi.mock("frameos-wasm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("frameos-wasm")>()),
  FrameOSPreview: class {
    options: PreviewCallbacks & { scenes: unknown[] };
    sceneInfo = null;
    state = {};
    currentSceneId = null;
    destroy = vi.fn();
    render = vi.fn();
    sendEvent = vi.fn();
    buttonDown = vi.fn();
    buttonUp = vi.fn();
    setSceneState = vi.fn();
    selectScene = vi.fn();
    attachCanvas = vi.fn();
    setFastMode = vi.fn();
    setPanelPalette = vi.fn();
    assetsInfo = { mounted: true, persistent: true, root: "/srv/assets", maxBytes: 128 * 1024 * 1024 };
    listAssets = vi.fn(async () => fakeAssets.entries);
    readAsset = vi.fn(async () => new ArrayBuffer(4));
    writeAsset = vi.fn(async () => {});
    createAssetFolder = vi.fn(async () => {});
    deleteAsset = vi.fn(async () => {});
    resetAssets = vi.fn(async () => {});
    constructor(options: PreviewCallbacks & { scenes: unknown[] }) {
      this.options = options;
      previews.push(this);
    }
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

const clockScene = {
  fields: [
    { access: "public", label: "Clock style", name: "style", options: ["station", "minimal"], type: "select", value: "station" },
    { access: "public", label: "Accent color", name: "accent", type: "color", value: "#d98a5a" },
    { access: "public", label: "Show date", name: "showDate", type: "boolean", value: true },
    { access: "private", name: "secret", type: "string", value: "hidden" },
  ],
  id: "scene-runtime-1",
  nodes: [],
};

const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.includes("/scenes.json")) {
    return Response.json([clockScene]);
  }
  if (url.includes("/api/settings")) {
    return Response.json({});
  }
  throw new Error(`Unexpected fetch: ${url}`);
});

function scenesJsonUrls() {
  return fetchMock.mock.calls
    .map(([input]) => String(input))
    .filter((url) => url.includes("/scenes.json"));
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  previews.length = 0;
  fakeAssets.entries = [];
  fetchMock.mockClear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.localStorage.clear();
});

describe("SceneLivePreviewPanel embedded", () => {
  it("starts on the device and board it is given, ignoring and keeping this browser's settings", async () => {
    window.localStorage.setItem("frameos.preview.device", "esp32_16mb");
    window.localStorage.setItem("frameos.preview.panel", "spectra6");
    render(
      <SceneLivePreviewPanel
        height={480}
        initialDevice="sensecap-indicator"
        initialMemoryDevice="esp32"
        rememberSettings={false}
        sceneId="scene-1"
        scenes={[clockScene]}
        width={480}
      />,
    );
    await waitFor(() => expect(previews).toHaveLength(1));
    // Booted once, straight into the board's ceiling and the LCD's full colour.
    const options = previews[0]!.options as unknown as {
      deviceLimits: unknown;
      panelPalette: string | null;
      width: number;
      height: number;
    };
    expect(options).toMatchObject({ height: 480, panelPalette: null, width: 480 });
    expect(options.deviceLimits).not.toBeNull();
    expect((screen.getByLabelText("Device") as HTMLSelectElement).value).toBe("sensecap-indicator");
    expect((screen.getByLabelText("Memory limit") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Device to simulate") as HTMLSelectElement).value).toBe("esp32");

    // A change here is not written over what the store's own pages remember.
    act(() => {
      fireEvent.click(screen.getByLabelText("Memory limit"));
    });
    await waitFor(() => expect(previews).toHaveLength(2));
    expect(window.localStorage.getItem("frameos.preview.device")).toBe("esp32_16mb");
    expect(window.localStorage.getItem("frameos.preview.panel")).toBe("spectra6");
  });
});

describe("SceneLivePreviewPanel worker", () => {
  // A backend behind Home Assistant ingress serves the SPA, and the runtime
  // with it, under /api/hassio_ingress/<token>/: a bare /frameos-wasm/ asked
  // Home Assistant for the worker ("FrameOS preview worker failed to load").
  it("is loaded from under the page's ingress path", async () => {
    const appWindow = window as Window & { FRAMEOS_APP_CONFIG?: { ingress_path: string } };
    appWindow.FRAMEOS_APP_CONFIG = { ingress_path: "/api/hassio_ingress/tok/" };
    try {
      render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
      await waitFor(() => expect(previews).toHaveLength(1));
      expect((previews[0]!.options as unknown as { workerUrl: string }).workerUrl).toBe(
        "/api/hassio_ingress/tok/frameos-wasm/preview-worker.js",
      );
    } finally {
      delete appWindow.FRAMEOS_APP_CONFIG;
    }
  });

  it("is root-absolute on the store's own pages", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    expect((previews[0]!.options as unknown as { workerUrl: string }).workerUrl).toBe(
      "/frameos-wasm/preview-worker.js",
    );
  });
});

describe("SceneLivePreviewPanel memory limit", () => {
  it("is off by default, and the device picker waits behind its checkbox", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));

    const toggle = screen.getByLabelText("Memory limit") as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    const picker = screen.getByLabelText("Device to simulate") as HTMLSelectElement;
    expect(picker.disabled).toBe(true);
    expect([...picker.options].map((option) => option.value)).toEqual([
      "pi",
      "piZero",
      "esp32_16mb",
      "esp32",
    ]);
    // Nothing simulated until it is asked for.
    expect(previews[0]!.options.deviceLimits).toBeNull();
  });

  it("ticking it reboots the runtime under the tightest board's ceiling", async () => {
    render(<SceneLivePreviewPanel height={1600} sceneId="scene-1" scenes={[clockScene]} width={1200} />);
    await waitFor(() => expect(previews).toHaveLength(1));

    act(() => {
      fireEvent.click(screen.getByLabelText("Memory limit"));
    });

    // The ceiling can only be set on a fresh heap, so the runtime restarts.
    await waitFor(() => expect(previews).toHaveLength(2));
    const limits = previews[1]!.options.deviceLimits;
    expect(limits).not.toBeNull();
    // 8 MB at 1200x1600: 6.08 MB of device heap, plus the canvas the preview
    // keeps in RGBX where the frame keeps it in RGB565.
    expect(limits!.memoryBytes).toBe(9_957_888);
    expect(limits!.previewOverheadBytes).toBe(3_840_000);
    expect((screen.getByLabelText("Device to simulate") as HTMLSelectElement).disabled).toBe(false);
  });

  it("reports a render's peak in the device's own bytes", async () => {
    render(<SceneLivePreviewPanel height={1600} sceneId="scene-1" scenes={[clockScene]} width={1200} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    act(() => {
      fireEvent.click(screen.getByLabelText("Memory limit"));
    });
    await waitFor(() => expect(previews).toHaveLength(2));

    act(() =>
      previews[1]!.options.onMemory!({
        limitBytes: 9_957_888,
        peakBytes: 9_720_000,
        usedBytes: 9_000_000,
      })
    );

    // 9.72 MB of preview peak is 5.6 MB on the frame, under its 5.8 MB — the
    // numbers its own logs would show, not the preview's inflated ones.
    expect(screen.getByText(/peak 5.6 MB of 5.8 MB$/)).toBeTruthy();
  });

  it("drops an out-of-memory notice when the runtime reboots at another size", async () => {
    render(<SceneLivePreviewPanel height={1600} sceneId="scene-1" scenes={[clockScene]} width={1200} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    act(() => {
      fireEvent.click(screen.getByLabelText("Memory limit"));
    });
    await waitFor(() => expect(previews).toHaveLength(2));
    // The 8 MB board draws a 13.3" panel's canvas in RGB565, and says so.
    expect(previews[1]!.options.deviceLimits!.canvasBytesPerPixel).toBe(2);

    act(() =>
      previews[1]!.options.onOutOfMemory!({
        limitBytes: 9_957_888,
        peakBytes: 10_000_000,
        refusedBytes: 7_680_000,
        usedBytes: 7_700_000,
      })
    );
    expect(screen.getByText(/Out of memory on the simulated device/)).toBeTruthy();

    // A smaller size is a new runtime with a clean heap: the notice was the
    // last one's (it used to stay up over a clock that rendered fine).
    fireEvent.change(screen.getByLabelText("Resolution"), { target: { value: "800" } });
    fireEvent.change(screen.getByLabelText("Viewport height"), { target: { value: "480" } });
    fireEvent.click(screen.getByRole("button", { name: "Resize" }));
    await waitFor(() => expect(previews).toHaveLength(3));
    expect(screen.queryByText(/Out of memory on the simulated device/)).toBeNull();
  });
});

describe("SceneLivePreviewPanel out of memory", () => {
  it("says how much a small refused allocation was and restarts from the notice", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    act(() => {
      fireEvent.click(screen.getByLabelText("Memory limit"));
    });
    await waitFor(() => expect(previews).toHaveLength(2));
    act(() =>
      previews[1]!.options.onOutOfMemory!({
        limitBytes: 7_130_000,
        peakBytes: 7_120_000,
        refusedBytes: 49_152,
        usedBytes: 7_100_000,
      })
    );
    // It read "asked for 0 MB" (the OS/2 Warp desktop's third window, 2026-11-19).
    expect(screen.getByText(/asked for 48 KB more/)).toBeTruthy();
    const notice = screen.getByText(/Out of memory on the simulated device/).closest("[role=status]") as HTMLElement;
    fireEvent.click(within(notice).getByRole("button", { name: "Restart" }));
    await waitFor(() => expect(previews).toHaveLength(3));
    expect(screen.queryByText(/Out of memory on the simulated device/)).toBeNull();
  });
});

describe("SceneLivePreviewPanel screenshot gating", () => {
  it("keeps the screenshot buttons disabled until the runtime paints a frame", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));

    const saveButton = screen.getByRole("button", {
      name: /Download PNG/,
    }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);
    expect(saveButton.title).toContain("first frame");

    const { options } = previews[0]!;
    expect(options.onFrame).toBeTypeOf("function");
    act(() => options.onFrame!({ height: 480, renderMs: 4, width: 800 }));

    expect(saveButton.disabled).toBe(false);
  });

  it("re-disables the button when the runtime is restarted", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    act(() => previews[0]!.options.onFrame!({ height: 480, renderMs: 4, width: 800 }));

    const saveButton = screen.getByRole("button", {
      name: /Download PNG/,
    }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /Restart/ }));
    await waitFor(() => expect(previews).toHaveLength(2));
    expect(previews[0]!.destroy).toHaveBeenCalled();
    expect(saveButton.disabled).toBe(true);
  });
});

// jsdom has no canvas: stand in for the 2d context and the PNG encodings
// (the download goes through toBlob + an object URL, the lightbox through
// toDataURL).
function stubCanvas() {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
    fillRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (callback) {
    callback(new Blob(["png"], { type: "image/png" }));
  });
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,QUJD");
  Object.assign(URL, { createObjectURL: vi.fn(() => "blob:preview"), revokeObjectURL: vi.fn() });
}

describe("SceneLivePreviewPanel lightbox", () => {
  it("opens the frame at full size from the Expand button, zooms from the bar, and closes on Esc", async () => {
    render(<SceneLivePreviewPanel height={600} sceneId="scene-1" scenes={[clockScene]} width={800} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    const canvas = document.querySelector("canvas.live-preview__canvas") as HTMLCanvasElement;
    const expand = screen.getByRole("button", { name: "Expand" }) as HTMLButtonElement;
    // Nothing to expand before the first frame.
    expect(expand.disabled).toBe(true);
    stubCanvas();

    act(() => previews[0]!.options.onFrame!({ height: 600, renderMs: 4, width: 800 }));
    expect(expand.disabled).toBe(false);
    // The canvas is the scene's: a click on it opens nothing.
    fireEvent.click(canvas);
    expect(screen.queryByRole("dialog", { name: "Preview frame" })).toBeNull();

    fireEvent.click(expand);
    const dialog = screen.getByRole("dialog", { name: "Preview frame" });
    // On <body>, outside the panel (the editor frame's transform would trap
    // a fixed overlay inside the column).
    expect(dialog.parentElement).toBe(document.body);
    // Live: a canvas the runtime's frames are mirrored into, not a still.
    const image = screen.getByRole("img", { name: "The rendered frame" });
    expect(image.tagName).toBe("CANVAS");
    const context = HTMLCanvasElement.prototype.getContext("2d") as unknown as { drawImage: ReturnType<typeof vi.fn> };
    const paintsBefore = context.drawImage.mock.calls.length;
    act(() => previews[0]!.options.onFrame!({ height: 600, renderMs: 4, width: 800 }));
    expect(context.drawImage.mock.calls.length).toBeGreaterThan(paintsBefore);
    expect(image.classList.contains("lightbox__image--fit")).toBe(true);

    // A click on the picture neither zooms nor closes: it is the scene's.
    fireEvent.click(image);
    expect(image.classList.contains("lightbox__image--fit")).toBe(true);
    expect(screen.getByRole("dialog", { name: "Preview frame" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Show at actual size" }));
    expect(image.classList.contains("lightbox__image--fit")).toBe(false);
    expect(screen.getByRole("dialog", { name: "Preview frame" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Fit to the window" }));
    expect(image.classList.contains("lightbox__image--fit")).toBe(true);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Preview frame" })).toBeNull();

    // The × and the backdrop close it too.
    fireEvent.click(expand);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Preview frame" })).toBeNull();
    fireEvent.click(expand);
    fireEvent.click(screen.getByRole("dialog", { name: "Preview frame" }));
    expect(screen.queryByRole("dialog", { name: "Preview frame" })).toBeNull();
    vi.restoreAllMocks();
  });
});

describe("SceneLivePreviewPanel pointer input", () => {
  function firePointer(
    target: Element,
    type: string,
    init: { clientX?: number; clientY?: number; button?: number; buttons?: number },
  ) {
    // jsdom has no PointerEvent: a MouseEvent under the pointer event's name
    // carries the same clientX/clientY/button the forwarder reads.
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
    Object.defineProperty(event, "pointerId", { value: 1 });
    act(() => {
      target.dispatchEvent(event);
    });
  }

  function placeAt(canvas: HTMLCanvasElement, rect: { left: number; top: number; width: number; height: number }) {
    canvas.getBoundingClientRect = () =>
      ({
        ...rect,
        bottom: rect.top + rect.height,
        right: rect.left + rect.width,
        toJSON: () => rect,
        x: rect.left,
        y: rect.top,
      }) as DOMRect;
  }

  it("sends the pointer over the canvas as the evdev events, once the runtime says it takes them", async () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    render(<SceneLivePreviewPanel height={600} sceneId="scene-1" scenes={[clockScene]} width={800} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    const preview = previews[0]! as unknown as {
      sendEvent: ReturnType<typeof vi.fn>;
      runtimeInfo: { version: string | null; pointerEvents: boolean };
      options: { onReady: (info: unknown, assets: unknown, runtime: unknown) => void };
    };
    const canvas = document.querySelector("canvas.live-preview__canvas") as HTMLCanvasElement;
    // Shown at half size, 100px in from the left and 50px down.
    placeAt(canvas, { height: 300, left: 100, top: 50, width: 400 });

    // A bundle from before pointer input would mishandle it: nothing is sent.
    firePointer(canvas, "pointerdown", { button: 0, buttons: 1, clientX: 300, clientY: 200 });
    expect(preview.sendEvent).not.toHaveBeenCalled();
    expect(canvas.classList.contains("live-preview__canvas--interactive")).toBe(false);

    preview.runtimeInfo = { pointerEvents: true, version: "2026.9.21" };
    act(() => preview.options.onReady({ currentSceneId: "scene-runtime-1" }, null, preview.runtimeInfo));
    expect(canvas.classList.contains("live-preview__canvas--interactive")).toBe(true);

    // The position first (0..32767 across the picture), then the press.
    firePointer(canvas, "pointerdown", { button: 0, buttons: 1, clientX: 300, clientY: 200 });
    expect(preview.sendEvent.mock.calls).toEqual([
      ["mouseMove", { x: 16384, y: 16384 }],
      ["mouseDown", { button: 0 }],
    ]);
    preview.sendEvent.mockClear();

    // A drag past the edge stays on the edge; the DOM's right button (2) is
    // the driver's button 1.
    firePointer(canvas, "pointermove", { button: -1, buttons: 1, clientX: 900, clientY: 50 });
    firePointer(canvas, "pointerup", { button: 0, clientX: 900, clientY: 50 });
    firePointer(canvas, "pointerdown", { button: 2, buttons: 2, clientX: 100, clientY: 350 });
    expect(preview.sendEvent.mock.calls).toEqual([
      ["mouseMove", { x: 32767, y: 0 }],
      ["mouseMove", { x: 32767, y: 0 }],
      ["mouseUp", { button: 0 }],
      ["mouseMove", { x: 0, y: 32767 }],
      ["mouseDown", { button: 1 }],
    ]);
  });

  it("holds a scene's button like the frame's key, and clicks any other event", async () => {
    const scene = {
      ...clockScene,
      nodes: [
        { data: { config: { label: "A" }, keyword: "button" }, id: "listen-a", type: "event" },
        { data: { keyword: "nextPage" }, id: "listen-next", type: "event" },
      ],
    };
    render(<SceneLivePreviewPanel height={600} sceneId="scene-1" scenes={[scene]} width={800} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    const preview = previews[0]! as unknown as {
      buttonDown: ReturnType<typeof vi.fn>;
      buttonUp: ReturnType<typeof vi.fn>;
      sendEvent: ReturnType<typeof vi.fn>;
      options: { onReady: (info: unknown, assets: unknown, runtime: unknown) => void };
    };
    act(() =>
      preview.options.onReady({ currentSceneId: "scene-runtime-1" }, null, {
        gpioEvents: true,
        inputEvents: true,
        pointerEvents: true,
        version: "2026.10.16",
      }),
    );
    const held = await screen.findByRole("button", { name: "A" });
    held.setPointerCapture = vi.fn();

    // Down while the pointer is down, up when it lets go: the edges, so the
    // runtime can tell a tap from a double press or a long press.
    firePointer(held, "pointerdown", { button: 0, buttons: 1 });
    expect(held.setPointerCapture).toHaveBeenCalledWith(1);
    expect(preview.buttonDown.mock.calls).toEqual([["A"]]);
    expect(preview.buttonUp).not.toHaveBeenCalled();
    firePointer(held, "pointerup", { button: 0 });
    expect(preview.buttonUp.mock.calls).toEqual([["A"]]);
    // The right button is not a press.
    firePointer(held, "pointerdown", { button: 2, buttons: 2 });
    expect(preview.buttonDown).toHaveBeenCalledTimes(1);
    // Space holds it too; a key repeat is not a second press.
    fireEvent.keyDown(held, { key: " " });
    fireEvent.keyDown(held, { key: " ", repeat: true });
    fireEvent.keyUp(held, { key: " " });
    expect(preview.buttonDown).toHaveBeenCalledTimes(2);
    expect(preview.buttonUp).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "nextPage" }));
    expect(preview.sendEvent.mock.calls).toEqual([["nextPage", {}]]);
  });
});

describe("SceneLivePreviewPanel notices", () => {
  it("shows 'Screenshot downloaded.' with an ×, and hides it on its own", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    act(() => previews[0]!.options.onFrame!({ height: 480, renderMs: 4, width: 800 }));

    stubCanvas();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    vi.useFakeTimers();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Download PNG/ }));
    });
    expect(click).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Screenshot downloaded.")).toBeTruthy();

    act(() => vi.advanceTimersByTime(NOTICE_HIDE_MS - 1));
    expect(screen.getByText("Screenshot downloaded.")).toBeTruthy();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText("Screenshot downloaded.")).toBeNull();

    // The × takes it away at once.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Download PNG/ }));
    });
    expect(screen.getByText("Screenshot downloaded.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Screenshot downloaded.")).toBeNull();
    vi.restoreAllMocks();
  });
});

describe("SceneLivePreviewPanel viewport", () => {
  it("Rotate swaps width and height and reboots the runtime at once", async () => {
    render(<SceneLivePreviewPanel height={600} sceneId="scene-1" scenes={[clockScene]} width={800} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    const sized = (index: number) =>
      previews[index]!.options as unknown as { width: number; height: number };
    expect(sized(0)).toMatchObject({ height: 600, width: 800 });

    const rotate = screen.getByRole("button", { name: "Rotate" });
    expect(rotate.getAttribute("aria-label")).toBe("Rotate");
    expect(rotate.title).toBe("Swap width and height");
    fireEvent.click(rotate);
    await waitFor(() => expect(previews).toHaveLength(2));
    expect(previews[0]!.destroy).toHaveBeenCalled();
    expect(sized(1)).toMatchObject({ height: 800, width: 600 });
    expect((screen.getByLabelText("Resolution") as HTMLInputElement).value).toBe("600");
    expect((screen.getByLabelText("Viewport height") as HTMLInputElement).value).toBe("800");
    // The form matches the applied size, so Resize has nothing to do.
    expect((screen.getByRole("button", { name: "Resize" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the applied values in the form while a rotate reboots the runtime, and boots it with them", async () => {
    render(<SceneLivePreviewPanel height={600} sceneId="scene-1" scenes={[clockScene]} width={800} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    act(() =>
      previews[0]!.options.onReady!({
        currentSceneId: "scene-runtime-1",
        scenes: [{ id: "scene-runtime-1", name: "Clock", refreshInterval: 60 }],
      }),
    );
    fireEvent.change(screen.getByLabelText("Clock style"), { target: { value: "minimal" } });
    fireEvent.click(screen.getByRole("button", { name: /Apply & render/ }));
    // The runtime takes them: the form's edit is confirmed and dropped.
    act(() =>
      previews[0]!.options.onState!({
        accent: "#d98a5a",
        refreshInterval: 300,
        showDate: true,
        style: "minimal",
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Rotate" }));
    await waitFor(() => expect(previews).toHaveLength(2));
    // While the new runtime boots, the form shows what it is being given,
    // not the scene's defaults.
    expect((screen.getByLabelText("Clock style") as HTMLSelectElement).value).toBe("minimal");
    // It gets them before its first render…
    expect((previews[1]!.options as unknown as { sceneState: unknown }).sceneState).toMatchObject({
      style: "minimal",
    });
    // …so a bundle that took them is not sent them again (a second render,
    // and a second request for a scene that pays per render).
    act(() =>
      (previews[1]!.options.onReady as unknown as (info: unknown, assets: unknown, runtime: unknown) => void)(
        { currentSceneId: "scene-runtime-1", scenes: [{ id: "scene-runtime-1", name: "Clock", refreshInterval: 60 }] },
        null,
        { gpioEvents: true, inputEvents: true, pointerEvents: true, sceneStateSeeded: true, version: "2026.11.5" },
      ),
    );
    expect(previews[1]!.setSceneState).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Clock style") as HTMLSelectElement).value).toBe("minimal");
  });

  it("puts the preview on a device from the Device menu: its size, this orientation, its inks", async () => {
    render(<SceneLivePreviewPanel height={800} sceneId="scene-1" scenes={[clockScene]} width={480} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    const sized = (index: number) =>
      previews[index]!.options as unknown as { width: number; height: number; panelPalette: string | null };
    const menu = screen.getByLabelText("Device") as HTMLSelectElement;
    expect(menu.value).toBe("");

    // A 1600x1200 panel, turned to the portrait the preview is in.
    fireEvent.change(menu, { target: { value: "reterminal-e1004" } });
    await waitFor(() => expect(previews).toHaveLength(2));
    expect(sized(1)).toMatchObject({ height: 1600, panelPalette: "spectra6", width: 1200 });
    expect(menu.value).toBe("reterminal-e1004");
    expect((screen.getByLabelText("Panel to simulate") as HTMLSelectElement).value).toBe("spectra6");

    // Rotate keeps the device; a size of its own leaves it.
    fireEvent.click(screen.getByRole("button", { name: "Rotate" }));
    await waitFor(() => expect(previews).toHaveLength(3));
    expect(sized(2)).toMatchObject({ height: 1200, width: 1600 });
    expect(menu.value).toBe("reterminal-e1004");

    // A screen shows full colour: the dither goes off.
    fireEvent.change(menu, { target: { value: "sensecap-indicator" } });
    await waitFor(() => expect(previews).toHaveLength(4));
    expect(sized(3)).toMatchObject({ height: 480, width: 480 });
    expect(previews[2]!.setPanelPalette).toHaveBeenLastCalledWith(null);

    fireEvent.change(screen.getByLabelText("Resolution"), { target: { value: "500" } });
    fireEvent.click(screen.getByRole("button", { name: "Resize" }));
    await waitFor(() => expect(previews).toHaveLength(5));
    expect(menu.value).toBe("");
  });
});

describe("SceneLivePreviewPanel screenshot buttons", () => {
  it("offers Save to images only to the owner of a saved scene, Download to everyone", async () => {
    const { unmount } = render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    expect(screen.queryByRole("button", { name: /Save to images/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Download PNG/ })).toBeTruthy();
    unmount();

    render(<SceneLivePreviewPanel canSaveToGallery sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(2));
    expect(screen.getByRole("button", { name: /Save to images/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Download PNG/ })).toBeTruthy();
    cleanup();

    // A scene that is not saved yet has no gallery to save into.
    render(<SceneLivePreviewPanel canSaveToGallery sceneId={null} scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(3));
    expect(screen.queryByRole("button", { name: /Save to images/ })).toBeNull();
  });
});

describe("SceneLivePreviewPanel source", () => {
  it("runs the editor's scenes as they are handed to it — there is no source to pick", async () => {
    const editorScenes = [{ ...clockScene, id: "edited", name: "Edited" }];
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={editorScenes} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    expect(previews[0]!.options.scenes).toBe(editorScenes);
    // The editor's scenes go straight to the runtime: nothing to fetch, and
    // no dropdown of published versions (the bar's, in the workspace, loads
    // a version into the editor instead).
    expect(scenesJsonUrls()).toEqual([]);
    expect(screen.queryByRole("combobox", { name: "Preview source" })).toBeNull();
    expect(screen.queryByText("Source")).toBeNull();
  });
});

describe("SceneLivePreviewPanel layout", () => {
  type RunScene = { id: string; layout?: { sceneId: string; state?: Record<string, unknown> }; settings?: { isLayout?: boolean } };
  const ranScenes = (index: number) => previews[index]!.options.scenes as RunScene[];

  it("wraps the scene in a layout starter picked from the Layout select, and takes it off again", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    // Nothing worn until asked for: the store's scenes carry no layout.
    const select = (await screen.findByLabelText("Layout")) as HTMLSelectElement;
    expect(select.value).toBe("");
    const names = [...select.options].map((option) => option.textContent);
    expect(names[0]).toBe("No layout");
    expect(names).toContain("Windows 98");
    expect(names).toContain("Top bar");

    fireEvent.change(select, { target: { value: "layout-windows-98" } });
    // A different scene set: the runtime boots again, the starter beside the scene.
    await waitFor(() => expect(previews).toHaveLength(2));
    const scenes = ranScenes(1);
    expect(scenes.map((scene) => scene.id)).toEqual(["scene-runtime-1", "layout-windows-98"]);
    expect(scenes[0]!.layout).toEqual({ sceneId: "layout-windows-98" });
    expect(scenes[1]!.settings?.isLayout).toBe(true);
    expect(select.value).toBe("layout-windows-98");

    // The starter is no scene to switch to.
    act(() =>
      previews[1]!.options.onReady!({
        currentSceneId: "scene-runtime-1",
        scenes: [
          { id: "scene-runtime-1", name: "Clock", refreshInterval: 60 },
          { id: "layout-windows-98", name: "Windows 98", refreshInterval: 1 },
        ],
      }),
    );
    expect(screen.queryByRole("combobox", { name: "Scene" })).toBeNull();

    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() => expect(previews).toHaveLength(3));
    expect(ranScenes(2).map((scene) => scene.id)).toEqual(["scene-runtime-1"]);
    expect(ranScenes(2)[0]!.layout).toBeUndefined();
  });

  it("starts on the layout a frame's scene wears, lists the frame's own before the starters, and can take it off", async () => {
    const frameLayout = {
      fields: [],
      id: "frame-chrome",
      name: "Windows 98",
      nodes: [],
      settings: { isLayout: true, desktop: true },
    };
    const worn = { ...clockScene, layout: { sceneId: "frame-chrome", state: { twentyFourHour: true } } };
    const scenes = [worn, frameLayout];
    render(<SceneLivePreviewPanel editorSceneId="scene-runtime-1" sceneId={null} scenes={scenes} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    // Run as the frame holds them.
    expect(previews[0]!.options.scenes).toBe(scenes);
    const select = (await screen.findByLabelText("Layout")) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBeGreaterThan(2));
    expect(select.value).toBe("frame-chrome");
    const values = [...select.options].map((option) => option.value);
    // The frame's "Windows 98" stands for the starter of that name.
    expect(values.slice(0, 2)).toEqual(["", "frame-chrome"]);
    expect(values).not.toContain("layout-windows-98");
    expect(values).toContain("layout-top-bar");
    // The desktops apart from the full screen layouts, the frame's own first in its kind.
    const groups = [...select.querySelectorAll("optgroup")].map((group) => [
      group.label,
      [...group.querySelectorAll("option")].map((option) => option.value),
    ]);
    expect(groups.map(([label]) => label)).toEqual(["Desktops", "Full screen"]);
    expect((groups[0]![1] as string[])[0]).toBe("frame-chrome");
    expect(groups[1]![1]).toContain("layout-top-bar");

    fireEvent.change(select, { target: { value: "layout-top-bar" } });
    await waitFor(() => expect(previews).toHaveLength(2));
    expect(ranScenes(1).map((scene) => scene.id)).toEqual([
      "scene-runtime-1",
      "frame-chrome",
      "layout-top-bar",
    ]);
    expect(ranScenes(1)[0]!.layout).toEqual({ sceneId: "layout-top-bar" });
    // A layout wears none.
    expect(ranScenes(1)[1]!.layout).toBeUndefined();

    // Back on the frame's own: the settings the scene gave it come along.
    fireEvent.change(select, { target: { value: "frame-chrome" } });
    await waitFor(() => expect(previews).toHaveLength(3));
    expect(ranScenes(2).map((scene) => scene.id)).toEqual(["scene-runtime-1", "frame-chrome"]);
    expect(ranScenes(2)[0]!.layout).toEqual({ sceneId: "frame-chrome", state: { twentyFourHour: true } });
  });

  it("runs a layout being edited around samples, opening on the first that wears it", async () => {
    const layout = { fields: [], id: "my-chrome", name: "My chrome", nodes: [], settings: { isLayout: true } };
    render(<SceneLivePreviewPanel editorSceneId="my-chrome" sceneId="scene-1" scenes={[layout]} />);
    // The samples load with the panel: the runtime boots again with them.
    await waitFor(() => expect(ranScenes(previews.length - 1).length).toBeGreaterThan(1));
    const last = previews[previews.length - 1]!;
    const ran = last.options.scenes as RunScene[];
    expect(ran[0]!.id).toBe("my-chrome");
    const worn = ran.slice(1);
    for (const scene of worn) {
      expect(scene.layout).toEqual({ sceneId: "my-chrome" });
    }
    // Opens on a scene wearing it, never on the layout alone. The layout is
    // listed the frame's scenes, as on a frame.
    const options = last.options as unknown as { sceneId?: string; windowed?: boolean };
    expect(options.sceneId).toBe(worn[0]!.id);
    expect(options.windowed).toBe(true);
    const ready = { currentSceneId: worn[0]!.id, scenes: [] };
    act(() => last.options.onReady!(ready));
    expect(last.sendEvent).not.toHaveBeenCalled();
    // The Layout select shows the layout and is not changed there.
    const select = (await screen.findByLabelText("Layout")) as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.value).toBe("my-chrome");
  });

  it("opens a device's layout being edited on the scene list, where its home is", async () => {
    const layout = {
      fields: [],
      id: "my-contents",
      name: "My contents",
      nodes: [],
      settings: { devices: ["xteink_x4_pro"], isLayout: true },
    };
    render(<SceneLivePreviewPanel editorSceneId="my-contents" sceneId="scene-1" scenes={[layout]} />);
    await waitFor(() => expect(previews.length > 0 && ranScenes(previews.length - 1).length > 1).toBe(true));
    const last = previews[previews.length - 1]!;
    expect((last.options as unknown as { windowed?: boolean }).windowed).toBe(true);
    act(() => last.options.onReady!({ currentSceneId: ranScenes(previews.length - 1)[1]!.id, scenes: [] }));
    expect(last.sendEvent.mock.calls).toEqual([["sceneSwitcher", {}]]);

    // The way back there from a scene, and to the settings: a frame's swipes.
    last.sendEvent.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    fireEvent.click(screen.getByRole("button", { name: "Scene settings" }));
    expect(last.sendEvent.mock.calls).toEqual([
      ["sceneSwitcher", { home: true, stay: true }],
      ["sceneSettings", {}],
    ]);
  });

  it("offers no Home for a scene with no layout: one scene runs, and none are listed", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[{ fields: [], id: "a", name: "A", nodes: [] }]} />);
    await waitFor(() => expect(previews.length).toBeGreaterThan(0));
    expect(screen.queryByRole("button", { name: "Home" })).toBeNull();
  });

  it("runs a desktop being edited windowed, around the scenes beside it", async () => {
    const desktop = {
      fields: [],
      id: "my-desk",
      name: "My desk",
      nodes: [],
      settings: { desktop: true, isLayout: true },
    };
    const other = { ...clockScene, id: "clock-2", name: "Clock" };
    render(<SceneLivePreviewPanel editorSceneId="my-desk" sceneId="scene-1" scenes={[desktop, other]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    const ran = previews[0]!.options.scenes as RunScene[];
    // A scene of its own beside it: no samples.
    expect(ran.map((scene) => scene.id)).toEqual(["my-desk", "clock-2"]);
    expect(ran[1]!.layout).toEqual({ sceneId: "my-desk" });
    const options = previews[0]!.options as unknown as { sceneId?: string; windowed?: boolean };
    expect(options.sceneId).toBe("clock-2");
    expect(options.windowed).toBe(true);
  });
});

describe("SceneLivePreviewPanel layout settings", () => {
  type RunScene = { id: string; layout?: { sceneId: string; state?: Record<string, unknown> } };
  const ranLayout = (index: number) => (previews[index]!.options.scenes as RunScene[])[0]!.layout;
  const frameLayout = {
    fields: [
      { access: "public", label: "Look", name: "look", options: ["standard", "contrast"], type: "select", value: "standard" },
      { access: "public", label: "24-hour clock", name: "twentyFourHour", type: "boolean", value: "false" },
      { access: "public", label: "Title", name: "title", type: "string", value: "Home" },
      { access: "private", name: "openScenes", type: "json", value: "[]" },
    ],
    id: "frame-chrome",
    name: "My chrome",
    nodes: [],
    settings: { isLayout: true, refreshInterval: 1 },
  };
  // A frame's scene, wearing the frame's layout with a setting of its own.
  const worn = { ...clockScene, layout: { sceneId: "frame-chrome", state: { twentyFourHour: true } } };
  const settingsButton = () => screen.queryByRole("button", { name: "Layout settings" });
  const openDialog = async (name: string) => {
    fireEvent.click(await waitFor(() => settingsButton()!));
    return screen.getByRole("dialog", { name: `Layout settings: ${name}` });
  };

  it("offers the settings only while a layout is shown, and lists the chosen starter's fields", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    const select = (await screen.findByLabelText("Layout")) as HTMLSelectElement;
    expect(settingsButton()).toBeNull();

    fireEvent.change(select, { target: { value: "layout-windows-98" } });
    await waitFor(() => expect(previews).toHaveLength(2));
    const dialog = await openDialog("Windows 98");
    const starter = (await loadLayoutStarters()).find((entry) => entry.scene.id === "layout-windows-98")!;
    const firstPublic = starter.scene.fields!.find((field) => field.access === "public")!;
    expect(within(dialog).getByText(firstPublic.label || firstPublic.name)).toBeTruthy();
    // A layout's last row is its refresh interval, as every scene's is.
    expect(within(dialog).getByLabelText(/^Refresh interval/)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.change(select, { target: { value: "" } });
    expect(settingsButton()).toBeNull();
  });

  it("runs the preview with the values set, over the scene's own, and remembers them per layout", async () => {
    const scenes = [worn, frameLayout];
    render(<SceneLivePreviewPanel editorSceneId="scene-runtime-1" sceneId={null} scenes={scenes} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    expect(previews[0]!.options.scenes).toBe(scenes);
    const dialog = await openDialog("My chrome");
    // The layout's public fields, with what the scene gives it.
    expect((within(dialog).getByLabelText("Look") as HTMLSelectElement).value).toBe("standard");
    expect((within(dialog).getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByLabelText("Title") as HTMLInputElement).value).toBe("Home");
    expect(within(dialog).queryByText("openScenes")).toBeNull();
    expect((within(dialog).getByRole("button", { name: "Reset" }) as HTMLButtonElement).disabled).toBe(true);

    // A menu goes to the preview at once.
    fireEvent.change(within(dialog).getByLabelText("Look"), { target: { value: "contrast" } });
    await waitFor(() => expect(previews).toHaveLength(2));
    expect(ranLayout(1)).toEqual({ sceneId: "frame-chrome", state: { look: "contrast", twentyFourHour: true } });
    expect(JSON.parse(window.localStorage.getItem("frameos.preview.layoutSettings")!)).toEqual({
      "frame-chrome": { look: "contrast" },
    });
    // What the editor holds is left as it was.
    expect(worn.layout).toEqual({ sceneId: "frame-chrome", state: { twentyFourHour: true } });

    // Typing waits for a pause.
    vi.useFakeTimers();
    fireEvent.change(within(dialog).getByLabelText("Title"), { target: { value: "Ho" } });
    fireEvent.change(within(dialog).getByLabelText("Title"), { target: { value: "Hotel" } });
    act(() => vi.advanceTimersByTime(LAYOUT_SETTINGS_DEBOUNCE_MS - 50));
    expect(previews).toHaveLength(2);
    act(() => vi.advanceTimersByTime(100));
    expect(previews).toHaveLength(3);
    expect(ranLayout(2)!.state).toEqual({ look: "contrast", title: "Hotel", twentyFourHour: true });
    vi.useRealTimers();

    // The scene's own values again.
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(previews).toHaveLength(4));
    expect(ranLayout(3)).toEqual({ sceneId: "frame-chrome", state: { twentyFourHour: true } });
    expect((within(dialog).getByLabelText("Look") as HTMLSelectElement).value).toBe("standard");
    expect(JSON.parse(window.localStorage.getItem("frameos.preview.layoutSettings")!)).toEqual({});

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("starts with the values this browser remembers, and keeps none when told not to", async () => {
    window.localStorage.setItem(
      "frameos.preview.layoutSettings",
      JSON.stringify({ "frame-chrome": { look: "contrast" }, "layout-top-bar": { title: "Hi" } }),
    );
    render(<SceneLivePreviewPanel editorSceneId="scene-runtime-1" sceneId={null} scenes={[worn, frameLayout]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    expect(ranLayout(0)).toEqual({ sceneId: "frame-chrome", state: { look: "contrast", twentyFourHour: true } });
    cleanup();
    previews.length = 0;

    render(
      <SceneLivePreviewPanel
        editorSceneId="scene-runtime-1"
        rememberSettings={false}
        sceneId={null}
        scenes={[worn, frameLayout]}
      />,
    );
    await waitFor(() => expect(previews).toHaveLength(1));
    expect(ranLayout(0)).toEqual({ sceneId: "frame-chrome", state: { twentyFourHour: true } });
    const dialog = await openDialog("My chrome");
    expect(within(dialog).getByText("These change the preview only.")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Look"), { target: { value: "standard" } });
    await waitFor(() => expect(previews).toHaveLength(2));
    expect(ranLayout(1)!.state).toEqual({ look: "standard", twentyFourHour: true });
    expect(JSON.parse(window.localStorage.getItem("frameos.preview.layoutSettings")!)).toEqual({
      "frame-chrome": { look: "contrast" },
      "layout-top-bar": { title: "Hi" },
    });
  });
});

describe("SceneLivePreviewPanel editor reloads", () => {
  it("reboots the runtime after a quiet period when the editor's scenes change, not on identical payloads", async () => {
    const { rerender } = render(
      <SceneLivePreviewPanel sceneId={null} scenes={[clockScene]} />,
    );
    await waitFor(() => expect(previews).toHaveLength(1));
    vi.useFakeTimers();

    // Same content, new array identity (the editor reports after every
    // edit, layout moves included): nothing happens.
    rerender(<SceneLivePreviewPanel sceneId={null} scenes={[{ ...clockScene }]} />);
    act(() => vi.advanceTimersByTime(EDITOR_RELOAD_DEBOUNCE_MS + 50));
    expect(previews).toHaveLength(1);

    const changed = [{ ...clockScene, name: "Renamed" }];
    rerender(<SceneLivePreviewPanel sceneId={null} scenes={changed} />);
    act(() => vi.advanceTimersByTime(EDITOR_RELOAD_DEBOUNCE_MS - 100));
    expect(previews).toHaveLength(1);
    // Another edit inside the window restarts the clock.
    const changedAgain = [{ ...clockScene, name: "Renamed twice" }];
    rerender(<SceneLivePreviewPanel sceneId={null} scenes={changedAgain} />);
    act(() => vi.advanceTimersByTime(EDITOR_RELOAD_DEBOUNCE_MS - 100));
    expect(previews).toHaveLength(1);
    act(() => vi.advanceTimersByTime(200));
    expect(previews).toHaveLength(2);
    expect(previews[0]!.destroy).toHaveBeenCalled();
    expect(previews[1]!.options.scenes).toBe(changedAgain);
  });

  it("keeps typed and applied field values across a reload while the fields still exist", async () => {
    const { rerender } = render(
      <SceneLivePreviewPanel sceneId={null} scenes={[clockScene]} />,
    );
    await waitFor(() => expect(previews).toHaveLength(1));
    act(() =>
      previews[0]!.options.onReady!({
        currentSceneId: "scene-runtime-1",
        scenes: [{ id: "scene-runtime-1", name: "Clock", refreshInterval: 60 }],
      }),
    );
    // Applied: the style. Typed but not applied: the accent.
    fireEvent.change(screen.getByLabelText("Clock style"), { target: { value: "minimal" } });
    fireEvent.click(screen.getByRole("button", { name: /Apply & render/ }));
    expect(previews[0]!.setSceneState).toHaveBeenCalledWith({
      accent: "#d98a5a",
      refreshInterval: 300,
      showDate: true,
      style: "minimal",
    });
    fireEvent.change(screen.getByLabelText("Accent color"), { target: { value: "#112233" } });

    vi.useFakeTimers();
    // The editor drops the "Show date" field and keeps the rest.
    const reloaded = [
      { ...clockScene, fields: clockScene.fields.filter((field) => field.name !== "showDate") },
    ];
    rerender(<SceneLivePreviewPanel sceneId={null} scenes={reloaded} />);
    act(() => vi.advanceTimersByTime(EDITOR_RELOAD_DEBOUNCE_MS + 50));
    expect(previews).toHaveLength(2);
    vi.useRealTimers();

    // The form still shows what was being tried out…
    expect((screen.getByLabelText("Clock style") as HTMLSelectElement).value).toBe("minimal");
    expect((screen.getByLabelText("Accent color") as HTMLInputElement).value).toBe("#112233");
    // The "Show date" box is gone (the "Auto apply" one is the toolbar's).
    expect(screen.queryByRole("checkbox", { name: /^(Yes|No)$/ })).toBeNull();
    // …and the applied values are replayed into the fresh runtime, minus
    // the field that no longer exists.
    act(() =>
      previews[1]!.options.onReady!({
        currentSceneId: "scene-runtime-1",
        scenes: [{ id: "scene-runtime-1", name: "Clock", refreshInterval: 60 }],
      }),
    );
    expect(previews[1]!.setSceneState).toHaveBeenCalledWith({
      accent: "#d98a5a",
      style: "minimal",
    });
  });

  it("shows the scene selected in the editor rather than the default one", async () => {
    const scenes = [
      { ...clockScene, default: true },
      { fields: [], id: "second", name: "Second", nodes: [] },
    ];
    const { rerender } = render(
      <SceneLivePreviewPanel editorSceneId="second" sceneId={null} scenes={scenes} />,
    );
    await waitFor(() => expect(previews).toHaveLength(1));
    act(() =>
      previews[0]!.options.onReady!({
        currentSceneId: "scene-runtime-1",
        scenes: [
          { id: "scene-runtime-1", name: "Clock", refreshInterval: 60 },
          { id: "second", name: "Second", refreshInterval: 60 },
        ],
      }),
    );
    // Asked for from the start; a bundle that started elsewhere is moved.
    expect((previews[0]!.options as unknown as { sceneId?: string }).sceneId).toBe("second");
    expect(previews[0]!.selectScene).toHaveBeenCalledWith("second");
    const sceneSelect = screen.getByRole("combobox", { name: "Scene" }) as HTMLSelectElement;
    expect(sceneSelect.value).toBe("second");

    // Switching scenes in the editor follows along without a reboot.
    rerender(
      <SceneLivePreviewPanel editorSceneId="scene-runtime-1" sceneId={null} scenes={scenes} />,
    );
    expect(previews).toHaveLength(1);
    expect(previews[0]!.selectScene).toHaveBeenLastCalledWith("scene-runtime-1");
    expect(sceneSelect.value).toBe("scene-runtime-1");
  });
});

describe("SceneLivePreviewPanel state-field form", () => {
  async function openWithFields() {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    // Fields render from scenes.json straight away; the actions wait for the
    // runtime to report ready.
    act(() =>
      previews[0]!.options.onReady!({
        currentSceneId: "scene-runtime-1",
        scenes: [{ id: "scene-runtime-1", name: "Clock", refreshInterval: 60 }],
      }),
    );
  }

  it("puts a locate button on the first of a scene's latitude and longitude, which fills both from the browser", async () => {
    const getCurrentPosition = vi.fn((success: PositionCallback) =>
      success({ coords: { latitude: 59.4369608, longitude: 24.7535747 } } as GeolocationPosition),
    );
    Object.defineProperty(navigator, "geolocation", { configurable: true, value: { getCurrentPosition } });
    const radar = {
      fields: [
        { access: "public", label: "Your latitude", name: "latitude", type: "float", value: "51.5074" },
        { access: "public", label: "Your longitude", name: "longitude", type: "float", value: "-0.1278" },
        { access: "public", label: "Radius", name: "radiusKm", type: "float", value: "60" },
      ],
      id: "scene-runtime-1",
      nodes: [],
    };
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[radar]} />);
    await waitFor(() => expect(previews).toHaveLength(1));

    const locate = screen.getAllByRole("button", { name: "Use my location" });
    expect(locate).toHaveLength(1);
    // At the end of the latitude's input, in the same row.
    expect(locate[0]!.closest(".live-preview__locate")!.contains(screen.getByLabelText("Your latitude"))).toBe(true);
    fireEvent.click(locate[0]!);
    await waitFor(() =>
      expect((screen.getByLabelText("Your latitude") as HTMLInputElement).value).toBe("59.43696"),
    );
    expect((screen.getByLabelText("Your longitude") as HTMLInputElement).value).toBe("24.75357");
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);

    // A refusal says what to do about it.
    getCurrentPosition.mockImplementationOnce(((_success: PositionCallback, failure: PositionErrorCallback) =>
      failure({ code: 1, message: "denied" } as GeolocationPositionError)) as never);
    fireEvent.click(screen.getByRole("button", { name: "Use my location" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Location access was denied");
    delete (navigator as { geolocation?: unknown }).geolocation;
  });

  it("keeps the actions in a sticky toolbar above the form and flags unapplied edits", async () => {
    await openWithFields();

    const apply = screen.getByRole("button", { name: /Apply & render/ });
    const toolbar = apply.closest(".live-preview-panel__toolbar");
    expect(toolbar).toBeTruthy();
    expect(toolbar!.closest(".live-preview-panel__header")).toBeTruthy();
    // The toolbar precedes the form in the document (top of the column).
    const form = document.querySelector(".live-preview__form")!;
    expect(toolbar!.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Pending edits show as the button turning primary — nothing appears or
    // disappears in the layout, so the form below never jumps.
    expect(apply.className).toContain("button--subtle");
    expect(apply.className).not.toContain("button-primary");

    fireEvent.change(screen.getByLabelText("Clock style"), { target: { value: "minimal" } });
    expect(apply.className).toContain("button-primary");

    fireEvent.click(apply);
    // Still pending until the runtime confirms the new state…
    expect(apply.className).toContain("button-primary");
    act(() =>
      previews[0]!.options.onState!({ accent: "#d98a5a", showDate: true, style: "minimal" }),
    );
    expect(apply.className).toContain("button--subtle");
    expect(apply.className).not.toContain("button-primary");
  });

  it("renders a colour field as a swatch plus hex text, kept in sync both ways", async () => {
    await openWithFields();

    const hex = screen.getByLabelText("Accent color") as HTMLInputElement;
    const swatch = screen.getByLabelText("Accent color swatch") as HTMLInputElement;
    expect(hex.type).toBe("text");
    expect(hex.value).toBe("#d98a5a");
    expect(swatch.type).toBe("color");
    expect(swatch.value).toBe("#d98a5a");

    fireEvent.change(swatch, { target: { value: "#112233" } });
    expect(hex.value).toBe("#112233");
    expect(swatch.value).toBe("#112233");

    fireEvent.change(hex, { target: { value: "#ABC" } });
    expect(hex.value).toBe("#ABC");
    expect(swatch.value).toBe("#aabbcc");

    // Apply sends the typed text for the runtime to interpret.
    fireEvent.click(screen.getByRole("button", { name: /Apply & render/ }));
    expect(previews[0]!.setSceneState).toHaveBeenCalledWith({
      accent: "#ABC",
      refreshInterval: 300,
      showDate: true,
      style: "station",
    });
  });

  it("shows public fields only, booleans as checkboxes, and keeps unapplied edits across state reports", async () => {
    await openWithFields();

    expect(screen.queryByLabelText("secret")).toBeNull();
    const style = screen.getByLabelText("Clock style") as HTMLSelectElement;
    expect(style.value).toBe("station");
    // The boolean's checkbox is labelled by its Yes/No caption.
    const showDate = screen.getByRole("checkbox", { name: /^(Yes|No)$/ }) as HTMLInputElement;
    expect(showDate.checked).toBe(true);

    fireEvent.change(style, { target: { value: "minimal" } });
    fireEvent.click(showDate);
    // A state report that does not include the edits leaves them in place…
    act(() =>
      previews[0]!.options.onState!({ accent: "#d98a5a", showDate: true, style: "station" }),
    );
    expect(style.value).toBe("minimal");
    expect(showDate.checked).toBe(false);
    // …and one that confirms them clears the overrides without changing the view.
    act(() =>
      previews[0]!.options.onState!({ accent: "#d98a5a", showDate: false, style: "minimal" }),
    );
    expect(style.value).toBe("minimal");
    expect(showDate.checked).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /Reset/ }));
    expect(style.value).toBe("station");
    expect(showDate.checked).toBe(true);
    expect(previews[0]!.setSceneState).toHaveBeenLastCalledWith({
      accent: "#d98a5a",
      refreshInterval: 300,
      showDate: true,
      style: "station",
    });
  });
});

describe("SceneLivePreviewPanel auto apply", () => {
  it("applies and renders on its own, debounced, once the box is ticked", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    act(() =>
      previews[0]!.options.onReady!({
        currentSceneId: "scene-runtime-1",
        scenes: [{ id: "scene-runtime-1", name: "Clock", refreshInterval: 60 }],
      }),
    );
    vi.useFakeTimers();
    const style = screen.getByLabelText("Clock style");
    const setSceneState = previews[0]!.setSceneState;

    // Off by default: an edit waits for "Apply & render".
    fireEvent.change(style, { target: { value: "minimal" } });
    act(() => vi.advanceTimersByTime(AUTO_APPLY_DEBOUNCE_MS + 50));
    expect(setSceneState).not.toHaveBeenCalled();

    // Ticking it applies what is pending, then every later change.
    fireEvent.click(screen.getByRole("checkbox", { name: "Auto apply" }));
    act(() => vi.advanceTimersByTime(AUTO_APPLY_DEBOUNCE_MS + 50));
    expect(setSceneState).toHaveBeenCalledTimes(1);
    expect(setSceneState).toHaveBeenLastCalledWith({
      accent: "#d98a5a",
      refreshInterval: 300,
      showDate: true,
      style: "minimal",
    });
    act(() =>
      previews[0]!.options.onState!({ accent: "#d98a5a", showDate: true, style: "minimal" }),
    );

    // A burst of typing is one render, after the pause.
    const hex = screen.getByLabelText("Accent color");
    fireEvent.change(hex, { target: { value: "#1" } });
    act(() => vi.advanceTimersByTime(AUTO_APPLY_DEBOUNCE_MS - 100));
    fireEvent.change(hex, { target: { value: "#112233" } });
    act(() => vi.advanceTimersByTime(AUTO_APPLY_DEBOUNCE_MS - 100));
    expect(setSceneState).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(200));
    expect(setSceneState).toHaveBeenCalledTimes(2);
    expect(setSceneState).toHaveBeenLastCalledWith({
      accent: "#112233",
      refreshInterval: 300,
      showDate: true,
      style: "minimal",
    });
    // Confirmed by the runtime: nothing pending, nothing re-sent.
    act(() =>
      previews[0]!.options.onState!({ accent: "#112233", showDate: true, style: "minimal" }),
    );
    act(() => vi.advanceTimersByTime(AUTO_APPLY_DEBOUNCE_MS + 50));
    expect(setSceneState).toHaveBeenCalledTimes(2);
    expect(window.localStorage.getItem("frameos.preview.autoApply")).toBe("1");
  });
});

describe("SceneLivePreviewPanel panel dither", () => {
  async function open() {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    act(() =>
      previews[0]!.options.onReady!({
        currentSceneId: "scene-runtime-1",
        scenes: [{ id: "scene-runtime-1", name: "Clock", refreshInterval: 60 }],
      }),
    );
  }

  it("is off by default, with the panel picker inert until it is on", async () => {
    await open();

    const dither = screen.getByRole("checkbox", { name: "Dither" }) as HTMLInputElement;
    const picker = screen.getByRole("combobox", {
      name: "Panel to simulate",
    }) as HTMLSelectElement;
    expect(dither.checked).toBe(false);
    expect(picker.disabled).toBe(true);
    expect(previews[0]!.options.panelPalette ?? null).toBeNull();
  });

  it("shows the frame through a panel, remembers it, and repaints without re-rendering", async () => {
    await open();

    fireEvent.click(screen.getByRole("checkbox", { name: "Dither" }));
    const picker = screen.getByRole("combobox", {
      name: "Panel to simulate",
    }) as HTMLSelectElement;
    expect(picker.disabled).toBe(false);
    // The checkbox alone picks a panel — the newest colour e-ink.
    expect(picker.value).toBe("spectra6");
    expect(previews[0]!.setPanelPalette).toHaveBeenLastCalledWith("spectra6");

    fireEvent.change(picker, { target: { value: "fourGray" } });
    expect(previews[0]!.setPanelPalette).toHaveBeenLastCalledWith("fourGray");
    // Repainted from the frame already in hand: no re-render was asked for.
    expect(previews[0]!.render).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("frameos.preview.panel")).toBe("fourGray");

    fireEvent.click(screen.getByRole("checkbox", { name: "Dither" }));
    expect(previews[0]!.setPanelPalette).toHaveBeenLastCalledWith(null);
    expect(window.localStorage.getItem("frameos.preview.panel")).toBe("");
  });

  it("starts on the frame's panel over the one this browser remembers, and leaves that alone", async () => {
    window.localStorage.setItem("frameos.preview.panel", "spectra6");
    render(<SceneLivePreviewPanel framePanel="fourGray" sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    expect(previews[0]!.options.panelPalette).toBe("fourGray");
    fireEvent.click(screen.getByRole("checkbox", { name: "Dither" }));
    expect(previews[0]!.setPanelPalette).toHaveBeenLastCalledWith(null);
    expect(window.localStorage.getItem("frameos.preview.panel")).toBe("spectra6");
  });

  it("boots a restarted runtime through the panel it was left on", async () => {
    window.localStorage.setItem("frameos.preview.panel", "blackWhite");
    await open();

    expect(
      (screen.getByRole("checkbox", { name: "Dither" }) as HTMLInputElement).checked,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    await waitFor(() => expect(previews).toHaveLength(2));
    expect(previews[1]!.options.panelPalette).toBe("blackWhite");
  });
});

describe("SceneLivePreviewPanel paid scenes", () => {
  // OpenAI bills every request; a render is one.
  const openAiScene = {
    ...clockScene,
    nodes: [{ data: { keyword: "data/openaiText" }, id: "n1", type: "app" }],
  };

  it("never renders on its own: the runtime only boots after Run preview, and a scene change gates it again", async () => {
    window.localStorage.setItem("frameos.preview.autoApply", "1");
    const { rerender } = render(
      <SceneLivePreviewPanel sceneId="scene-1" scenes={[openAiScene]} />,
    );
    // The settings fetch has settled once the form shows the OpenAI group;
    // still no runtime.
    await screen.findByText("OpenAI");
    expect(screen.getByRole("status", { name: "" }).textContent).toContain("OpenAI");
    expect(screen.getByText(/bills every request/)).toBeTruthy();
    expect(previews).toHaveLength(0);
    // Auto apply is not on offer, however it was remembered.
    expect(screen.queryByRole("checkbox", { name: "Auto apply" })).toBeNull();
    expect((screen.getByRole("button", { name: "Restart" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Run preview/ }));
    await waitFor(() => expect(previews).toHaveLength(1));
    expect(screen.queryByText(/bills every request/)).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Auto apply" })).toBeNull();

    // An editor change takes the go-ahead back instead of re-rendering.
    vi.useFakeTimers();
    rerender(
      <SceneLivePreviewPanel sceneId="scene-1" scenes={[{ ...openAiScene, name: "Edited" }]} />,
    );
    act(() => vi.advanceTimersByTime(EDITOR_RELOAD_DEBOUNCE_MS + 50));
    vi.useRealTimers();
    expect(previews).toHaveLength(1);
    expect(previews[0]!.destroy).toHaveBeenCalled();
    expect(screen.getByText(/bills every request/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Run preview/ }));
    await waitFor(() => expect(previews).toHaveLength(2));
  });

  it("links the credentials hint to the account settings page", async () => {
    render(
      <SceneLivePreviewPanel
        sceneId="scene-1"
        scenes={[openAiScene]}
        settingsUrl="https://cloud.example/account/services#settings-ai-chat"
      />,
    );
    const link = (await screen.findByRole("link", { name: "account settings" })) as HTMLAnchorElement;
    expect(link.href).toBe("https://cloud.example/account/services#settings-ai-chat");
    expect(link.target).toBe("_blank");
  });

  it("collapses a credentials group whose key is saved on the account, until 'Use another key'", async () => {
    fetchMock.mockImplementationOnce(async () => Response.json({ openAI: { apiKey: "sk-stored" } }));
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[openAiScene]} />);
    await screen.findByText("This scene uses keys saved in your account");
    expect(screen.getByText(/API key from your account/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Apply & reload preview/ })).toBeNull();
    expect(screen.queryByLabelText("API key")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Use another key" }));
    expect(screen.getByText("This scene uses services that need credentials")).toBeTruthy();
    expect(screen.getByLabelText("API key")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Apply & reload preview/ })).toBeTruthy();
  });

  it("says why saved keys are missing when the session is too old to reveal them", async () => {
    // GET /api/settings?reveal=1 is sudo-mode: an old session gets 403
    // reauth_required. The preview still runs, the form asks for a key, and
    // the hint points at /login/reauth.
    fetchMock.mockImplementationOnce(async () =>
      Response.json(
        { error: "reauth_required", reauth: { path: "/login/reauth" } },
        { status: 403 },
      ),
    );
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[openAiScene]} />);
    await screen.findByText(/Your saved keys were not loaded/);
    const link = screen.getByRole("link", { name: "Confirm it is you" }) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toMatch(/^\/login\/reauth\?return_to=/);
    expect(screen.getByLabelText("API key")).toBeTruthy();
  });

  it("offers auto apply for a scene without paid services", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    expect(screen.queryByText(/bills every request/)).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Auto apply" })).toBeTruthy();
  });
});

describe("normalizeHexColor", () => {
  it("accepts short and long hex, rejects everything else", () => {
    expect(normalizeHexColor("#AaBbCc")).toBe("#aabbcc");
    expect(normalizeHexColor(" #fff ")).toBe("#ffffff");
    expect(normalizeHexColor("white")).toBeNull();
    expect(normalizeHexColor("#12345")).toBeNull();
    expect(normalizeHexColor("")).toBeNull();
  });
});

describe("SceneLivePreviewPanel render pacing", () => {
  it("asks before letting a fast scene render faster than 1 fps, and keeps the answer across restarts", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    // Throttled by default: no prompt, no toggle.
    expect(previews[0]!.options.fastMode).toBe(false);
    expect(screen.queryByText(/wants to render/)).toBeNull();
    expect(screen.queryByLabelText(/Real-time rendering/)).toBeNull();

    act(() => previews[0]!.options.onFastRenderRequest!(42));
    expect(screen.getByText(/every 42 ms \(about 24 times a second\)/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Run at full speed" }));
    expect(previews[0]!.setFastMode).toHaveBeenCalledWith(true);
    // The prompt turns into a toggle.
    expect(screen.queryByRole("button", { name: "Run at full speed" })).toBeNull();
    const toggle = screen.getByLabelText(/Real-time rendering/) as HTMLInputElement;
    expect(toggle.checked).toBe(true);

    // A restart boots the new runtime unthrottled, and its repeated request
    // does not bring the prompt back.
    fireEvent.click(screen.getByRole("button", { name: /Restart/ }));
    await waitFor(() => expect(previews).toHaveLength(2));
    expect(previews[1]!.options.fastMode).toBe(true);
    act(() => previews[1]!.options.onFastRenderRequest!(42));
    expect(screen.queryByRole("button", { name: "Run at full speed" })).toBeNull();

    fireEvent.click(toggle);
    expect(previews[1]!.setFastMode).toHaveBeenCalledWith(false);
    expect((screen.getByLabelText(/Real-time rendering/) as HTMLInputElement).checked).toBe(false);
    // Off: what the scene asks for, without doubled brackets.
    expect(screen.getByText(/Real-time rendering \(the scene asks for ~24 fps\)/)).toBeTruthy();
  });

  it("shows the measured frame rate on the toggle while rendering at full speed", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    act(() => previews[0]!.options.onFastRenderRequest!(42));
    fireEvent.click(screen.getByRole("button", { name: "Run at full speed" }));
    const now = vi.spyOn(performance, "now");
    let clock = 1000;
    now.mockImplementation(() => clock);
    for (let i = 0; i < 6; i++) {
      act(() => previews[0]!.options.onFrame!({ height: 480, renderMs: 4, width: 800 }));
      clock += 50; // 20 fps
    }
    // The figure is published with the batched status update.
    await waitFor(() => expect(screen.getByText(/Real-time rendering · 20 fps/)).toBeTruthy());
    now.mockRestore();
  });

  it("measureFps averages the last arrivals", () => {
    expect(measureFps([])).toBeNull();
    expect(measureFps([10])).toBeNull();
    expect(measureFps([0, 100])).toBe(10);
    expect(measureFps([0, 50, 100, 150, 200, 250])).toBe(20);
    expect(measureFps([5, 5])).toBeNull();
  });

  it("'Keep 1 fps' dismisses the prompt but leaves the toggle to change one's mind", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    act(() => previews[0]!.options.onFastRenderRequest!(100));
    fireEvent.click(screen.getByRole("button", { name: "Keep 1 fps" }));
    expect(previews[0]!.setFastMode).toHaveBeenCalledWith(false);
    expect(screen.queryByText(/wants to render/)).toBeNull();
    expect((screen.getByLabelText(/Real-time rendering/) as HTMLInputElement).checked).toBe(false);
  });
});

describe("SceneLivePreviewPanel browser assets", () => {
  it("lists the runtime's browser folder in a dialog, explains where it lives, and deletes on confirmation", async () => {
    fakeAssets.entries = [
      { isDir: true, mtime: 0, path: "photos", size: 0 },
      { isDir: false, mtime: 1_700_000_000_000, path: "photos/beach.jpg", size: 2048 },
      { isDir: false, mtime: 1_700_000_000_000, path: "sample-sunset.jpg", size: 300 * 1024 },
    ];
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:thumb"), revokeObjectURL: vi.fn() });
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));

    fireEvent.click(screen.getByRole("button", { name: /Browser assets/ }));
    const dialog = screen.getByRole("dialog", { name: "Browser assets" });
    expect(dialog.parentElement).toBe(document.body);
    expect(dialog.textContent).toContain("only in this browser");
    expect(dialog.textContent).toContain("/srv/assets");
    await waitFor(() => expect(previews[0]!.listAssets).toHaveBeenCalled());
    // Root: the folder and the root file, not the nested one.
    await waitFor(() => expect(screen.getByText("sample-sunset.jpg")).toBeTruthy());
    expect(screen.getByText("photos/")).toBeTruthy();
    expect(screen.queryByText("beach.jpg")).toBeNull();
    expect(dialog.textContent).toContain("2 files, 302 KB of 128.0 MB");

    // Into the folder, and back via the breadcrumb.
    fireEvent.click(screen.getByRole("button", { name: "photos/" }));
    expect(screen.getByText("beach.jpg")).toBeTruthy();
    expect(screen.queryByText("sample-sunset.jpg")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "/srv/assets" }));
    expect(screen.getByText("sample-sunset.jpg")).toBeTruthy();

    // Delete asks first, then goes through the runtime.
    fireEvent.click(screen.getByRole("button", { name: "Delete sample-sunset.jpg" }));
    expect(previews[0]!.deleteAsset).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(previews[0]!.deleteAsset).toHaveBeenCalledWith("sample-sunset.jpg"));
    // Reloaded after the change.
    await waitFor(() => expect(previews[0]!.listAssets).toHaveBeenCalledTimes(2));

    // A scene writing a file while the dialog is open reloads it too.
    act(() => previews[0]!.options.onAssetsChanged!());
    await waitFor(() => expect(previews[0]!.listAssets).toHaveBeenCalledTimes(3));

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Browser assets" })).toBeNull();
  });

  it("uploads picked files into the current folder", async () => {
    render(<SceneLivePreviewPanel sceneId="scene-1" scenes={[clockScene]} />);
    await waitFor(() => expect(previews).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: /Browser assets/ }));
    const input = screen.getByLabelText("Add files") as HTMLInputElement;
    const file = new File(["jpeg"], "holiday.jpg", { type: "image/jpeg" });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(previews[0]!.writeAsset).toHaveBeenCalledWith("holiday.jpg", file));
  });
});
